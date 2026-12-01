// Minimal Knobwire device for any ESP32 board (no sensors needed).
// 1. Register the device on the Hub:   knobwire-hub device add esp32-demo
// 2. Copy secrets.example.h to secrets.h and fill in Wi-Fi, the Hub address and the secret.
// 3. Flash, open the Dashboard (http://<hub>:7301/) and watch `sig`.
#include <WiFi.h>
#include <Knobwire.h>

#include "secrets.h"  // WIFI_SSID, WIFI_PASS, HUB_URL, DEVICE_SECRET

float gain = 1.0f;
float freqHz = 1.0f;
int32_t shape = 0;  // 0 sine, 1 square
bool enabled = true;
knobwire::Metric* sig;
knobwire::Metric* loopUs;

void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);  // no waiting: Knobwire connects whenever Wi-Fi is up

  Knobwire.param("gain", &gain).range(0, 10).step(0.01).persist().group("signal");
  Knobwire.param("freq_hz", &freqHz).range(0.1, 50).unit("Hz").persist().group("signal");
  Knobwire.param("shape", &shape, {"sine", "square"}).group("signal");
  Knobwire.param("enabled", &enabled);
  sig = &Knobwire.metric("sig").unit("V").rate(200);
  loopUs = &Knobwire.metric("loop_us").unit("us").rate(200).group("diag");
  Knobwire.action("ping", [](const knobwire::Args&, knobwire::Reply& r) { r.set("pong", true); });
  Knobwire.action("blink", [](const knobwire::Args& a, knobwire::Reply& r) {
    r.set("times", a.num("times"));
  }).arg("times", knobwire::Type::I32, 3, 1, 20);

  knobwire::Config cfg;
  cfg.deviceId = "esp32-demo";
  cfg.secret = DEVICE_SECRET;
  cfg.fw = "basic-0.1.0";
  cfg.board = ARDUINO_BOARD;
  if (!Knobwire.start(cfg, HUB_URL)) Serial.printf("Knobwire start failed: %s\n", Knobwire.error());
}

void loop() {
  static uint32_t next = micros();
  static double phase = 0;
  uint32_t t0 = micros();
  phase += 2 * PI * freqHz / 200.0;
  float s = (float)sin(phase);
  sig->push(enabled ? gain * (shape == 0 ? s : (s >= 0 ? 1.f : -1.f)) : 0.f);
  Knobwire.update();
  loopUs->push((float)(micros() - t0));  // how long the SDK calls took this iteration
  next += 5000;  // 200 Hz
  int32_t wait = (int32_t)(next - micros());
  if (wait > 0) delayMicroseconds(wait); else next = micros();
}
