// Minimal JSON for the Knobwire protocol: a writer that appends to std::string and a small
// recursive-descent parser for the Hub's messages (bounded depth, no exceptions).
#pragma once
#include <stdint.h>

#include <string>
#include <utility>
#include <vector>

namespace knobwire {

struct JVal {
  enum Type : uint8_t { Null, Bool, Num, Str, Arr, Obj } type = Null;
  bool b = false;
  double n = 0;
  std::string s;
  std::vector<JVal> arr;
  std::vector<std::pair<std::string, JVal>> obj;

  const JVal* get(const char* key) const;  // object member or nullptr
  const std::string* str(const char* key) const;
  bool num(const char* key, double* out) const;
};

/** Parses `text`; returns false on malformed input or depth > 16. */
bool jsonParse(const char* text, size_t len, JVal* out);

/** Appends JSON tokens to a string. Callers handle commas via `sep()`. */
class JWriter {
 public:
  explicit JWriter(std::string& out) : o_(out) {}
  JWriter& raw(const char* s) { o_ += s; return *this; }
  JWriter& str(const char* s);
  JWriter& str(const std::string& s) { return str(s.c_str()); }
  JWriter& num(double v);
  JWriter& integer(int64_t v);
  /** Shortest form that round-trips a float (%.7g), so 0.1f is sent as 0.1. */
  JWriter& f32(float v);
  JWriter& boolean(bool v) { o_ += v ? "true" : "false"; return *this; }
  JWriter& key(const char* k) { str(k); o_ += ':'; return *this; }
  JWriter& val(const JVal& v);
  std::string& out() { return o_; }

 private:
  std::string& o_;
};

}  // namespace knobwire
