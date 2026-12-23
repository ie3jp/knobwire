# Arduino SDK

The Arduino library in `packages/sdk-arduino` connects an ESP32 to the Hub.

| Status | |
|---|---|
| Tested in this repo | The protocol core, built on a PC and run against a real Hub (`tests/sdk-host.test.ts`) |
| Compile-checked | ESP32 port on arduino-esp32 2.0.14 (later changes to `esp32_port.cpp` not re-checked) |
| Reported by the author | Runs on one M5Stack StopWatch (ESP32-S3) |
| USB | The serial link, built on a PC and run against a real Hub through a pseudo-terminal (`tests/usb.test.ts`). Not run on a real board yet |
| Built in CI | See `.github/workflows/arduino.yml` for the boards and arduino-esp32 versions |
| Not supported yet | Wi-Fi on arduino-esp32 3.x and later (USB only there) |

## Example

```cpp
#include <WiFi.h>
#include <Knobwire.h>

float alpha = 0.1f;
knobwire::Metric* ax;

void setup() {
  WiFi.begin(SSID, PASS);  // the sketch connects Wi-Fi itself
  Knobwire.param("filter.alpha", &alpha).range(0.001, 1).step(0.001).persist();
  ax = &Knobwire.metric("imu.accel.x").unit("m/s^2").rate(100);
  Knobwire.action("calibrate", [](const knobwire::Args&, knobwire::Reply& r) { r.set("ok", true); }).confirm();
  knobwire::Config cfg;
  cfg.deviceId = "my-device";
  cfg.secret = DEVICE_SECRET;  // shown when you add the device in the Dashboard
  cfg.fw = "1.0.0";
  Knobwire.start(cfg, "ws://192.168.1.10:7300/device/v1");
}

void loop() {
  ax->push(readAccelX());  // constant time, no allocation, no network
  Knobwire.update();       // applies param changes and runs actions on this thread
}
```

## USB

```cpp
void setup() {
  Serial.begin(115200);
  // ...params and metrics as above...
  Knobwire.start(Serial);  // no Hub address, device ID or secret needed
}
```

Then open [the Knobwire page](https://ie3jp.github.io/knobwire/#/setup) in Chrome, Edge or Firefox
(151 or later) on a computer and choose the board's port. Full sketch: `examples/Usb`.

- On boards with native USB, set **USB CDC On Boot** to Enabled so that `Serial` is the USB port.
- Everything runs inside `update()`, which never waits for the port. When the port is slower than
  the sketch, telemetry is dropped and counted.
- On boards with a USB-serial chip the link carries about 11.5 kB/s, and only what fits the serial
  buffer (128 bytes by default) leaves per `update()`. If samples are dropped, call `update()` more
  often or call `Serial.setTxBufferSize(2048)` before `Serial.begin()`.
- You can still use `Serial.println()` from `loop()`. Never print from an interrupt or another task:
  it could land inside a message.

## Threads

This section is about Wi-Fi.


- Your variables are read and written, and actions run, only inside `Knobwire.update()` on the
  `loop()` thread.
- A separate FreeRTOS task sends telemetry every 50 ms. It never touches your variables.
- Each metric buffers 1024 samples. When the buffer is full, the newest sample is dropped and
  reported to the Hub as dropped. NaN and Inf samples are dropped the same way.
- Requests from the Hub wait for the next `update()`. If `loop()` blocks for longer than the
  Hub's timeout (3 s by default), the request fails at the Hub.

## Behavior

- The device validates every change again (type, range, options, read-only, `max_step`), and its
  result is final.
- Persisted params are stored in NVS. An invalid stored value falls back to the default in code.
- Reboot: the device replies, waits 300 ms, then restarts from `update()`.
- Not implemented yet: mDNS discovery (use the Hub's IP address), TLS, string params.

## Building for ESP32

For Wi-Fi, use arduino-esp32 2.0.x (Arduino IDE: Boards Manager → "esp32 by Espressif Systems", version 2.0.x,
or the M5Stack core 2.1.x). Builds checked so far, all with no warnings:

- arduino-esp32 2.0.14: `Basic` on an ESP32-S3 (848,693 B flash, 45,288 B static RAM).
- M5Stack core 2.1.4: `Basic` and `SensorFilter` for ESP32-S3 (`m5stack_stamp_s3`) and classic
  ESP32 (`m5stack_core`).

arduino-esp32 3.x moved the WebSocket client out of the core, so there `Knobwire.start(cfg, url)`
stops the build with a message. `Knobwire.start(Serial)` does not need it.
