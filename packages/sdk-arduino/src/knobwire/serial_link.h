// Serial link for the Knobwire core: protocol v1 over a UART or USB CDC byte stream.
// Framing (same as the Hub, docs/protocol.md):
//   frame = 0x1E payload 0x1F crc16(4 lowercase hex) 0x0A
//   payload = protocol JSON ("{...}") or link control ("!ping", "!pong", "!close <code> <reason>")
// Bytes outside frames are ignored here, so Serial.println() debug output between frames is fine
// (the Hub shows it as console lines). Never print from an interrupt: it could split a frame.
//
// Single-threaded: call poll() often (e.g. from loop()); it reads, dispatches, handles
// retries and calls Core::tick(). On a board with a network task you can instead call it from
// that task, exactly like the WebSocket ports call onText()/tick().
#pragma once
#include <stddef.h>
#include <stdint.h>

#include <string>

#include "core.h"

namespace knobwire {

/** Byte I/O the link needs. Arduino: wrap a Stream (see KnobwireUsb.h). */
class ByteStream {
 public:
  virtual ~ByteStream() = default;
  /** Next byte, or -1 when nothing is available. Must not block. */
  virtual int read() = 0;
  /** Write bytes. Never called with more than writable(). Returns the number written. */
  virtual size_t write(const uint8_t* data, size_t len) = 0;
  /** Bytes that can be written right now without blocking. */
  virtual size_t writable() = 0;
};

/** CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF). crc16("123456789") == 0x29B1. */
uint16_t crc16(const uint8_t* data, size_t len, uint16_t crc = 0xFFFF);

struct SerialLinkOptions {
  /** Resend hello when no welcome arrived within this time (Hub not running, port not open yet). */
  uint32_t helloRetryMs = 2000;
  /** While connected: restart the handshake when nothing (not even !ping) came from the Hub for
   *  this long. 0 disables. The Hub pings every heartbeat_ms (default 15 s). */
  uint32_t silenceMs = 45000;
  /** Wait this long after a !close before saying hello again. */
  uint32_t reopenDelayMs = 200;
  /** Largest Hub→device frame accepted (requests are small). Longer frames are dropped. */
  size_t maxRxFrame = 4096;
  /** Max bytes read per poll() (bounds the time spent in one call). */
  size_t maxReadPerPoll = 512;
  /** Outgoing bytes wait here until the port has room, so poll() never blocks loop(). A telemetry
   *  frame that would exceed this is refused (its samples are counted as dropped). Other messages
   *  may use up to four times as much, because nothing would resend them. */
  size_t txQueueBytes = 4096;
};

struct SerialLinkStats {
  uint32_t framesIn = 0, framesOut = 0, crcErrors = 0, malformed = 0, tooLarge = 0;
  uint32_t hellos = 0, hubCloses = 0, silenceResets = 0, writeRefused = 0;
};

class SerialLink : public Transport {
 public:
  SerialLink(Core& core, ByteStream& io, const SerialLinkOptions& o = SerialLinkOptions());
  /** Change options before the first poll(). */
  void configure(const SerialLinkOptions& o) { o_ = o; }
  void poll();
  bool send(const char* data, size_t len) override;
  void close() override;
  const SerialLinkStats& stats() const { return st_; }
  /** Code of the last !close from the Hub (e.g. 4003 = authentication failed), 0 if none. */
  int lastCloseCode() const { return lastClose_; }

 private:
  void onByte(uint8_t b);
  void onFrame();
  void restart(uint64_t delayUs);
  bool writeFrame(const char* payload, size_t len);
  void flush();

  Core& core_;
  ByteStream& io_;
  SerialLinkOptions o_;
  SerialLinkStats st_;
  std::string rx_, tx_;
  bool inFrame_ = false, overflow_ = false;
  bool open_ = false;
  uint64_t openedAt_ = 0, lastRx_ = 0, reopenAt_ = 0;
  int lastClose_ = 0;
};

}  // namespace knobwire
