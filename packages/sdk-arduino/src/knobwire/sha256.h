// SHA-256 and HMAC-SHA256 (FIPS 180-4, RFC 2104). Portable, no dependencies.
#pragma once
#include <stddef.h>
#include <stdint.h>

namespace knobwire {

struct Sha256 {
  uint32_t h[8];
  uint8_t buf[64];
  uint64_t len = 0;
  size_t n = 0;
  Sha256();
  void update(const uint8_t* data, size_t size);
  void final(uint8_t out[32]);
};

void hmacSha256(const uint8_t* key, size_t keyLen, const uint8_t* msg, size_t msgLen, uint8_t out[32]);
/** Lowercase hex of `n` bytes into `out` (2n chars + NUL). */
void toHex(const uint8_t* in, size_t n, char* out);

}  // namespace knobwire
