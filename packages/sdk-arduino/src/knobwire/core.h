// Knobwire device SDK core: protocol v1, independent of Arduino and of the network stack.
//
// Threading model
//   App thread  : registration, begin(), Metric::push(), log(), setState(), update().
//                 Only this thread reads or writes user variables and runs action callbacks.
//   Net thread  : onOpen(), onText(), onClose(), tick(). Never touches user variables.
//   Metric::push() is lock-free (single-producer/single-consumer ring) and never blocks or
//   allocates. Everything else crossing threads goes through small mutex-protected queues.
#pragma once
#include <stdint.h>

#include <atomic>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

#include "json.h"

namespace knobwire {

static const char* const SDK_VERSION = "knobwire-arduino/0.1.0";

enum class Type : uint8_t { F32, I32, Bool, Enum };
enum class Level : uint8_t { Debug, Info, Warn, Error };

/** Board services the core needs. */
class Platform {
 public:
  virtual ~Platform() = default;
  virtual uint64_t micros() = 0;
  virtual uint32_t random32() = 0;
  virtual bool hasStorage() { return false; }
  virtual bool load(const char* /*key*/, double* /*v*/) { return false; }
  virtual bool save(const char* /*key*/, double /*v*/) { return false; }
  virtual bool canReboot() { return false; }
  virtual void reboot() {}
};

/** Network side. `send` is only called from the net thread. */
class Transport {
 public:
  virtual ~Transport() = default;
  virtual bool send(const char* data, size_t len) = 0;
  virtual void close() = 0;
};

class Core;

class Param {
 public:
  Param& name(const char* s) { name_ = s; return *this; }
  Param& desc(const char* s) { desc_ = s; return *this; }
  Param& unit(const char* s) { unit_ = s; return *this; }
  Param& range(double lo, double hi) { min_ = lo; max_ = hi; hasMin_ = hasMax_ = true; return *this; }
  Param& step(double s) { step_ = s; return *this; }
  Param& group(const char* g) { group_ = g; return *this; }
  /** Value can be saved to flash with param.persist and is restored at boot. */
  Param& persist() { persist_ = true; return *this; }
  Param& readonly() { readonly_ = true; return *this; }
  /** Changes need human approval at the Hub. */
  Param& confirm(const char* note = nullptr) { confirm_ = true; if (note) note_ = note; return *this; }
  /** Largest allowed change per set. Enforced on the device too. */
  Param& maxStep(double s) { maxStep_ = s; return *this; }
  /** Called on the app thread after a remote change. */
  Param& onChange(std::function<void()> f) { onChange_ = std::move(f); return *this; }

 private:
  friend class Core;
  std::string id_, name_, desc_, unit_, group_, note_;
  Type type_ = Type::F32;
  void* ptr_ = nullptr;
  double def_ = 0;
  double min_ = 0, max_ = 0, step_ = 0, maxStep_ = 0;
  bool hasMin_ = false, hasMax_ = false, persist_ = false, readonly_ = false, confirm_ = false;
  std::vector<std::string> options_;
  std::function<void()> onChange_;
  double sent_ = 0;  // last value reported to the Hub (app thread)
  bool sentValid_ = false;
  double read() const;
  void write(double v);
};

class Metric {
 public:
  Metric& name(const char* s) { name_ = s; return *this; }
  Metric& unit(const char* s) { unit_ = s; return *this; }
  Metric& rate(double hz) { rate_ = hz; return *this; }
  Metric& group(const char* g) { group_ = g; return *this; }
  /** O(1), lock-free, never blocks. Drops the sample (and counts it) when the buffer is full. */
  void push(float v);
  void pushAt(uint64_t tUs, float v);

 private:
  friend class Core;
  struct Sample { uint64_t t; float v; };
  Core* core_ = nullptr;
  uint16_t index_ = 0;
  std::string id_, name_, unit_, group_;
  double rate_ = 0;
  std::unique_ptr<Sample[]> ring_;
  uint32_t cap_ = 0;
  std::atomic<uint32_t> head_{0}, tail_{0};
};

/** Arguments of an action call (already validated against the declared args). */
class Args {
 public:
  explicit Args(const JVal* v) : v_(v) {}
  double num(const char* key, double def = 0) const;
  bool flag(const char* key, bool def = false) const;
  std::string str(const char* key, const char* def = "") const;
  bool has(const char* key) const { return v_ && v_->get(key); }

 private:
  const JVal* v_;
};

/** Result of an action. Default: ok with an empty object. */
class Reply {
 public:
  Reply& set(const char* key, double v);
  Reply& set(const char* key, bool v);
  Reply& set(const char* key, const char* v);
  /** code: precondition_failed, busy, invalid_args, internal, ... */
  void fail(const char* code, const char* msg = "") { ok_ = false; code_ = code; msg_ = msg; }

 private:
  friend class Core;
  bool ok_ = true;
  std::string code_, msg_;
  JVal obj_{};
};

using ActionFn = std::function<void(const Args&, Reply&)>;

class Action {
 public:
  Action& name(const char* s) { name_ = s; return *this; }
  Action& desc(const char* s) { desc_ = s; return *this; }
  Action& confirm() { confirm_ = true; return *this; }
  Action& timeoutMs(uint32_t ms) { timeout_ = ms; return *this; }
  Action& preconditions(const char* s) { pre_ = s; return *this; }
  /** Declare a numeric/bool argument. Values outside [lo, hi] are rejected before the callback. */
  Action& arg(const char* id, Type t, double def, double lo = 0, double hi = 0, const char* unit = nullptr);

