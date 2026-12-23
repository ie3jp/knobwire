# Knobwire Arduino library

Change values on a running ESP32 from the browser, and compare the readings before and after each
change. You don't rebuild or reflash to try a value.

## Start with a USB cable

1. Open **File → Examples → Knobwire → Usb**. It needs no sensor and no Wi-Fi.
2. If the board has native USB (ESP32-S3, C3 and others), set **Tools → USB CDC On Boot** to Enabled.
3. Flash it and close the Serial Monitor.
4. Open [ie3jp.github.io/knobwire](https://ie3jp.github.io/knobwire/#/setup) in Chrome, Edge or
   Firefox (151 or later) on a computer and choose the board's port.

In your own sketch:

```cpp
#include <Knobwire.h>

float alpha = 0.2f;
knobwire::Metric* smoothed;

void setup() {
  Serial.begin(115200);
  Knobwire.param("alpha", &alpha).range(0.01, 1);       // a value you can change
  smoothed = &Knobwire.metric("smoothed").rate(100);    // a value the device measures
  Knobwire.start(Serial);
}

void loop() {
  // ... smoothed->push(value);
  Knobwire.update();
}
```

USB has not been tried on a real board yet. What has been tested is listed in
[docs/sdk.md](https://github.com/ie3jp/knobwire/blob/main/docs/sdk.md), with the full API.

## Wi-Fi

`examples/Basic` (no sensor) and `examples/SensorFilter` connect over Wi-Fi to a
[Knobwire Hub](https://github.com/ie3jp/knobwire#readme) on your computer. This needs arduino-esp32
2.0.x; with 3.x and later, use USB. For `Basic`, copy `secrets.example.h` to `secrets.h` and fill it in.

## Install by hand

Copy the `packages/sdk-arduino` folder of the
[repository](https://github.com/ie3jp/knobwire) into your Arduino `libraries` folder as `Knobwire`.
