#include "core.h"

#include <math.h>
#include <string.h>

#include "sha256.h"

namespace knobwire {

static const char* typeName(Type t) {
  switch (t) {
    case Type::F32: return "f32";
    case Type::I32: return "i32";
    case Type::Bool: return "bool";
    case Type::Enum: return "enum";
  }
  return "f32";
}

static bool validId(const char* s) {
  size_t n = s ? strlen(s) : 0;
  if (n == 0 || n > 64) return false;
  for (size_t i = 0; i < n; i++) {
    char c = s[i];
    bool ok = (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || (i > 0 && (c == '.' || c == '_' || c == '-'));
    if (!ok) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------------------------
// Param / Metric / Args / Reply / Action

double Param::read() const {
  switch (type_) {
    case Type::F32: return *static_cast<float*>(ptr_);
    case Type::I32:
    case Type::Enum: return *static_cast<int32_t*>(ptr_);
    case Type::Bool: return *static_cast<bool*>(ptr_) ? 1 : 0;
  }
  return 0;
}

void Param::write(double v) {
  switch (type_) {
    case Type::F32: *static_cast<float*>(ptr_) = (float)v; break;
    case Type::I32:
    case Type::Enum: *static_cast<int32_t*>(ptr_) = (int32_t)v; break;
    case Type::Bool: *static_cast<bool*>(ptr_) = v != 0; break;
  }
}

void Metric::push(float v) { pushAt(core_->now(), v); }

void Metric::pushAt(uint64_t tUs, float v) {
  if (!cap_) return;  // begin() not called yet
  if (!isfinite(v)) {  // JSON cannot carry NaN/Inf; count it as a dropped sample
    core_->dropped_.fetch_add(1, std::memory_order_relaxed);
    return;
  }
  uint32_t h = head_.load(std::memory_order_relaxed);
  uint32_t next = (h + 1) % cap_;
  if (next == tail_.load(std::memory_order_acquire)) {
    core_->dropped_.fetch_add(1, std::memory_order_relaxed);
    return;
  }
  ring_[h] = Sample{tUs, v};
  head_.store(next, std::memory_order_release);
}

double Args::num(const char* key, double def) const {
  const JVal* x = v_ ? v_->get(key) : nullptr;
  if (!x) return def;
  if (x->type == JVal::Num) return x->n;
  if (x->type == JVal::Bool) return x->b ? 1 : 0;
  return def;
}
bool Args::flag(const char* key, bool def) const {
  const JVal* x = v_ ? v_->get(key) : nullptr;
  return x && x->type == JVal::Bool ? x->b : def;
}
std::string Args::str(const char* key, const char* def) const {
  const JVal* x = v_ ? v_->get(key) : nullptr;
  return x && x->type == JVal::Str ? x->s : std::string(def);
}

static JVal& replySlot(JVal& o, const char* key) {
  o.type = JVal::Obj;
  for (auto& kv : o.obj)
    if (kv.first == key) return kv.second;
  o.obj.emplace_back(key, JVal());
  return o.obj.back().second;
}
Reply& Reply::set(const char* key, double v) { JVal& s = replySlot(obj_, key); s = JVal(); s.type = JVal::Num; s.n = v; return *this; }
Reply& Reply::set(const char* key, bool v) { JVal& s = replySlot(obj_, key); s = JVal(); s.type = JVal::Bool; s.b = v; return *this; }
Reply& Reply::set(const char* key, const char* v) { JVal& s = replySlot(obj_, key); s = JVal(); s.type = JVal::Str; s.s = v; return *this; }

Action& Action::arg(const char* id, Type t, double def, double lo, double hi, const char* unit) {
  args_.push_back(ArgDef{id, unit ? unit : "", t, def, lo, hi, lo != 0 || hi != 0});
  return *this;
}

// ---------------------------------------------------------------------------------------------
// Registration

Param& Core::addParam(const char* id, Type t, void* ptr) {
  params_.emplace_back();
  Param& p = params_.back();
  p.id_ = id ? id : "";
  p.type_ = t;
  p.ptr_ = ptr;
  p.def_ = p.read();
  return p;
}
Param& Core::param(const char* id, float* v) { return addParam(id, Type::F32, v); }
Param& Core::param(const char* id, int32_t* v) { return addParam(id, Type::I32, v); }
Param& Core::param(const char* id, bool* v) { return addParam(id, Type::Bool, v); }
Param& Core::param(const char* id, int32_t* v, std::initializer_list<const char*> options) {
  Param& p = addParam(id, Type::Enum, v);
  for (const char* o : options) p.options_.emplace_back(o);
  return p;
}
Metric& Core::metric(const char* id) {
  metrics_.emplace_back();
  Metric& m = metrics_.back();
  m.id_ = id ? id : "";
  m.core_ = this;
  m.index_ = (uint16_t)(metrics_.size() - 1);
  return m;
}
Action& Core::action(const char* id, ActionFn fn) {
  actions_.emplace_back();
  Action& a = actions_.back();
  a.id_ = id ? id : "";
  a.fn_ = std::move(fn);
  return a;
}
void Core::state(const char* id, Type t) { states_.push_back(StateDef{id ? id : "", t}); }

std::string Core::storageKey(const std::string& id) const {
  // NVS keys are limited to 15 characters: use a short hash of the param id.
  uint8_t d[32];
  Sha256 s;
  s.update(reinterpret_cast<const uint8_t*>(id.data()), id.size());
  s.final(d);
  char hex[13];
  toHex(d, 6, hex);
  return std::string("p") + hex;
}

static int hexVal(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

bool Core::begin(const Config& c) {
  cfg_ = c;
  if (!validId(c.deviceId)) return err_ = "deviceId must match [a-z0-9][a-z0-9._-]{0,63}", false;
  size_t sl = c.secret ? strlen(c.secret) : 0;
  if (sl < 32 || sl % 2) return err_ = "secret must be the hex string printed by `knobwire-hub device add`", false;
  std::string key;
  for (size_t i = 0; i < sl; i += 2) {
    int a = hexVal(c.secret[i]), b = hexVal(c.secret[i + 1]);
    if (a < 0 || b < 0) return err_ = "secret is not hex", false;
    key += (char)(a << 4 | b);
  }
  key_ = key;
  for (auto& p : params_) {
    if (!validId(p.id_.c_str())) return err_ = "invalid param id: " + p.id_, false;
    if (!p.ptr_) return err_ = "null pointer for param " + p.id_, false;
    if (p.type_ == Type::Enum && (p.options_.empty() || p.def_ < 0 || p.def_ >= (double)p.options_.size()))
      return err_ = "enum param needs options and a valid initial index: " + p.id_, false;
  }
  for (auto& m : metrics_)
    if (!validId(m.id_.c_str())) return err_ = "invalid metric id: " + m.id_, false;
  for (auto& a : actions_)
    if (!validId(a.id_.c_str())) return err_ = "invalid action id: " + a.id_, false;
  if (c.bufferSamples < 2 || c.batchMs == 0 || c.maxBatchSamples == 0) return err_ = "invalid buffer settings", false;

  // Restore persisted values; anything invalid falls back to the compiled-in default.
  if (plat_.hasStorage()) {
    for (auto& p : params_) {
      if (!p.persist_) continue;
      double v;
      if (!plat_.load(storageKey(p.id_).c_str(), &v)) continue;
      JVal j;
      if (p.type_ == Type::Bool) { j.type = JVal::Bool; j.b = v != 0; }
      else if (p.type_ == Type::Enum) {
        if (v >= 0 && v < (double)p.options_.size()) { j.type = JVal::Str; j.s = p.options_[(size_t)v]; }
      } else { j.type = JVal::Num; j.n = v; }
      double out;
      std::string code, msg;
      if (validate(p, j, &out, &code, &msg)) p.write(out);
    }
  }
  for (auto& m : metrics_) {
    m.cap_ = c.bufferSamples;
    m.ring_.reset(new Metric::Sample[c.bufferSamples]);
  }
  char b[9];
  snprintf(b, sizeof b, "%08x", (unsigned)plat_.random32());
  boot_ = b;
  buildSchema();
  begun_ = true;
  return true;
}

void Core::writeValue(JWriter& w, const Param& p, double v) const {
  switch (p.type_) {
    case Type::F32: w.f32((float)v); break;
    case Type::I32: w.integer((int64_t)v); break;
    case Type::Bool: w.boolean(v != 0); break;
    case Type::Enum: w.str(v >= 0 && v < (double)p.options_.size() ? p.options_[(size_t)v] : std::string()); break;
  }
}

void Core::buildSchema() {
  std::string s;
  JWriter w(s);
  auto opt = [&](const char* k, const std::string& v) {
    if (!v.empty()) { w.raw(","); w.key(k).str(v); }
  };
  w.raw("{\"params\":[");
  for (size_t i = 0; i < params_.size(); i++) {
    const Param& p = params_[i];
    if (i) w.raw(",");
    w.raw("{").key("id").str(p.id_).raw(",").key("type").raw("\"").raw(typeName(p.type_)).raw("\"");
    opt("name", p.name_); opt("desc", p.desc_); opt("unit", p.unit_); opt("group", p.group_);
    w.raw(",").key("default"); writeValue(w, p, p.def_);
    if (p.hasMin_) { w.raw(",").key("min").num(p.min_); }
    if (p.hasMax_) { w.raw(",").key("max").num(p.max_); }
    if (p.step_ > 0) { w.raw(",").key("step").num(p.step_); }
    if (!p.options_.empty()) {
      w.raw(",").key("options").raw("[");
      for (size_t k = 0; k < p.options_.size(); k++) { if (k) w.raw(","); w.str(p.options_[k]); }
      w.raw("]");
    }
    if (p.readonly_) w.raw(",").key("readonly").boolean(true);
    if (p.persist_) w.raw(",").key("persist").boolean(true);
    if (p.confirm_ || p.maxStep_ > 0 || !p.note_.empty()) {
      w.raw(",").key("safety").raw("{");
      bool first = true;
      auto sep = [&] { if (!first) w.raw(","); first = false; };
      if (p.confirm_) { sep(); w.key("confirm").boolean(true); }
      if (p.maxStep_ > 0) { sep(); w.key("max_step").num(p.maxStep_); }
      if (!p.note_.empty()) { sep(); w.key("note").str(p.note_); }
      w.raw("}");
    }
    w.raw("}");
  }
  w.raw("],\"metrics\":[");
  for (size_t i = 0; i < metrics_.size(); i++) {
    const Metric& m = metrics_[i];
    if (i) w.raw(",");
    w.raw("{").key("id").str(m.id_).raw(",\"type\":\"f32\"");
    opt("name", m.name_); opt("unit", m.unit_); opt("group", m.group_);
    if (m.rate_ > 0) w.raw(",").key("rate_hz").num(m.rate_);
    w.raw("}");
  }
  w.raw("],\"actions\":[");
  for (size_t i = 0; i < actions_.size(); i++) {
    const Action& a = actions_[i];
    if (i) w.raw(",");
    w.raw("{").key("id").str(a.id_);
    opt("name", a.name_); opt("desc", a.desc_); opt("preconditions", a.pre_);
    if (a.confirm_) w.raw(",").key("confirm").boolean(true);
    if (a.timeout_) w.raw(",").key("timeout_ms").integer(a.timeout_);
    if (!a.args_.empty()) {
      w.raw(",").key("args").raw("[");
      for (size_t k = 0; k < a.args_.size(); k++) {
        const auto& d = a.args_[k];
        if (k) w.raw(",");
        w.raw("{").key("id").str(d.id).raw(",").key("type").raw("\"").raw(typeName(d.type)).raw("\"");
        if (!d.unit.empty()) w.raw(",").key("unit").str(d.unit);
        w.raw(",").key("default");
        if (d.type == Type::Bool) w.boolean(d.def != 0); else w.num(d.def);
        if (d.ranged) { w.raw(",").key("min").num(d.lo).raw(",").key("max").num(d.hi); }
        w.raw("}");
      }
      w.raw("]");
    }
    w.raw("}");
  }
  w.raw("],\"states\":[");
  for (size_t i = 0; i < states_.size(); i++) {
    if (i) w.raw(",");
    w.raw("{").key("id").str(states_[i].id).raw(",").key("type").raw("\"").raw(typeName(states_[i].t)).raw("\"}");
  }
  w.raw("]}");
  schema_ = s;
  uint8_t d[32];
  Sha256 h;
  h.update(reinterpret_cast<const uint8_t*>(s.data()), s.size());
  h.final(d);
  char hex[33];
  toHex(d, 16, hex);
  hash_ = hex;
}

// ---------------------------------------------------------------------------------------------
// App thread

/** Cut to at most n bytes without splitting a UTF-8 character (a split one makes the Hub drop the
 * connection: invalid UTF-8 in a text frame; Codex review 2026-12-01). */
static void utf8Truncate(std::string& s, size_t n) {
  if (s.size() <= n) return;
  while (n > 0 && (static_cast<unsigned char>(s[n]) & 0xC0) == 0x80) n--;
  s.resize(n);
}

bool Core::validate(const Param& p, const JVal& v, double* out, std::string* code, std::string* msg) const {
  switch (p.type_) {
    case Type::F32:
    case Type::I32:
      if (v.type != JVal::Num || !isfinite(v.n)) return *code = "invalid_type", *msg = "expected number", false;
      if (p.type_ == Type::I32 && (v.n != floor(v.n) || v.n < -2147483648.0 || v.n > 2147483647.0)) return *code = "invalid_type", *msg = "expected integer", false;
      if (p.type_ == Type::F32 && fabs(v.n) > 3.4028234663852886e38) return *code = "out_of_range", *msg = "not representable as f32", false;
      if (p.hasMin_ && v.n < p.min_) return *code = "out_of_range", *msg = "below min", false;
      if (p.hasMax_ && v.n > p.max_) return *code = "out_of_range", *msg = "above max", false;
      *out = v.n;
      return true;
    case Type::Bool:
      if (v.type != JVal::Bool) return *code = "invalid_type", *msg = "expected boolean", false;
      *out = v.b ? 1 : 0;
      return true;
    case Type::Enum:
      if (v.type != JVal::Str) return *code = "invalid_type", *msg = "expected string", false;
      for (size_t i = 0; i < p.options_.size(); i++)
        if (p.options_[i] == v.s) return *out = (double)i, true;
      return *code = "out_of_range", *msg = "not an option", false;
  }
  return false;
}

bool Core::enqueue(std::string&& msg, bool important, bool res, int64_t gen) {
  std::lock_guard<std::mutex> g(outMu_);
  // Logs and states go first when the queue is full; responses and pv have their own, larger
  // room. That one is bounded too (review 2026-11-28 #12): requests keep coming while sends fail,
  // and each answer would otherwise stay queued.
  if (!important && outbox_.size() >= cfg_.maxQueuedMessages) {
    droppedMsgs_.fetch_add(1);
    return false;
  }
  if (important && outbox_.size() >= cfg_.maxQueuedMessages + cfg_.maxQueuedImportant) {
    droppedImportant_.fetch_add(1);
    return false;
  }
  Out o;
  o.msg = std::move(msg);
  o.res = res;
  o.gen = gen < 0 ? (res ? reqGen_ : gen_.load()) : (uint32_t)gen;
  outbox_.push_back(std::move(o));
  return true;
}

void Core::respondOk(uint32_t id, const std::string& r) {
  std::string s;
  JWriter w(s);
  w.raw("{\"t\":\"res\",\"id\":").integer(id).raw(",\"ok\":true,\"r\":").raw(r.c_str()).raw("}");
  enqueue(std::move(s), true, true);
}

void Core::respondErr(uint32_t id, const char* code, const std::string& msg, int64_t gen) {
  std::string s;
  JWriter w(s);
  w.raw("{\"t\":\"res\",\"id\":").integer(id).raw(",\"ok\":false,\"e\":{").key("code").str(code);
  if (!msg.empty()) {
    std::string m = msg;
    utf8Truncate(m, 400);
    w.raw(",").key("msg").str(m);
  }
  w.raw("}}");
  enqueue(std::move(s), true, true, gen);
}

void Core::sendPv(bool all) {
  std::string s;
  JWriter w(s);
  w.raw("{\"t\":\"pv\",\"v\":{");
  bool any = false;
  std::vector<std::pair<Param*, double>> sent;
  for (auto& p : params_) {
    double v = p.read();
    if (!all && p.sentValid_ && v == p.sent_) continue;
    if (any) w.raw(",");
    w.key(p.id_.c_str());
    writeValue(w, p, v);
    sent.emplace_back(&p, v);
    any = true;
  }
  w.raw("}}");
  // Mark values as sent only once the message is queued: if the queue was full, the next update()
  // tries again instead of the Hub keeping a stale value (Codex review 2026-12-01).
  if ((any || all) && enqueue(std::move(s), true))
    for (auto& pv : sent) {
      pv.first->sent_ = pv.second;
      pv.first->sentValid_ = true;
    }
}

void Core::handleRequest(const JVal& req) {
  double idd = 0;
  req.num("id", &idd);
  uint32_t id = (uint32_t)idd;
  const std::string* m = req.str("m");
  const JVal* a = req.get("a");
  rpcs_.fetch_add(1);
  if (!m) return respondErr(id, "invalid_args", "missing method");
  const std::string* pid = a ? a->str("id") : nullptr;
  auto findParam = [&]() -> Param* {
    if (!pid) return nullptr;
    for (auto& p : params_)
      if (p.id_ == *pid) return &p;
    return nullptr;
  };

  if (*m == "param.get") {
    Param* p = findParam();
    if (!p) return respondErr(id, "unknown_id", pid ? *pid : "");
    std::string r;
    JWriter w(r);
    w.raw("{\"v\":");
    writeValue(w, *p, p->read());
    w.raw("}");
    return respondOk(id, r);
  }
  if (*m == "param.set") {
    Param* p = findParam();
    if (!p) return respondErr(id, "unknown_id", pid ? *pid : "");
    if (p->readonly_) return respondErr(id, "read_only", p->id_);
    const JVal* v = a->get("v");
    double nv;
    std::string code, msg;
    if (!v || !validate(*p, *v, &nv, &code, &msg)) return respondErr(id, v ? code.c_str() : "invalid_args", v ? msg : "missing v");
    double prev = p->read();
    // The device is authoritative: enforce max_step here as well.
    if (p->maxStep_ > 0 && (p->type_ == Type::F32 || p->type_ == Type::I32) && fabs(nv - prev) > p->maxStep_ + 1e-9)
      return respondErr(id, "out_of_range", "change exceeds max_step");
    p->write(nv);
    std::string r;
    JWriter w(r);
    w.raw("{\"v\":");
    writeValue(w, *p, p->read());
    w.raw(",\"prev\":");
    writeValue(w, *p, prev);
    w.raw("}");
    // Also report the new value in the next pv, so the Hub converges even if this response is lost.
    p->sentValid_ = false;
    respondOk(id, r);
    if (p->onChange_) p->onChange_();
    return;
  }
  if (*m == "param.persist" || *m == "param.revert") {
    Param* p = findParam();
    if (!p) return respondErr(id, "unknown_id", pid ? *pid : "");
    if (!p->persist_ || !plat_.hasStorage()) return respondErr(id, "unsupported", "param is not persistable on this device");
    const std::string key = storageKey(p->id_);
    if (*m == "param.persist") {
      if (!plat_.save(key.c_str(), p->read())) return respondErr(id, "internal", "storage write failed");
    } else {
      double v;
      double out = p->def_;
      std::string code, msg;
      if (p->readonly_) return respondErr(id, "read_only", p->id_);
      if (plat_.load(key.c_str(), &v)) {
        JVal j;
        if (p->type_ == Type::Bool) { j.type = JVal::Bool; j.b = v != 0; }
        else if (p->type_ == Type::Enum) { j.type = JVal::Str; if (v >= 0 && v < (double)p->options_.size()) j.s = p->options_[(size_t)v]; }
        else { j.type = JVal::Num; j.n = v; }
        if (!validate(*p, j, &out, &code, &msg)) out = p->def_;
      }
      // the same step limit as a set: a revert must not jump further than one allowed change
      if (p->maxStep_ > 0 && p->type_ != Type::Bool && p->type_ != Type::Enum && fabs(out - p->read()) > p->maxStep_)
        return respondErr(id, "out_of_range", "change exceeds max_step");
      p->write(out);
      p->sentValid_ = false;  // see param.set
      if (p->onChange_) p->onChange_();
    }
    std::string r;
    JWriter w(r);
    w.raw("{\"v\":");
    writeValue(w, *p, p->read());
    w.raw("}");
    return respondOk(id, r);
  }
  if (*m == "action.invoke") {
    Action* act = nullptr;
    for (auto& x : actions_)
      if (pid && x.id_ == *pid) act = &x;
    if (!act) return respondErr(id, "unknown_id", pid ? *pid : "");
    const JVal* args = a->get("args");
    for (auto& d : act->args_) {
      const JVal* v = args ? args->get(d.id.c_str()) : nullptr;
      if (!v) continue;  // default applies (Args::num(key, def))
      bool okType = d.type == Type::Bool ? v->type == JVal::Bool : v->type == JVal::Num;
      if (!okType) return respondErr(id, "invalid_args", d.id + ": wrong type");
      if (d.type != Type::Bool && !isfinite(v->n)) return respondErr(id, "invalid_args", d.id + ": expected a finite number");
      if (d.type == Type::I32 && (v->n != floor(v->n) || v->n < -2147483648.0 || v->n > 2147483647.0)) return respondErr(id, "invalid_args", d.id + ": expected integer");
      if (d.type == Type::F32 && fabs(v->n) > 3.4028234663852886e38) return respondErr(id, "out_of_range", d.id);
      if (d.ranged && d.type != Type::Bool && (v->n < d.lo || v->n > d.hi)) return respondErr(id, "out_of_range", d.id);
    }
    // Fill defaults so callbacks see every declared argument.
    JVal full;
    full.type = JVal::Obj;
    if (args && args->type == JVal::Obj) full.obj = args->obj;
    for (auto& d : act->args_) {
      if (full.get(d.id.c_str())) continue;
      JVal v;
      if (d.type == Type::Bool) { v.type = JVal::Bool; v.b = d.def != 0; } else { v.type = JVal::Num; v.n = d.def; }
      full.obj.emplace_back(d.id, v);
    }
    Reply rep;
    rep.obj_.type = JVal::Obj;
    act->fn_(Args(&full), rep);
    if (!rep.ok_) return respondErr(id, rep.code_.empty() ? "internal" : rep.code_.c_str(), rep.msg_);
    std::string r;
    JWriter(r).val(rep.obj_);
    return respondOk(id, r);
  }
  if (*m == "device.reboot") {
    if (!plat_.canReboot()) return respondErr(id, "unsupported", "");
    respondOk(id, "{\"rebooting\":true}");
    rebootAtUs_ = plat_.micros() + 300000;  // give the net thread time to send the reply
    return;
  }
  respondErr(id, *m == "telemetry.config" ? "unsupported" : "unknown_method", *m);
}

void Core::update() {
  if (!begun_) return;
  std::deque<In> reqs;
  bool pvAll;
  {
    std::lock_guard<std::mutex> g(inMu_);
    reqs.swap(inbox_);
    pvAll = wantPvAll_;
    wantPvAll_ = false;
  }
  for (auto& r : reqs) {
    // A request from a connection that has since closed: the Hub already failed it, and its
    // answer would reach the next connection, where the request id may mean something else
    // (review 2026-11-28 #2). Do not run it.
    if (r.gen != gen_.load()) continue;
    reqGen_ = r.gen;  // its response is tagged with this and dropped if the connection changes
    JVal req;
    if (jsonParse(r.raw.data(), r.raw.size(), &req)) handleRequest(req);
  }
  if (pvAll) sendPv(true);
  else if (ready_.load()) sendPv(false);  // report changes made locally by the app
  if (rebootAtUs_ && plat_.micros() >= rebootAtUs_) {
    rebootAtUs_ = 0;
    plat_.reboot();
  }
}

void Core::log(Level l, const char* msg) {
  static const char* names[] = {"debug", "info", "warn", "error"};
  std::string s;
  JWriter w(s);
  w.raw("{\"t\":\"log\",\"seq\":").integer(logSeq_++).raw(",\"ts\":").integer((int64_t)plat_.micros()).raw(",\"level\":\"").raw(names[(int)l]).raw("\",\"msg\":");
  std::string m = msg ? msg : "";
  utf8Truncate(m, 1000);
  w.str(m).raw("}");
  enqueue(std::move(s), false);
}

static std::string stateMsg(uint64_t ts, const char* id, const std::string& valueJson) {
  std::string s;
  JWriter w(s);
  w.raw("{\"t\":\"state\",\"ts\":").integer((int64_t)ts).raw(",\"v\":{").key(id).raw(valueJson.c_str()).raw("}}");
  return s;
}
void Core::setState(const char* id, double v) {
  std::string j;
  JWriter(j).num(v);
  enqueue(stateMsg(plat_.micros(), id, j), false);
}
void Core::setState(const char* id, bool v) { enqueue(stateMsg(plat_.micros(), id, v ? "true" : "false"), false); }
void Core::setState(const char* id, const char* v) {
  std::string j;
  JWriter(j).str(v ? v : "");
  enqueue(stateMsg(plat_.micros(), id, j), false);
}

Stats Core::stats() const {
  Stats s;
  s.connects = connects_.load();
  s.batches = batches_.load();
  s.sendFailures = sendFailures_.load();
  s.rpcs = rpcs_.load();
  s.droppedSamples = dropped_.load();
  s.droppedMessages = droppedMsgs_.load();
  s.droppedImportant = droppedImportant_.load();
  s.staleResponses = staleResponses_.load();
  s.ready = ready_.load();
  return s;
}

// ---------------------------------------------------------------------------------------------
// Net thread

bool Core::sendNow(const std::string& s) {
  Transport* t = tx_.load();
  if (!t) return false;
  bool ok = t->send(s.data(), s.size());
  if (!ok) sendFailures_.fetch_add(1);
  return ok;
}

void Core::onOpen(Transport& t) {
  std::lock_guard<std::mutex> g(netMu_);
  gen_.fetch_add(1);
  {
    std::lock_guard<std::mutex> go(outMu_);  // in case a tick() put a stale response back after onClose()
    for (auto it = outbox_.begin(); it != outbox_.end();) it = it->res ? outbox_.erase(it) : it + 1;
  }
  tx_ = &t;
  phase_ = Phase::Hello;
  ready_ = false;
  std::string s;
  JWriter w(s);
  w.raw("{\"t\":\"hello\",\"proto\":[1],").key("device_id").str(cfg_.deviceId).raw(",").key("boot_id").str(boot_);
  w.raw(",").key("fw").str(cfg_.fw ? cfg_.fw : "").raw(",").key("sdk").str(SDK_VERSION);
  if (cfg_.board) w.raw(",").key("board").str(cfg_.board);
  w.raw(",\"caps\":{").key("persist").boolean(plat_.hasStorage()).raw(",").key("reboot").boolean(plat_.canReboot()).raw("}}");
  sendNow(s);
}

void Core::onText(const char* data, size_t len) {
  std::lock_guard<std::mutex> g(netMu_);
  if (!tx_.load()) return;
  JVal m;
  if (!jsonParse(data, len, &m)) return;
  const std::string* t = m.str("t");
  if (!t) return;
  if (*t == "challenge" && phase_ == Phase::Hello) {
    const std::string* nonce = m.str("nonce");
    if (!nonce) return;
    std::string msg = *nonce + "|" + cfg_.deviceId + "|" + boot_;
    uint8_t mac[32];
    hmacSha256(reinterpret_cast<const uint8_t*>(key_.data()), key_.size(), reinterpret_cast<const uint8_t*>(msg.data()), msg.size(), mac);
    char hex[65];
    toHex(mac, 32, hex);
    std::string s = std::string("{\"t\":\"auth\",\"mac\":\"") + hex + "\"}";
    sendNow(s);
    phase_ = Phase::Auth;
  } else if (*t == "welcome" && phase_ == Phase::Auth) {
    const JVal* known = m.get("known_schema_hash");
    if (!known || known->type != JVal::Str || known->s != hash_) {
      std::string s = "{\"t\":\"schema\",\"hash\":\"" + hash_ + "\",\"schema\":" + schema_ + "}";
      if (!sendNow(s)) {
        // Without its schema the Hub cannot use this device (or reads metrics with an old one):
        // start over instead of going Ready (Codex review 2026-12-01).
        Transport* t = tx_.load();
        if (t) t->close();
        return;
      }
    }
    phase_ = Phase::Ready;
    connects_.fetch_add(1);
    {
      std::lock_guard<std::mutex> gi(inMu_);
      wantPvAll_ = true;  // the app thread reads the variables and sends pv
    }
    ready_ = true;
  } else if (*t == "req" && phase_ == Phase::Ready) {
    bool full;
    {
      std::lock_guard<std::mutex> gi(inMu_);
      full = inbox_.size() >= 32;
      if (!full) inbox_.push_back(In{gen_.load(), std::string(data, len)});
    }
    if (full) {
      double id = 0;
      m.num("id", &id);
      respondErr((uint32_t)id, "busy", "request queue full", gen_.load());  // sent by tick(), not from this callback
    }
  }
}

void Core::onClose() {
  std::lock_guard<std::mutex> g(netMu_);
  phase_ = Phase::Closed;
  ready_ = false;
  tx_ = nullptr;  // the Transport object itself outlives the connection, so a tick() mid-send is safe
  gen_.fetch_add(1);
  {
    std::lock_guard<std::mutex> gi(inMu_);
    inbox_.clear();  // the Hub fails pending RPCs on disconnect; do not run them later
  }
  // Responses to requests of the old connection are meaningless now. Other messages (logs,
  // events, states) are kept and sent after reconnecting; param values are re-sent in full anyway.
  std::lock_guard<std::mutex> go(outMu_);
  for (auto it = outbox_.begin(); it != outbox_.end();) it = it->res ? outbox_.erase(it) : it + 1;
}

void Core::flushTelemetry() {
  uint32_t budget = cfg_.maxBatchSamples;
  bool any = false;
  uint64_t t0 = UINT64_MAX;
  // First pass: find t0 among the samples we will send.
  for (auto& mt : metrics_) {
    uint32_t tail = mt.tail_.load(std::memory_order_relaxed);
    if (tail != mt.head_.load(std::memory_order_acquire)) {
      any = true;
      if (mt.ring_[tail].t < t0) t0 = mt.ring_[tail].t;
    }
  }
  uint32_t drop = dropped_.exchange(0);
  if (!any && drop == 0) return;
  if (!any) t0 = plat_.micros();
  std::string s;
  s.reserve(256 + budget * 16);
  JWriter w(s);
  w.raw("{\"t\":\"tm\",\"seq\":").integer(seq_).raw(",\"boot\":\"").raw(boot_.c_str()).raw("\",\"t0\":").integer((int64_t)t0).raw(",\"s\":[");
  bool firstSeries = true;
  uint32_t taken = 0;
  for (auto& mt : metrics_) {
    uint32_t tail = mt.tail_.load(std::memory_order_relaxed);
    uint32_t head = mt.head_.load(std::memory_order_acquire);
    if (tail == head || budget == 0) continue;
    uint32_t avail = (head + mt.cap_ - tail) % mt.cap_;
    uint32_t n = avail < budget ? avail : budget;
    if (!firstSeries) w.raw(",");
    firstSeries = false;
    w.raw("[").integer(mt.index_).raw(",[");
    uint32_t i = tail;
    for (uint32_t k = 0; k < n; k++, i = (i + 1) % mt.cap_) {
      if (k) w.raw(",");
      uint64_t t = mt.ring_[i].t;
      w.integer((int64_t)(t >= t0 ? t - t0 : 0));
    }
    w.raw("],[");
    i = tail;
    for (uint32_t k = 0; k < n; k++, i = (i + 1) % mt.cap_) {
      if (k) w.raw(",");
      w.f32(mt.ring_[i].v);
    }
    w.raw("]]");
    mt.tail_.store((tail + n) % mt.cap_, std::memory_order_release);
    budget -= n;
    taken += n;
  }
  w.raw("],\"drop\":").integer(drop).raw("}");
  if (sendNow(s)) {
    seq_++;
    batches_.fetch_add(1);
  } else {
    dropped_.fetch_add(taken + drop);  // report the loss in the next batch
  }
}

void Core::tick() {
  std::lock_guard<std::mutex> g(sendMu_);
  if (phase_.load() != Phase::Ready || !tx_.load()) return;
  const uint32_t gen = gen_.load();
  for (;;) {
    Out o;
    {
      std::lock_guard<std::mutex> go(outMu_);
      if (outbox_.empty()) break;
      o = std::move(outbox_.front());
      outbox_.pop_front();
    }
    if (o.res && o.gen != gen) {  // answers a request of an earlier connection
      staleResponses_.fetch_add(1);
      continue;
    }
    if (!sendNow(o.msg)) {
      // Keep it (H3): a lost RPC response leaves the Hub believing a change failed. Retry next tick;
      // onClose() drops stale responses if the connection is gone.
      if (o.res && gen_.load() != gen) return;  // connection changed: the response is stale
      std::lock_guard<std::mutex> go(outMu_);
      outbox_.push_front(std::move(o));
      return;
    }
  }
  uint64_t now = plat_.micros();
  if (now - lastFlushUs_ >= (uint64_t)cfg_.batchMs * 1000) {
    lastFlushUs_ = now;
    flushTelemetry();
  }
}

}  // namespace knobwire