 private:
  friend class Core;
  struct ArgDef { std::string id, unit; Type type; double def, lo, hi; bool ranged; };
  std::string id_, name_, desc_, pre_;
  bool confirm_ = false;
  uint32_t timeout_ = 0;
  std::vector<ArgDef> args_;
  ActionFn fn_;
};

struct Config {
  const char* deviceId = nullptr;
  /** Hex or plain-text shared secret registered at the Hub (`knobwire-hub device add`). */
  const char* secret = nullptr;
  const char* fw = "0.0.0";
  const char* board = nullptr;
  /** Samples per metric buffer. RAM = 16 bytes × this × metrics. */
  uint32_t bufferSamples = 1024;
  uint32_t batchMs = 50;
  /** Upper bound of samples per telemetry message (keeps messages well under the Hub limit). */
  uint32_t maxBatchSamples = 2000;
  uint32_t maxQueuedMessages = 64;
  /** cap for responses and pv (kept when logs are dropped); beyond it they are dropped and counted */
  uint32_t maxQueuedImportant = 64;
};

struct Stats {
  uint32_t connects = 0, batches = 0, sendFailures = 0, droppedSamples = 0, droppedMessages = 0, rpcs = 0;
  /** responses/pv dropped because the queue for them was full, or stale after a reconnect */
  uint32_t droppedImportant = 0, staleResponses = 0;
  bool ready = false;
};

class Core {
 public:
  explicit Core(Platform& p) : plat_(p) {}

  // --- registration (before begin) ------------------------------------------------
  Param& param(const char* id, float* v);
  Param& param(const char* id, int32_t* v);
  Param& param(const char* id, bool* v);
  /** Enum param: *v is the index into `options`; it is sent as the option string. */
  Param& param(const char* id, int32_t* v, std::initializer_list<const char*> options);
  Metric& metric(const char* id);
  Action& action(const char* id, ActionFn fn);
  void state(const char* id, Type t);

  /** Freezes the schema, loads persisted values, picks a new boot id. Returns false on bad config. */
  bool begin(const Config& c);
  const char* error() const { return err_.c_str(); }

  // --- app thread ---------------------------------------------------------------
  /** Runs remote param changes and actions, reports local param changes. Call from loop(). */
  void update();
  void log(Level l, const char* msg);
  void setState(const char* id, double v);
  void setState(const char* id, bool v);
  void setState(const char* id, const char* v);
  Stats stats() const;
  bool ready() const { return ready_.load(); }

  // --- net thread -----------------------------------------------------------------
  void onOpen(Transport& t);
  void onText(const char* data, size_t len);
  void onClose();
  /** Flushes telemetry and queued messages. Call every few ms from the net thread. */
  void tick();

  const std::string& bootId() const { return boot_; }
  const std::string& schemaHash() const { return hash_; }
  uint64_t now() { return plat_.micros(); }

 private:
  friend class Metric;
  Param& addParam(const char* id, Type t, void* ptr);
  void buildSchema();
  std::string schemaJson() const;
  void handleRequest(const JVal& req);
  bool validate(const Param& p, const JVal& v, double* out, std::string* code, std::string* msg) const;
  void writeValue(JWriter& w, const Param& p, double v) const;
  void respondOk(uint32_t id, const std::string& rJson);
  void respondErr(uint32_t id, const char* code, const std::string& msg, int64_t gen = -1);
  /** false if the queue was full and the message was dropped */
  bool enqueue(std::string&& msg, bool important, bool res = false, int64_t gen = -1);
  void sendPv(bool all);
  std::string storageKey(const std::string& id) const;
  void flushTelemetry();
  bool sendNow(const std::string& s);

  Platform& plat_;
  Config cfg_;
  std::string err_, boot_, hash_, schema_, key_;
  bool begun_ = false;
  std::deque<Param> params_;
  std::deque<Metric> metrics_;
  std::deque<Action> actions_;
  struct StateDef { std::string id; Type t; };
  std::vector<StateDef> states_;

  // net → app
  mutable std::mutex inMu_;
  // raw request JSON, with the connection generation it arrived on (gen_)
  struct In { uint32_t gen; std::string raw; };
  std::deque<In> inbox_;
  bool wantPvAll_ = false;
  // app → net
  // res: an RPC response, meaningful only on the connection its request came in on (gen)
  struct Out { std::string msg; bool res; uint32_t gen; };
  uint32_t reqGen_ = 0;  // app thread: generation of the request being handled (update())
  mutable std::mutex outMu_;
  std::deque<Out> outbox_;
  // net-thread state.
  // netMu_ serialises the connection callbacks (onOpen/onText/onClose). tick() never takes it and
  // onText never sends while Ready, so no lock of ours is held across a transport send that a
  // transport callback could wait on (H4: the ESP32 websocket client fires events under its own lock).
  std::mutex netMu_;
  std::mutex sendMu_;  // serialises tick()
  std::atomic<uint32_t> gen_{0};  // bumped on every open/close
  std::atomic<Transport*> tx_{nullptr};
  enum class Phase { Closed, Hello, Auth, Ready };
  std::atomic<Phase> phase_{Phase::Closed};
  std::atomic<bool> ready_{false};
  uint32_t seq_ = 0;
  uint64_t lastFlushUs_ = 0;
  std::atomic<uint32_t> dropped_{0};  // samples lost (buffer full, NaN, failed send)
  std::atomic<uint32_t> droppedMsgs_{0};
  std::atomic<uint32_t> droppedImportant_{0}, staleResponses_{0};
  uint32_t logSeq_ = 0, evSeq_ = 0;
  uint64_t rebootAtUs_ = 0;
  // counters written by the net or app thread and read by stats() from the app thread: atomic (Codex review 2026-12-01)
  std::atomic<uint32_t> connects_{0}, batches_{0}, sendFailures_{0}, rpcs_{0};
};

}  // namespace knobwire
