// Knobwire over the USB cable: no Wi-Fi, no sensor, nothing to install on the computer.
//
// 1. Flash this sketch. On boards with native USB (ESP32-S3, C3, ...) set
//    Tools > USB CDC On Boot > Enabled first, so that Serial is the USB port.
// 2. Close the Serial Monitor: only one program can use the port.
// 3. Open https://ie3jp.github.io/knobwire/#/setup in Chrome, Edge or Firefox on a computer
//    and choose this board's port.
//
// The sketch makes a noisy signal and smooths it. Change Smoothing and compare before and after.
#include <Knobwire.h>

float alpha = 0.2f;  // weight of each new reading: 1 = no smoothing, 0.05 = heavy smoothing
float noise = 0.3f;

knobwire::Metric* raw;
knobwire::Metric* smoothed;
float filtered = 0;

void setup() {
  Serial.begin(115200);
  Knobwire.param("alpha", &alpha).name("Smoothing").range(0.01, 1).step(0.01).persist();
  Knobwire.param("noise", &noise).name("Noise").range(0, 1).step(0.01);
  raw = &Knobwire.metric("raw").name("Signal").rate(100);
  smoothed = &Knobwire.metric("smoothed").name("Smoothed").rate(100);
  if (!Knobwire.start(Serial)) Serial.println(Knobwire.error());
}

void loop() {
  float v = sinf(millis() / 1000.0f) + noise * (random(-1000, 1001) / 1000.0f);
  filtered += alpha * (v - filtered);
  raw->push(v);
  smoothed->push(filtered);
  Knobwire.update();  // sends the readings and applies changed values
  delay(10);
}
