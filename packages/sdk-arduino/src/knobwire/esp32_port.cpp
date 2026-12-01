// ESP32 port: esp_timer clock, NVS (Preferences) storage, esp_websocket_client transport and a
// FreeRTOS network task. Compiled only for ARDUINO_ARCH_ESP32.
#if defined(ARDUINO_ARCH_ESP32)
#include <Arduino.h>
#include <Preferences.h>
#include <esp_random.h>
#include <esp_system.h>
#include <esp_idf_version.h>
#include <esp_timer.h>

#if __has_include(<esp_websocket_client.h>)
#include <esp_websocket_client.h>
#else
#error "esp_websocket_client.h not found. Knobwire needs the ESP-IDF websocket client (bundled with arduino-esp32 2.x; see README for 3.x)."
#endif

#include <string>

#include "../Knobwire.h"

knobwire::Esp32Device Knobwire;

namespace knobwire {

uint64_t Esp32Platform::micros() { return (uint64_t)esp_timer_get_time(); }
uint32_t Esp32Platform::random32() { return esp_random(); }

static Preferences prefs;
static bool prefsOpen = false;
static bool openPrefs() {
  if (!prefsOpen) prefsOpen = prefs.begin("knobwire", false);
  return prefsOpen;
}
bool Esp32Platform::load(const char* key, double* v) {
  if (!openPrefs()) return false;
  if (prefs.isKey(key)) {
    *v = prefs.getDouble(key, 0);
    return true;
  }
  // Values saved before the rename live in the old "pinloop" namespace: read them once and copy
  // them over, so a reflashed device keeps its saved params (Codex review 2026-12-01).
  Preferences old;
  if (!old.begin("pinloop", true)) return false;
  bool found = old.isKey(key);
  if (found) *v = old.getDouble(key, 0);
  old.end();
  if (found) prefs.putDouble(key, *v);
  return found;
}
bool Esp32Platform::save(const char* key, double v) { return openPrefs() && prefs.putDouble(key, v) == sizeof(double); }
void Esp32Platform::reboot() { esp_restart(); }

namespace {

class WsTransport : public Transport {
 public:
  esp_websocket_client_handle_t h = nullptr;
  bool send(const char* d, size_t n) override {
    if (!h || !esp_websocket_client_is_connected(h)) return false;
    // Bounded wait; this runs on the network task, never on loop().
    return esp_websocket_client_send_text(h, d, (int)n, pdMS_TO_TICKS(200)) == (int)n;
  }
  void close() override {
    if (h) esp_websocket_client_close(h, pdMS_TO_TICKS(200));
  }
};

/** Largest message accepted from the Hub (requests and schema acks are far smaller). */
constexpr size_t kMaxMessage = 16 * 1024;

struct NetState {
  Esp32Device* dev = nullptr;
  WsTransport tx;
  std::string rx;  // reassembles messages larger than the client buffer
  volatile bool closeReq = false;
};
NetState net;

void onWsEvent(void* arg, esp_event_base_t, int32_t id, void* data) {
  auto* st = static_cast<NetState*>(arg);
  auto* e = static_cast<esp_websocket_event_data_t*>(data);
  switch (id) {
    case WEBSOCKET_EVENT_CONNECTED:
      st->rx.clear();
      st->dev->onOpen(st->tx);
      break;
    case WEBSOCKET_EVENT_DATA:
      if (e->op_code != 0x1 && e->op_code != 0x0) break;  // text (and continuation)
      if (e->payload_offset == 0) st->rx.clear();
      // A message larger than any the Hub sends would only exhaust memory (a fake Hub could send
      // one): drop the connection instead of growing the buffer (Codex review 2026-12-01).
      if (e->payload_len > (int)kMaxMessage || st->rx.size() + e->data_len > kMaxMessage) {
        st->rx.clear();
        st->closeReq = true;  // closed from netTask: the client must not be closed from its own event handler
        break;
      }
      if (e->data_len > 0) st->rx.append(e->data_ptr, e->data_len);
      if (e->payload_offset + e->data_len >= e->payload_len) {
        st->dev->onText(st->rx.data(), st->rx.size());
        st->rx.clear();
      }
      break;
    case WEBSOCKET_EVENT_DISCONNECTED:
    case WEBSOCKET_EVENT_CLOSED:
    case WEBSOCKET_EVENT_ERROR:
      st->dev->onClose();
      break;
    default:
      break;
  }
}

void netTask(void* arg) {
  auto* st = static_cast<NetState*>(arg);
  for (;;) {
    if (st->closeReq) {
      st->closeReq = false;
      st->tx.close();
    }
    st->dev->tick();
    vTaskDelay(pdMS_TO_TICKS(5));
  }
}

}  // namespace

bool Esp32Device::start(const Config& cfg, const char* hubUrl, const NetOptions& opt) {
  if (!begin(cfg)) return false;
  net.dev = this;
  esp_websocket_client_config_t wc = {};
  wc.uri = hubUrl;
  wc.buffer_size = 4096;
#if defined(ESP_IDF_VERSION_MAJOR) && ESP_IDF_VERSION_MAJOR >= 5
  // Only the newer esp_websocket_client has these; IDF 4.4 reconnects after a fixed 10 s.
  wc.reconnect_timeout_ms = opt.reconnectMs;
  wc.network_timeout_ms = 5000;
#endif
  wc.task_stack = 6144;
  net.tx.h = esp_websocket_client_init(&wc);
  if (!net.tx.h) return false;
  esp_websocket_register_events(net.tx.h, WEBSOCKET_EVENT_ANY, onWsEvent, &net);
  if (esp_websocket_client_start(net.tx.h) != ESP_OK) return false;
  return xTaskCreatePinnedToCore(netTask, "knobwire", opt.stackBytes, &net, opt.priority, nullptr, opt.core) == pdPASS;
}

}  // namespace knobwire
#endif
