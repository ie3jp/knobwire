#include "serial_link.h"

#include <stdlib.h>
#include <string.h>

namespace knobwire {

static const uint8_t RS = 0x1E, US = 0x1F, LF = 0x0A;

uint16_t crc16(const uint8_t* d, size_t n, uint16_t crc) {
  for (size_t i = 0; i < n; i++) {
    crc ^= (uint16_t)d[i] << 8;
    for (int k = 0; k < 8; k++) crc = (crc & 0x8000) ? (uint16_t)((crc << 1) ^ 0x1021) : (uint16_t)(crc << 1);
  }
  return crc;
}

SerialLink::SerialLink(Core& core, ByteStream& io, const SerialLinkOptions& o) : core_(core), io_(io), o_(o) {}

bool SerialLink::writeFrame(const char* p, size_t n) {
  static const char hex[] = "0123456789abcdef";
  uint16_t c = crc16(reinterpret_cast<const uint8_t*>(p), n);
  uint8_t tail[6] = {US, (uint8_t)hex[(c >> 12) & 15], (uint8_t)hex[(c >> 8) & 15], (uint8_t)hex[(c >> 4) & 15], (uint8_t)hex[c & 15], LF};
  // Telemetry is high-volume and its loss is counted (`drop`), so it is the first to be refused
  // when the port is slower than the sketch. Losing a schema, a value or a response would leave
  // the Hub with stale data and nothing would resend it, so those may queue further.
  static const char tm[] = "{\"t\":\"tm\"";
  bool isTelemetry = n >= sizeof tm - 1 && !memcmp(p, tm, sizeof tm - 1);
  size_t cap = isTelemetry ? o_.txQueueBytes : 4 * o_.txQueueBytes;
  if (!tx_.empty() && tx_.size() + n + 7 > cap) {
    st_.writeRefused++;
    return false;
  }
  tx_ += (char)RS;
  tx_.append(p, n);
  tx_.append(reinterpret_cast<const char*>(tail), sizeof tail);
  st_.framesOut++;
  flush();
  return true;
}

void SerialLink::flush() {
  if (tx_.empty()) return;
  size_t room = io_.writable();
  size_t n = room < tx_.size() ? room : tx_.size();
  if (!n) return;
  tx_.erase(0, io_.write(reinterpret_cast<const uint8_t*>(tx_.data()), n));
}

bool SerialLink::send(const char* data, size_t len) {
  if (!open_) return false;
  return writeFrame(data, len);
}

void SerialLink::close() {
  if (!open_) return;
  static const char bye[] = "!close 1000 device closed";
  writeFrame(bye, sizeof bye - 1);
  restart(0);
}

void SerialLink::restart(uint64_t delayUs) {
  if (open_) core_.onClose();
  open_ = false;
  reopenAt_ = core_.now() + delayUs;
}

void SerialLink::poll() {
  uint64_t now = core_.now();
  if (!open_ && now >= reopenAt_) {
    open_ = true;
    openedAt_ = lastRx_ = now;
    st_.hellos++;
    tx_.clear();  // left over from the old connection; a cut frame ends at the next RS
    core_.onOpen(*this);  // sends hello
  }
  for (size_t i = 0; i < o_.maxReadPerPoll; i++) {
    int b = io_.read();
    if (b < 0) break;
    onByte((uint8_t)b);
  }
  now = core_.now();
  if (open_ && !core_.ready() && now - openedAt_ >= (uint64_t)o_.helloRetryMs * 1000) {
    restart(0);  // no welcome: say hello again on the next poll
  } else if (open_ && core_.ready() && o_.silenceMs && now - lastRx_ >= (uint64_t)o_.silenceMs * 1000) {
    st_.silenceResets++;
    restart(0);
  }
  if (open_) core_.tick();
  flush();
}

void SerialLink::onByte(uint8_t b) {
  if (b == RS) {
    if (inFrame_ && overflow_) st_.tooLarge++;  // oversize frame cut short by the next RS
    else if (inFrame_) st_.malformed++;
    inFrame_ = true;
    overflow_ = false;
    rx_.clear();
    return;
  }
  if (!inFrame_) return;  // console text or noise
  if (b == LF) {
    if (overflow_) st_.tooLarge++;
    else onFrame();
    inFrame_ = overflow_ = false;
    rx_.clear();
    return;
  }
  if (overflow_) return;
  if (rx_.size() >= o_.maxRxFrame + 5) {
    overflow_ = true;
    rx_.clear();
    return;
  }
  rx_.push_back((char)b);
}

static int hexv(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

void SerialLink::onFrame() {
  size_t n = rx_.size();
  if (n < 5 || (uint8_t)rx_[n - 5] != US) {
    st_.malformed++;
    return;
  }
  uint16_t want = 0;
  for (size_t i = n - 4; i < n; i++) {
    int v = hexv(rx_[i]);
    if (v < 0) {
      st_.malformed++;
      return;
    }
    want = (uint16_t)((want << 4) | v);
  }
  size_t len = n - 5;
  const char* p = rx_.data();
  if (crc16(reinterpret_cast<const uint8_t*>(p), len) != want) {
    st_.crcErrors++;
    return;
  }
  st_.framesIn++;
  lastRx_ = core_.now();
  if (len && p[0] == '!') {
    if (len == 5 && !memcmp(p, "!ping", 5)) {
      writeFrame("!pong", 5);
    } else if (len >= 7 && !memcmp(p, "!close ", 7)) {
      st_.hubCloses++;
      lastClose_ = atoi(std::string(p + 7, len - 7).c_str());
      // 4003 (auth failed) will fail again immediately: back off longer.
      restart((uint64_t)(lastClose_ == 4003 ? 10 * o_.reopenDelayMs : o_.reopenDelayMs) * 1000);
    }
    return;
  }
  if (open_) core_.onText(p, len);
}

}  // namespace knobwire
