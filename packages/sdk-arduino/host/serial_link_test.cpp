// Unit tests for SerialLink edge cases that the pty integration test does not reach.
#include <stdio.h>
#include <string.h>

#include <string>

#include "../src/knobwire/core.h"
#include "../src/knobwire/serial_link.h"

using namespace knobwire;

static int failures = 0;
#define CHECK(c) do { if (!(c)) { printf("FAIL %s:%d %s\n", __FILE__, __LINE__, #c); failures++; } } while (0)

class FakePlatform : public Platform {
 public:
  uint64_t t = 1000;
  uint64_t micros() override { return t; }
  uint32_t random32() override { return 0x12345678; }
};

class FakeStream : public ByteStream {
 public:
  std::string in, out;
  size_t pos = 0, room = 4096;
  int read() override { return pos < in.size() ? (uint8_t)in[pos++] : -1; }
  size_t write(const uint8_t* d, size_t n) override { out.append((const char*)d, n); return n; }
  size_t writable() override { return room; }
};

int main() {
  // A port with no room: nothing is written (so loop() is not blocked), and the hello goes out later.
  {
    FakePlatform p;
    Core c(p);
    float g = 0;
    c.param("g", &g);
    Config cfg;
    cfg.deviceId = "t";
    cfg.secret = "00112233445566778899aabbccddeeff";
    CHECK(c.begin(cfg));
    FakeStream io;
    io.room = 0;
    SerialLink l(c, io);
    l.poll();
    CHECK(io.out.empty());
    io.room = 10;
    l.poll();
    CHECK(io.out.size() == 10);
    io.room = 4096;
    l.poll();
    CHECK(io.out.find("\"t\":\"hello\"") != std::string::npos);
    CHECK(io.out.back() == '\n');
    CHECK(l.stats().writeRefused == 0);
  }
  // A full queue refuses telemetry before other messages, and says so to the caller.
  {
    FakePlatform p;
    Core c(p);
    Config cfg;
    cfg.deviceId = "t";
    cfg.secret = "00112233445566778899aabbccddeeff";
    CHECK(c.begin(cfg));
    FakeStream io;
    io.room = 0;
    SerialLinkOptions o;
    o.txQueueBytes = 256;
    SerialLink l(c, io, o);
    l.poll();  // hello is queued
    std::string tm = "{\"t\":\"tm\",\"x\":\"" + std::string(200, 'x') + "\"}";
    std::string pv = "{\"t\":\"pv\",\"x\":\"" + std::string(200, 'x') + "\"}";
    CHECK(!l.send(tm.data(), tm.size()));
    CHECK(l.send(pv.data(), pv.size()));
    CHECK(l.stats().writeRefused == 1);
    for (int i = 0; i < 10; i++) l.send(pv.data(), pv.size());
    CHECK(l.stats().writeRefused > 1);  // bounded for every kind of message
  }
  // An oversize frame cut short by the next RS counts as tooLarge, and the next frame decodes.
  {
    FakePlatform p;
    Core c(p);
    Config cfg;
    cfg.deviceId = "t";
    cfg.secret = "00112233445566778899aabbccddeeff";
    CHECK(c.begin(cfg));
    FakeStream io;
    SerialLinkOptions o;
    o.maxRxFrame = 8;
    SerialLink l(c, io, o);
    io.in = std::string("\x1e") + std::string(100, 'x');
    const char* ping = "!ping";
    char crc[5];
    snprintf(crc, sizeof crc, "%04x", crc16((const uint8_t*)ping, 5));
    io.in += std::string("\x1e") + ping + "\x1f" + crc + "\n";
    l.poll();
    CHECK(l.stats().tooLarge == 1);
    CHECK(l.stats().malformed == 0);
    CHECK(io.out.find("!pong") != std::string::npos);
  }
  CHECK(crc16((const uint8_t*)"123456789", 9) == 0x29B1);
  if (!failures) printf("ALL OK\n");
  return failures ? 1 : 0;
}
