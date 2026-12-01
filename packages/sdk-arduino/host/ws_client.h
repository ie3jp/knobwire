// Minimal WebSocket client (RFC 6455) over POSIX sockets, for running the SDK core on a PC
// against a real Hub. Test tooling only: plain ws://, no TLS, no extensions, does not verify
// Sec-WebSocket-Accept.
#pragma once
#include <stdint.h>

#include <string>

namespace knobwire_host {

class WsClient {
 public:
  ~WsClient() { close(); }
  /** url: ws://host:port/path. Returns false with `error()` set. */
  bool connect(const std::string& url, int timeoutMs);
  bool sendText(const char* data, size_t len);
  enum class Ev { None, Text, Closed };
  /** Waits up to timeoutMs for one event. Answers pings itself. */
  Ev poll(int timeoutMs, std::string* text);
  void close();
  bool open() const { return fd_ >= 0; }
  const std::string& error() const { return err_; }
  int closeCode() const { return closeCode_; }

 private:
  bool sendFrame(uint8_t opcode, const uint8_t* data, size_t len);
  bool readExact(uint8_t* buf, size_t n, int timeoutMs);
  int fd_ = -1;
  std::string err_;
  std::string rx_;  // buffered bytes after the HTTP response
  int closeCode_ = 0;
};

}  // namespace knobwire_host
