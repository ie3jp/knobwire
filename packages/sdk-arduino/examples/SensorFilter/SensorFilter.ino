// Knobwire sample: smooth a noisy analog sensor and switch an output with a threshold.
// Tune the smoothing and the threshold from the Dashboard while the device runs.
//
// Hardware: any ESP32 board (arduino-esp32 2.0.x). Connect a sensor or a potentiometer
// (3.3 V, GND, wiper) to SENSOR_PIN. OUT_PIN goes high while the smoothed value is above the threshold.
//
// 1. Register the device on the Hub (Dashboard: Add Device), and copy the secret it shows.
// 2. Fill in the five settings below, then flash.
#include <WiFi.h>
#include <Knobwire.h>

#define WIFI_SSID "your-ssid"
#define WIFI_PASS "your-password"
#define HUB_URL "ws://192.168.1.10:7300/device/v1"  // this computer's IP address, port 7300
#define DEVICE_ID "sensor-01"
#define DEVICE_SECRET "paste-the-64-hex-secret-here"

const int SENSOR_PIN = 34;  // an ADC1 pin (ADC2 pins do not work while Wi-Fi is on)
const int OUT_PIN = 2;      // the on-board LED on many ESP32 boards
const int SAMPLE_HZ = 100;

// Values you can change from the Dashboard. Knobwire writes them between loop() runs.
float alpha = 0.2f;        // weight of each new reading: 1 = no smoothing, 0.05 = heavy smoothing
float threshold = 1.65f;   // V
float hysteresis = 0.02f;  // V: the output turns off at threshold - hysteresis

knobwire::Metric* raw;
knobwire::Metric* smoothed;
knobwire::Metric* out;

float filtered = 0;
bool on = false;

void setup() {
  Serial.begin(115200);
  pinMode(OUT_PIN, OUTPUT);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);  // Knobwire connects by itself once Wi-Fi is up

  Knobwire.param("alpha", &alpha).name("Smoothing").range(0.01, 1).step(0.01).persist().group("filter");
  Knobwire.param("threshold", &threshold).name("Threshold").unit("V").range(0, 3.3).step(0.01).persist().group("output");
  Knobwire.param("hysteresis", &hysteresis).name("Hysteresis").unit("V").range(0, 0.5).step(0.01).persist().group("output");
  raw = &Knobwire.metric("raw").name("Sensor").unit("V").rate(SAMPLE_HZ);
  smoothed = &Knobwire.metric("smoothed").name("Smoothed").unit("V").rate(SAMPLE_HZ);
  out = &Knobwire.metric("out").name("Output").rate(SAMPLE_HZ);

  knobwire::Config cfg;
  cfg.deviceId = DEVICE_ID;
  cfg.secret = DEVICE_SECRET;
  cfg.fw = "sensor-filter-0.1.0";
  cfg.board = ARDUINO_BOARD;
  if (!Knobwire.start(cfg, HUB_URL)) Serial.printf("Knobwire start failed: %s\n", Knobwire.error());
  filtered = analogReadMilliVolts(SENSOR_PIN) / 1000.0f;
}

void loop() {
  static uint32_t next = micros();
  float v = analogReadMilliVolts(SENSOR_PIN) / 1000.0f;
  filtered += alpha * (v - filtered);  // exponential moving average
  if (!on && filtered > threshold) on = true;
  else if (on && filtered < threshold - hysteresis) on = false;
  digitalWrite(OUT_PIN, on ? HIGH : LOW);

  raw->push(v);
  smoothed->push(filtered);
  out->push(on ? 1.0f : 0.0f);
  Knobwire.update();  // sends the readings and applies changed values

  next += 1000000 / SAMPLE_HZ;
  int32_t wait = (int32_t)(next - micros());
  if (wait > 0) delayMicroseconds(wait); else next = micros();
}
