#include "json.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

namespace knobwire {

const JVal* JVal::get(const char* key) const {
  if (type != Obj) return nullptr;
  for (auto& kv : obj)
    if (kv.first == key) return &kv.second;
  return nullptr;
}
const std::string* JVal::str(const char* key) const {
  const JVal* v = get(key);
  return v && v->type == Str ? &v->s : nullptr;
}
bool JVal::num(const char* key, double* out) const {
  const JVal* v = get(key);
  if (!v || v->type != Num) return false;
  *out = v->n;
  return true;
}

namespace {
struct P {
  // Explicit constructor: arduino-esp32 2.x compiles with -std=gnu++11, where a struct with a
  // default member initializer is not an aggregate.
  P(const char* b, const char* end) : p(b), e(end), depth(0) {}
  const char* p;
  const char* e;
  int depth;
  void ws() { while (p < e && (*p == ' ' || *p == '\n' || *p == '\r' || *p == '\t')) p++; }
  bool lit(const char* s) {
    size_t n = strlen(s);
    if ((size_t)(e - p) < n || memcmp(p, s, n) != 0) return false;
    p += n;
    return true;
  }
  static void utf8(std::string& o, uint32_t c) {
    if (c < 0x80) o += (char)c;
    else if (c < 0x800) { o += (char)(0xC0 | c >> 6); o += (char)(0x80 | (c & 63)); }
    else if (c < 0x10000) { o += (char)(0xE0 | c >> 12); o += (char)(0x80 | (c >> 6 & 63)); o += (char)(0x80 | (c & 63)); }
    else { o += (char)(0xF0 | c >> 18); o += (char)(0x80 | (c >> 12 & 63)); o += (char)(0x80 | (c >> 6 & 63)); o += (char)(0x80 | (c & 63)); }
  }
  bool hex4(uint32_t* c) {
    if (e - p < 4) return false;
    *c = 0;
    for (int i = 0; i < 4; i++) {
      char h = *p++;
      *c <<= 4;
      if (h >= '0' && h <= '9') *c |= h - '0';
      else if (h >= 'a' && h <= 'f') *c |= h - 'a' + 10;
      else if (h >= 'A' && h <= 'F') *c |= h - 'A' + 10;
      else return false;
    }
    return true;
  }
  bool string(std::string& o) {
    if (p >= e || *p != '"') return false;
    p++;
    while (p < e && *p != '"') {
      char c = *p++;
      if ((unsigned char)c < 0x20) return false;
      if (c != '\\') { o += c; continue; }
      if (p >= e) return false;
      char x = *p++;
      switch (x) {
        case '"': o += '"'; break;
        case '\\': o += '\\'; break;
        case '/': o += '/'; break;
        case 'b': o += '\b'; break;
        case 'f': o += '\f'; break;
        case 'n': o += '\n'; break;
        case 'r': o += '\r'; break;
        case 't': o += '\t'; break;
        case 'u': {
          uint32_t c1;
          if (!hex4(&c1)) return false;
          if (c1 >= 0xD800 && c1 < 0xDC00 && e - p >= 6 && p[0] == '\\' && p[1] == 'u') {
            p += 2;
            uint32_t c2;
            if (!hex4(&c2)) return false;
            c1 = 0x10000 + ((c1 - 0xD800) << 10) + (c2 - 0xDC00);
          }
          utf8(o, c1);
          break;
        }
        default: return false;
      }
    }
    if (p >= e) return false;
    p++;
    return true;
  }
  bool value(JVal& v) {
    ws();
    if (p >= e) return false;
    char c = *p;
    if (c == '{' || c == '[') {
      if (++depth > 16) return false;
      p++;
      ws();
      char close = c == '{' ? '}' : ']';
      v.type = c == '{' ? JVal::Obj : JVal::Arr;
      if (p < e && *p == close) { p++; depth--; return true; }
      for (;;) {
        if (c == '{') {
          ws();
          std::string k;
          if (!string(k)) return false;
          ws();
          if (p >= e || *p++ != ':') return false;
          v.obj.emplace_back(std::move(k), JVal());
          if (!value(v.obj.back().second)) return false;
        } else {
          v.arr.emplace_back();
          if (!value(v.arr.back())) return false;
        }
        ws();
        if (p >= e) return false;
        if (*p == ',') { p++; continue; }
        if (*p == close) { p++; depth--; return true; }
        return false;
      }
    }
    if (c == '"') { v.type = JVal::Str; return string(v.s); }
    if (lit("true")) { v.type = JVal::Bool; v.b = true; return true; }
    if (lit("false")) { v.type = JVal::Bool; v.b = false; return true; }
    if (lit("null")) { v.type = JVal::Null; return true; }
    // number
    char buf[64];
    size_t n = 0;
    while (p < e && n < sizeof buf - 1 && (strchr("+-.eE", *p) || (*p >= '0' && *p <= '9'))) buf[n++] = *p++;
    if (n == 0) return false;
    buf[n] = 0;
    char* end;
    v.n = strtod(buf, &end);
    if (*end != 0 || !isfinite(v.n)) return false;  // 1e999 → inf: not a JSON number we accept
    v.type = JVal::Num;
    return true;
  }
};
}  // namespace

bool jsonParse(const char* text, size_t len, JVal* out) {
  P p(text, text + len);
  *out = JVal();
  if (!p.value(*out)) return false;
  p.ws();
  return p.p == p.e;
}

JWriter& JWriter::str(const char* s) {
  o_ += '"';
  for (; *s; s++) {
    unsigned char c = (unsigned char)*s;
    if (c == '"') o_ += "\\\"";
    else if (c == '\\') o_ += "\\\\";
    else if (c == '\n') o_ += "\\n";
    else if (c == '\r') o_ += "\\r";
    else if (c == '\t') o_ += "\\t";
    else if (c < 0x20) { char b[8]; snprintf(b, sizeof b, "\\u%04x", c); o_ += b; }
    else o_ += (char)c;
  }
  o_ += '"';
  return *this;
}

JWriter& JWriter::num(double v) {
  if (!isfinite(v)) { o_ += "null"; return *this; }  // JSON has no NaN/Inf
  char b[32];
  snprintf(b, sizeof b, "%.9g", v);
  o_ += b;
  return *this;
}

JWriter& JWriter::f32(float v) {
  if (!isfinite(v)) { o_ += "null"; return *this; }
  // Shortest text that reads back as the same float (%.7g did not always: 16777216 became
  // 1.677722e+07 = 16777220, review 2026-11-28 #21). 9 digits always round-trip a float; most
  // values need 6-7, so this keeps the telemetry text short.
  char b[24];
  for (int p = 6; p <= 9; p++) {
    snprintf(b, sizeof b, "%.*g", p, (double)v);
    if (p == 9 || strtof(b, nullptr) == v) break;
  }
  o_ += b;
  return *this;
}

JWriter& JWriter::integer(int64_t v) {
  char b[24];
  snprintf(b, sizeof b, "%lld", (long long)v);
  o_ += b;
  return *this;
}

JWriter& JWriter::val(const JVal& v) {
  switch (v.type) {
    case JVal::Null: o_ += "null"; break;
    case JVal::Bool: boolean(v.b); break;
    case JVal::Num: num(v.n); break;
    case JVal::Str: str(v.s); break;
    case JVal::Arr:
      o_ += '[';
      for (size_t i = 0; i < v.arr.size(); i++) { if (i) o_ += ','; val(v.arr[i]); }
      o_ += ']';
      break;
    case JVal::Obj:
      o_ += '{';
      for (size_t i = 0; i < v.obj.size(); i++) { if (i) o_ += ','; key(v.obj[i].first.c_str()); val(v.obj[i].second); }
      o_ += '}';
      break;
  }
  return *this;
}

}  // namespace knobwire
