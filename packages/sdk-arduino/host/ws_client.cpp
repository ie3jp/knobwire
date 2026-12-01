#include "ws_client.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#include <random>

namespace knobwire_host {

static std::mt19937 rng{std::random_device{}()};

bool WsClient::connect(const std::string& url, int timeoutMs) {
  close();
  closeCode_ = 0;
  if (url.rfind("ws://", 0) != 0) return err_ = "only ws:// is supported", false;
  std::string rest = url.substr(5);
  size_t slash = rest.find('/');
  std::string hostport = rest.substr(0, slash);
  std::string path = slash == std::string::npos ? "/" : rest.substr(slash);
  size_t colon = hostport.rfind(':');
  std::string host = hostport.substr(0, colon);
  std::string port = colon == std::string::npos ? "80" : hostport.substr(colon + 1);

  addrinfo hints{}, *res = nullptr;
  hints.ai_family = AF_INET;
  hints.ai_socktype = SOCK_STREAM;
  if (getaddrinfo(host.c_str(), port.c_str(), &hints, &res) != 0 || !res) return err_ = "resolve failed", false;
  fd_ = socket(res->ai_family, SOCK_STREAM, 0);
  fcntl(fd_, F_SETFL, O_NONBLOCK);
  int rc = ::connect(fd_, res->ai_addr, res->ai_addrlen);
  freeaddrinfo(res);
  if (rc != 0 && errno != EINPROGRESS) { close(); return err_ = "connect failed", false; }
  pollfd p{fd_, POLLOUT, 0};
  if (::poll(&p, 1, timeoutMs) != 1) { close(); return err_ = "connect timeout", false; }
  int soerr = 0;
  socklen_t sl = sizeof soerr;
  getsockopt(fd_, SOL_SOCKET, SO_ERROR, &soerr, &sl);
  if (soerr) { close(); return err_ = "connect refused", false; }
  int one = 1;
  setsockopt(fd_, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);

  uint8_t keyRaw[16];
  for (auto& b : keyRaw) b = (uint8_t)rng();
  static const char* b64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string key;
  for (int i = 0; i < 16; i += 3) {
    uint32_t v = keyRaw[i] << 16 | (i + 1 < 16 ? keyRaw[i + 1] << 8 : 0) | (i + 2 < 16 ? keyRaw[i + 2] : 0);
    key += b64[v >> 18 & 63]; key += b64[v >> 12 & 63];
    key += i + 1 < 16 ? b64[v >> 6 & 63] : '='; key += i + 2 < 16 ? b64[v & 63] : '=';
  }
  std::string req = "GET " + path + " HTTP/1.1\r\nHost: " + hostport + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: " + key +
                    "\r\nSec-WebSocket-Version: 13\r\n\r\n";
  if (send(fd_, req.data(), req.size(), MSG_NOSIGNAL) != (ssize_t)req.size()) { close(); return err_ = "handshake send failed", false; }
  std::string resp;
  while (resp.find("\r\n\r\n") == std::string::npos) {
    pollfd q{fd_, POLLIN, 0};
    if (::poll(&q, 1, timeoutMs) != 1) { close(); return err_ = "handshake timeout", false; }
    char buf[1024];
    ssize_t n = recv(fd_, buf, sizeof buf, 0);
    if (n <= 0) { close(); return err_ = "handshake closed", false; }
    resp.append(buf, n);
    if (resp.size() > 8192) { close(); return err_ = "handshake too large", false; }
  }
  if (resp.rfind("HTTP/1.1 101", 0) != 0) { close(); return err_ = "upgrade rejected: " + resp.substr(0, resp.find("\r\n")), false; }
  rx_ = resp.substr(resp.find("\r\n\r\n") + 4);
  return true;
}

bool WsClient::sendFrame(uint8_t opcode, const uint8_t* data, size_t len) {
  if (fd_ < 0) return false;
  std::string f;
  f += (char)(0x80 | opcode);
  if (len < 126) f += (char)(0x80 | len);
  else if (len < 65536) { f += (char)(0x80 | 126); f += (char)(len >> 8); f += (char)len; }
  else { f += (char)(0x80 | 127); for (int i = 7; i >= 0; i--) f += (char)((uint64_t)len >> (8 * i)); }
  uint8_t mask[4];
  for (auto& b : mask) b = (uint8_t)rng();
  f.append((const char*)mask, 4);
  size_t off = f.size();
  f.append((const char*)data, len);
  for (size_t i = 0; i < len; i++) f[off + i] ^= mask[i & 3];
  size_t sent = 0;
  while (sent < f.size()) {
    pollfd p{fd_, POLLOUT, 0};
    if (::poll(&p, 1, 1000) != 1) return false;  // bounded: never blocks the net thread for long
    ssize_t n = ::send(fd_, f.data() + sent, f.size() - sent, MSG_NOSIGNAL);
    if (n <= 0) { if (errno == EAGAIN) continue; return false; }
    sent += n;
  }
  return true;
}

bool WsClient::sendText(const char* data, size_t len) { return sendFrame(0x1, (const uint8_t*)data, len); }

bool WsClient::readExact(uint8_t* out, size_t n, int timeoutMs) {
  while (rx_.size() < n) {
    pollfd p{fd_, POLLIN, 0};
    if (::poll(&p, 1, timeoutMs) != 1) return false;
    char buf[4096];
    ssize_t r = recv(fd_, buf, sizeof buf, 0);
    if (r <= 0) { if (r < 0 && errno == EAGAIN) continue; closeCode_ = closeCode_ ? closeCode_ : 1006; close(); return false; }
    rx_.append(buf, r);
  }
  memcpy(out, rx_.data(), n);
  rx_.erase(0, n);
  return true;
}

WsClient::Ev WsClient::poll(int timeoutMs, std::string* text) {
  if (fd_ < 0) return Ev::Closed;
  if (rx_.size() < 2) {
    pollfd p{fd_, POLLIN, 0};
    if (::poll(&p, 1, timeoutMs) != 1) return Ev::None;
  }
  uint8_t h[2];
  if (!readExact(h, 2, 2000)) return fd_ < 0 ? Ev::Closed : Ev::None;
  uint8_t op = h[0] & 0x0f;
  uint64_t len = h[1] & 0x7f;
  if (len == 126) { uint8_t e[2]; if (!readExact(e, 2, 2000)) return Ev::Closed; len = e[0] << 8 | e[1]; }
  else if (len == 127) { uint8_t e[8]; if (!readExact(e, 8, 2000)) return Ev::Closed; len = 0; for (int i = 0; i < 8; i++) len = len << 8 | e[i]; }
  if (len > 1 << 20) { close(); return Ev::Closed; }
  std::string payload(len, '\0');
  if (len && !readExact((uint8_t*)&payload[0], len, 2000)) return Ev::Closed;
  switch (op) {
    case 0x1: *text = std::move(payload); return Ev::Text;
    case 0x9: sendFrame(0xA, (const uint8_t*)payload.data(), payload.size()); return Ev::None;  // ping → pong
    case 0x8:
      closeCode_ = payload.size() >= 2 ? ((uint8_t)payload[0] << 8 | (uint8_t)payload[1]) : 1005;
      sendFrame(0x8, (const uint8_t*)payload.data(), payload.size() >= 2 ? 2 : 0);
      close();
      return Ev::Closed;
    default: return Ev::None;
  }
}

void WsClient::close() {
  if (fd_ >= 0) ::close(fd_);
  fd_ = -1;
  rx_.clear();
}

}  // namespace knobwire_host
