# Arduino SDK

The Arduino library in `packages/sdk-arduino` connects an ESP32 to the Hub.

| Status | |
|---|---|
| Tested in this repo | The protocol core, built on a PC and run against a real Hub (`tests/sdk-host.test.ts`) |
| Compile-checked | ESP32 port on arduino-esp32 2.0.14 (later changes to `esp32_port.cpp` not re-checked) |
| Reported by the author | Runs on one M5Stack StopWatch (ESP32-S3) |
| Not supported yet | arduino-esp32 3.x |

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

## Threads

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

Use arduino-esp32 2.0.x (Arduino IDE: Boards Manager → "esp32 by Espressif Systems", version 2.0.x,
or the M5Stack core 2.1.x). Only 2.0.14 has been checked: example `Basic` built with no warnings
(848,693 B flash, 45,288 B static RAM on an ESP32-S3). On the M5Stack core 2.1.4, `Basic` and `SensorFilter`
built with no warnings for ESP32-S3 (`m5stack_stamp_s3`) and classic ESP32 (`m5stack_core`). arduino-esp32 3.x moved the WebSocket
client out of the core, so the library stops with an `#error` there.
