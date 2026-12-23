// Knobwire Arduino SDK. See README.md in this library.
//
//   #include <Knobwire.h>
//   float gain = 1;
//   knobwire::Metric* sig;
//   void setup() {
//     WiFi.begin(SSID, PASS);                 // the sketch owns Wi-Fi
//     Knobwire.param("gain", &gain).range(0, 10).persist();
//     sig = &Knobwire.metric("sig").unit("V").rate(100);
//     Knobwire.start(cfg, "ws://192.168.1.10:7300/device/v1");
//   }
//   void loop() { sig->push(read()); Knobwire.update(); }
//
// Over the USB cable instead of Wi-Fi (no Hub address, no secret):
//   Serial.begin(115200);
//   Knobwire.start(Serial);
#pragma once
#include "knobwire/core.h"

#if defined(ARDUINO_ARCH_ESP32)
#if __has_include(<esp_websocket_client.h>)
#define KNOBWIRE_HAS_WEBSOCKET 1
#endif

class Stream;

namespace knobwire {

class SerialLink;

/** Secret used over USB when the sketch sets none. Public: holding the cable is the permission.
 *  Same value as USB_SECRET in packages/protocol/src/serial.ts. */
static const char* const USB_SECRET = "0000000000000000000000000000000000000000000000000000000000000000";

class Esp32Platform : public Platform {
 public:
  uint64_t micros() override;
  uint32_t random32() override;
  bool hasStorage() override { return true; }
  bool load(const char* key, double* v) override;
  bool save(const char* key, double v) override;
  bool canReboot() override { return true; }
  void reboot() override;
};

struct NetOptions {
  /** FreeRTOS settings of the network task (Arduino's loop() runs on core 1). */
  uint32_t stackBytes = 8192;
  int core = 0;
  int priority = 1;
  /** Delay before reconnecting (esp_websocket_client). Ignored on ESP-IDF 4.4 (arduino-esp32 2.x), which uses a fixed 10 s. */
  int reconnectMs = 2000;
};

class Esp32Device : public Core {
 public:
  Esp32Device() : Core(platform_) {}
  /** Calls begin(cfg), then starts the network task. Returns false with error() set. */
#if defined(KNOBWIRE_HAS_WEBSOCKET)
  bool start(const Config& cfg, const char* hubUrl, const NetOptions& net = NetOptions());
#else
  bool start(const Config& cfg, const char* hubUrl, const NetOptions& net = NetOptions())
      __attribute__((error("Knobwire over Wi-Fi needs arduino-esp32 2.0.x. On 3.x and later use USB: Knobwire.start(Serial)")));
#endif
  /** Connects over a serial port the sketch has already begun, usually Serial (USB). Everything
   *  runs inside update(), so call it often. Without a deviceId the device is named after its
   *  chip ID; without a secret it uses USB_SECRET. Returns false with error() set. */
  bool start(Stream& port, Config cfg = Config());
  /** Call from loop(): serial traffic (USB only), then remote param changes and actions. */
  void update();

 private:
  Esp32Platform platform_;
  SerialLink* link_ = nullptr;
};

}  // namespace knobwire

extern knobwire::Esp32Device Knobwire;
#endif
