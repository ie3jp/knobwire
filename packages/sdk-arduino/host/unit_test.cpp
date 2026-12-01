// Unit tests for the SDK core (no network). Built and run by tests/sdk-host.test.ts.
#include <math.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>

#include <initializer_list>
#include <string>
#include <vector>

#include "../src/knobwire/core.h"
#include "../src/knobwire/sha256.h"

using namespace knobwire;

static int failures = 0;
#define CHECK(c)                                                    \
  do {                                                              \
    if (!(c)) { printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #c); failures++; } \
  } while (0)

struct FakePlat : Platform {
  uint64_t t = 1000;
  std::vector<std::pair<std::string, double>> kv;
  bool storage = true;
  uint64_t micros() override { return t; }
  uint32_t random32() override { return 0xdeadbeef; }
  bool hasStorage() override { return storage; }
  bool load(const char* k, double* v) override {
    for (auto& e : kv) if (e.first == k) { *v = e.second; return true; }
    return false;
  }
  bool save(const char* k, double v) override {
    for (auto& e : kv) if (e.first == k) { e.second = v; return true; }
    kv.emplace_back(k, v);
    return true;
  }
};

struct FakeTx : Transport {
  std::vector<std::string> sent;
  bool fail = false;
  bool send(const char* d, size_t n) override { if (fail) return false; sent.emplace_back(d, n); return true; }
  void close() override {}
};

static const char* SECRET = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

static JVal parse(const std::string& s) { JVal v; CHECK(jsonParse(s.data(), s.size(), &v)); return v; }

// Drives the handshake and returns the transport in Ready state.
static void handshake(Core& c, FakeTx& tx) {
  c.onOpen(tx);
  std::string ch = "{\"t\":\"challenge\",\"proto\":1,\"nonce\":\"0123456789abcdef0123456789abcdef\"}";
  c.onText(ch.data(), ch.size());
  std::string w = "{\"t\":\"welcome\",\"session_id\":\"s\",\"hub_time_ms\":1,\"known_schema_hash\":null,\"limits\":{\"max_msg_bytes\":262144,\"heartbeat_ms\":15000}}";
  c.onText(w.data(), w.size());
}

static JVal rpc(Core& c, FakeTx& tx, const std::string& m, const std::string& a) {
  static int id = 1;
  std::string req = "{\"t\":\"req\",\"id\":" + std::to_string(id++) + ",\"m\":\"" + m + "\",\"a\":" + a + ",\"to\":1000}";
  c.onText(req.data(), req.size());
  c.update();
  size_t before = tx.sent.size();
  c.tick();
  for (size_t i = before; i < tx.sent.size(); i++) {
    JVal v = parse(tx.sent[i]);
    if (v.str("t") && *v.str("t") == "res") return v;
  }
  return JVal();
}

static std::string errCode(const JVal& res) {
  const JVal* e = res.get("e");
  return e && e->str("code") ? *e->str("code") : "";
}

int main() {
  // --- SHA-256 / HMAC known answers -------------------------------------------------
  {
    uint8_t d[32];
    char hex[65];
    Sha256 s;
    s.update((const uint8_t*)"abc", 3);
    s.final(d);
    toHex(d, 32, hex);
    CHECK(!strcmp(hex, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"));
    std::string longMsg(1000, 'a');
    Sha256 s2;
    s2.update((const uint8_t*)longMsg.data(), longMsg.size());
    s2.final(d);
    toHex(d, 32, hex);
    CHECK(!strcmp(hex, "41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3"));
    // RFC 4231 test case 2
    hmacSha256((const uint8_t*)"Jefe", 4, (const uint8_t*)"what do ya want for nothing?", 28, d);
    toHex(d, 32, hex);
    CHECK(!strcmp(hex, "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"));
  }
  // --- JSON ------------------------------------------------------------------------------
  {
    JVal v;
    std::string s = "{\"a\":[1,2.5,-3e2],\"b\":\"x\\\"\\u00e9\\ud83d\\ude00\",\"c\":null,\"d\":true}";
    CHECK(jsonParse(s.data(), s.size(), &v));
    CHECK(v.get("a")->arr.size() == 3 && v.get("a")->arr[2].n == -300);
    CHECK(*v.str("b") == "x\"\xc3\xa9\xf0\x9f\x98\x80");
    CHECK(v.get("c")->type == JVal::Null && v.get("d")->b);
    const char* bad[] = {"", "{", "{\"a\":}", "[1,]", "{\"a\":1}x", "\"\x01\"", "nul", "{\"a\" 1}"};
    for (const char* b : bad) CHECK(!jsonParse(b, strlen(b), &v));
    std::string deep(40, '[');
    deep += std::string(40, ']');
    CHECK(!jsonParse(deep.data(), deep.size(), &v));  // depth limit
    std::string out;
    JWriter(out).str("a\"b\\c\n\x01");
    CHECK(out == "\"a\\\"b\\\\c\\n\\u0001\"");
    out.clear();
    JWriter(out).f32(0.1f).raw(",").num(NAN);
    CHECK(out == "0.1,null");
  }
  // --- begin() rejects bad configuration ------------------------------------------------
  {
    FakePlat p;
    Core c(p);
    Config cfg;
    cfg.deviceId = "Bad Id";
    cfg.secret = SECRET;
    CHECK(!c.begin(cfg));
    cfg.deviceId = "ok-1";
    cfg.secret = "abc";
    CHECK(!c.begin(cfg));
    cfg.secret = "zz112233445566778899aabbccddeeff";
    CHECK(!c.begin(cfg));
    int32_t e = 5;
    Core c2(p);
    c2.param("mode", &e, {"a", "b"});
    cfg.secret = SECRET;
    CHECK(!c2.begin(cfg));  // enum index out of range
  }
  // --- protocol behaviour ---------------------------------------------------------------
  {
    FakePlat p;
    p.save("x", 1);  // unrelated key
    float gain = 1, limit = 20;
    int32_t mode = 1, ro = 7;
    bool en = true;
    Core c(p);
    c.param("gain", &gain).range(0, 10).persist();
    c.param("limit", &limit).range(0, 100).maxStep(10).confirm();
    c.param("mode", &mode, {"sine", "square"});
    c.param("en", &en);
    c.param("ro", &ro).readonly();
    Metric& m = c.metric("sig");
    c.action("add", [](const Args& a, Reply& r) { r.set("sum", a.num("a") + a.num("b")); }).arg("a", Type::F32, 0, -10, 10).arg("b", Type::F32, 5);
    c.action("fail", [](const Args&, Reply& r) { r.fail("busy", "nope"); });
    Config cfg;
    cfg.deviceId = "dev-1";
    cfg.secret = SECRET;
    cfg.bufferSamples = 8;
    CHECK(c.begin(cfg));
    CHECK(c.bootId() == "deadbeef");

    FakeTx tx;
    handshake(c, tx);
    CHECK(tx.sent.size() == 3);  // hello, auth, schema
    JVal hello = parse(tx.sent[0]);
    CHECK(*hello.str("device_id") == "dev-1" && hello.get("caps")->get("persist")->b);
    JVal auth = parse(tx.sent[1]);
    // HMAC(secret bytes, nonce|id|boot), cross-checked with Node's crypto in the TS test.
    CHECK(auth.str("mac") && auth.str("mac")->size() == 64);
    printf("MAC %s\n", auth.str("mac")->c_str());
    JVal schema = parse(tx.sent[2]);
    CHECK(*schema.str("hash") == c.schemaHash());
    const JVal* params = schema.get("schema")->get("params");
    CHECK(params->arr.size() == 5);
    CHECK(*params->arr[2].str("default") == "square");
    CHECK(params->arr[1].get("safety")->get("max_step")->n == 10);
    CHECK(c.ready());

    // pv after welcome is produced by the app thread
    tx.sent.clear();
    c.update();
    c.tick();
    CHECK(!tx.sent.empty() && parse(tx.sent[0]).get("v")->get("mode")->s == "square");

    // param.set validation (device is authoritative)
    CHECK(errCode(rpc(c, tx, "param.set", "{\"id\":\"gain\",\"v\":11}")) == "out_of_range");
    CHECK(errCode(rpc(c, tx, "param.set", "{\"id\":\"gain\",\"v\":\"2\"}")) == "invalid_type");
    CHECK(errCode(rpc(c, tx, "param.set", "{\"id\":\"ro\",\"v\":1}")) == "read_only");
    CHECK(errCode(rpc(c, tx, "param.set", "{\"id\":\"nope\",\"v\":1}")) == "unknown_id");
    CHECK(errCode(rpc(c, tx, "param.set", "{\"id\":\"limit\",\"v\":45}")) == "out_of_range");  // max_step
    CHECK(errCode(rpc(c, tx, "param.set", "{\"id\":\"mode\",\"v\":\"triangle\"}")) == "out_of_range");
    CHECK(errCode(rpc(c, tx, "param.set", "{\"id\":\"en\",\"v\":1}")) == "invalid_type");
    CHECK(gain == 1 && limit == 20 && mode == 1 && en);
    JVal ok = rpc(c, tx, "param.set", "{\"id\":\"gain\",\"v\":2.5}");
    CHECK(ok.get("ok")->b && ok.get("r")->get("prev")->n == 1 && gain == 2.5f);
    CHECK(rpc(c, tx, "param.set", "{\"id\":\"mode\",\"v\":\"sine\"}").get("ok")->b && mode == 0);
    CHECK(rpc(c, tx, "param.set", "{\"id\":\"limit\",\"v\":30}").get("ok")->b && limit == 30);

    // persist / revert
    CHECK(rpc(c, tx, "param.persist", "{\"id\":\"gain\"}").get("ok")->b);
    gain = 7;
    CHECK(rpc(c, tx, "param.revert", "{\"id\":\"gain\"}").get("r")->get("v")->n == 2.5 && gain == 2.5f);
    CHECK(errCode(rpc(c, tx, "param.persist", "{\"id\":\"limit\"}")) == "unsupported");

    // local change is reported as pv
    tx.sent.clear();
    gain = 3;
    c.update();
    c.tick();
    bool sawPv = false;
    for (auto& s : tx.sent) {
      JVal v = parse(s);
      if (*v.str("t") == "pv") { sawPv = true; CHECK(v.get("v")->get("gain")->n == 3 && !v.get("v")->get("mode")); }
    }
    CHECK(sawPv);

    // actions
    JVal sum = rpc(c, tx, "action.invoke", "{\"id\":\"add\",\"args\":{\"a\":2}}");
    CHECK(sum.get("ok")->b && sum.get("r")->get("sum")->n == 7);  // b defaults to 5
    CHECK(errCode(rpc(c, tx, "action.invoke", "{\"id\":\"add\",\"args\":{\"a\":20}}")) == "out_of_range");
    CHECK(errCode(rpc(c, tx, "action.invoke", "{\"id\":\"add\",\"args\":{\"a\":true}}")) == "invalid_args");
    CHECK(errCode(rpc(c, tx, "action.invoke", "{\"id\":\"fail\"}")) == "busy");
    CHECK(errCode(rpc(c, tx, "device.reboot", "{}")) == "unsupported");
    CHECK(errCode(rpc(c, tx, "telemetry.config", "{}")) == "unsupported");
    CHECK(errCode(rpc(c, tx, "bogus", "{}")) == "unknown_method");

    // Codex review 2026-12-01: non-finite numbers are not JSON we accept; long logs are cut on a
    // UTF-8 character boundary (a split character makes the Hub drop the connection)
    {
      JVal nv;
      CHECK(!jsonParse("1e999", 5, &nv));
    }
    {
      std::string jp;
      for (int i = 0; i < 334; i++) jp += "\xe3\x81\x82";  // 1002 bytes of "あ"
      tx.sent.clear();
      c.log(Level::Info, jp.c_str());
      c.tick();
      bool sawLog = false;
      for (auto& s : tx.sent) {
        JVal v = parse(s);
        if (*v.str("t") != "log") continue;
        sawLog = true;
        const std::string& msg = *v.str("msg");
        CHECK(msg.size() == 999 && msg.size() % 3 == 0);  // 333 whole characters
      }
      CHECK(sawLog);
    }

    // telemetry: ring of 8 holds 7; overflow and NaN are counted as drops
    tx.sent.clear();
    for (int i = 0; i < 10; i++) m.pushAt(5000 + i * 1000, (float)i);
    m.push(NAN);
    p.t += 100000;
    c.tick();
    JVal tm;
    for (auto& s : tx.sent) { JVal v = parse(s); if (*v.str("t") == "tm") tm = v; }
    CHECK(tm.type == JVal::Obj);
    CHECK(tm.get("t0")->n == 5000 && tm.get("drop")->n == 4);
    const JVal& ser = tm.get("s")->arr[0];
    CHECK(ser.arr[1].arr.size() == 7 && ser.arr[1].arr[6].n == 6000 && ser.arr[2].arr[6].n == 6);
    CHECK(tm.get("seq")->n == 0);

    // failed send: samples are counted as dropped in the next batch, seq does not advance
    for (int i = 0; i < 3; i++) m.pushAt(20000 + i, 1);
    tx.fail = true;
    p.t += 100000;
    c.tick();
    tx.fail = false;
    tx.sent.clear();
    m.pushAt(30000, 2);
    p.t += 100000;
    c.tick();
    JVal tm2 = parse(tx.sent.back());
    CHECK(tm2.get("seq")->n == 1 && tm2.get("drop")->n == 3);

    // H3: a response that fails to send is kept and retried, and the new value is also sent as pv
    {
      auto feed = [&](const std::string& r) { c.onText(r.data(), r.size()); };
      tx.fail = true;
      feed("{\"t\":\"req\",\"id\":500,\"m\":\"param.set\",\"a\":{\"id\":\"gain\",\"v\":4},\"to\":1000}");
      c.update();
      c.tick();
      CHECK(gain == 4);
      tx.fail = false;
      tx.sent.clear();
      c.update();
      c.tick();
      bool sawRes = false, sawPv4 = false;
      for (auto& s : tx.sent) {
        JVal v = parse(s);
        if (*v.str("t") == "res" && v.get("id")->n == 500 && v.get("ok")->b) sawRes = true;
        if (*v.str("t") == "pv" && v.get("v")->get("gain") && v.get("v")->get("gain")->n == 4) sawPv4 = true;
      }
      CHECK(sawRes && sawPv4);
      // a response still queued when the connection drops is not sent on the next connection
      tx.fail = true;
      feed("{\"t\":\"req\",\"id\":501,\"m\":\"param.get\",\"a\":{\"id\":\"gain\"},\"to\":1000}");
      c.update();
      c.tick();
      c.onClose();
      tx.fail = false;
      tx.sent.clear();
      handshake(c, tx);
      c.update();
      c.tick();
      for (auto& s : tx.sent) CHECK(*parse(s).str("t") != "res");
      CHECK(c.ready());
      // a full request queue answers "busy" through the outbox (not from the receive callback)
      tx.sent.clear();
      for (int i = 0; i < 33; i++)
        feed("{\"t\":\"req\",\"id\":" + std::to_string(600 + i) + ",\"m\":\"param.get\",\"a\":{\"id\":\"gain\"},\"to\":1000}");
      CHECK(tx.sent.empty());
      c.tick();
      CHECK(tx.sent.size() == 1 && errCode(parse(tx.sent[0])) == "busy");
      c.update();
      c.tick();
    }

    // after disconnect queued requests are discarded and nothing is sent
    c.onClose();
    CHECK(!c.ready());
    std::string req = "{\"t\":\"req\",\"id\":99,\"m\":\"param.get\",\"a\":{\"id\":\"gain\"},\"to\":1000}";
    c.onText(req.data(), req.size());
    c.update();
  }
  // --- persisted values are restored; corrupt ones fall back to defaults ----------------
  {
    FakePlat p;
    float a = 1, b = 1;
    Core c0(p);
    c0.param("a", &a).range(0, 10).persist();
    c0.param("b", &b).range(0, 10).persist();
    Config cfg;
    cfg.deviceId = "d";
    cfg.secret = SECRET;
    CHECK(c0.begin(cfg));
    FakeTx tx;
    handshake(c0, tx);
    a = 4; b = 5;
    rpc(c0, tx, "param.persist", "{\"id\":\"a\"}");
    rpc(c0, tx, "param.persist", "{\"id\":\"b\"}");
    for (auto& e : p.kv) if (e.second == 5) e.second = 99;  // corrupt b
    float a2 = 1, b2 = 1;
    Core c1(p);
    c1.param("a", &a2).range(0, 10).persist();
    c1.param("b", &b2).range(0, 10).persist();
    CHECK(c1.begin(cfg));
    CHECK(a2 == 4 && b2 == 1);
  }
  // --- review 2026-11-28: stale requests/responses, bounded answer queue, f32 text -----------
  {
    // f32 text reads back as the same float, and stays short for ordinary values
    for (float f : {16777216.0f, 0.1f, 3.14159274f, -1.5e-7f, 123456.789f}) {
      std::string o;
      JWriter(o).f32(f);
      CHECK(strtof(o.c_str(), nullptr) == f);
    }
    std::string o;
    JWriter(o).f32(0.1f);
    CHECK(o == "0.1");

    FakePlat p;
    float gain = 1;
    Core c(p);
    c.param("gain", &gain).range(0, 10);
    Config cfg;
    cfg.deviceId = "dev-2";
    cfg.secret = SECRET;
    cfg.maxQueuedMessages = 4;
    cfg.maxQueuedImportant = 4;
    CHECK(c.begin(cfg));
    FakeTx tx;
    handshake(c, tx);
    c.update();
    c.tick();
    auto feed = [&](const std::string& s) { c.onText(s.data(), s.size()); };
    // #2: a request taken in before a reconnect is not run on the new connection, and nothing
    // from it is sent there
    feed("{\"t\":\"req\",\"id\":1,\"m\":\"param.set\",\"a\":{\"id\":\"gain\",\"v\":3},\"to\":1000}");
    c.onClose();
    handshake(c, tx);  // the new connection: request ids restart at 1 on the Hub
    tx.sent.clear();
    c.update();
    c.tick();
    CHECK(gain == 1);  // not applied
    for (auto& s : tx.sent) CHECK(*parse(s).str("t") != "res");
    // #2: an answer made for an older connection (handled, then the link dropped) is dropped in tick()
    tx.fail = true;
    feed("{\"t\":\"req\",\"id\":2,\"m\":\"param.get\",\"a\":{\"id\":\"gain\"},\"to\":1000}");
    c.update();  // answer queued for this connection
    tx.fail = false;
    c.onClose();
    handshake(c, tx);
    tx.sent.clear();
    c.tick();
    for (auto& s : tx.sent) CHECK(*parse(s).str("t") != "res");
    // #12: while sends fail, queued answers stop at the cap and are counted
    tx.fail = true;
    for (int i = 0; i < 20; i++) {
      feed("{\"t\":\"req\",\"id\":" + std::to_string(10 + i) + ",\"m\":\"param.get\",\"a\":{\"id\":\"gain\"},\"to\":1000}");
      c.update();
      c.tick();
    }
    CHECK(c.stats().droppedImportant > 0);
  }
  printf(failures ? "%d FAILED\n" : "ALL OK\n", failures);
  return failures ? 1 : 0;
}
