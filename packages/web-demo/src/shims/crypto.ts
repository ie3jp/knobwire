// node:crypto, the parts the Hub and the protocol package use (sync, as in Node).
import { Buffer } from "buffer";
import { sha256 } from "@noble/hashes/sha2.js";
import { hmac } from "@noble/hashes/hmac.js";

type Bytes = Uint8Array;
const toBytes = (d: string | Bytes): Bytes => (typeof d === "string" ? new TextEncoder().encode(d) : d);
const out = (b: Bytes, enc?: string) => (enc ? Buffer.from(b).toString(enc as BufferEncoding) : Buffer.from(b));

function check(alg: string) {
  if (alg !== "sha256") throw new Error(`demo crypto: ${alg} not supported`);
}

export function createHash(alg: string) {
  check(alg);
  const h = sha256.create();
  const o = { update: (d: string | Bytes) => (h.update(toBytes(d)), o), digest: (enc?: string) => out(h.digest(), enc) };
  return o;
}

export function createHmac(alg: string, key: string | Bytes) {
  check(alg);
  const h = hmac.create(sha256, toBytes(key));
  const o = { update: (d: string | Bytes) => (h.update(toBytes(d)), o), digest: (enc?: string) => out(h.digest(), enc) };
  return o;
}

export function randomBytes(n: number): Buffer {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return Buffer.from(b);
}

export function timingSafeEqual(a: Bytes, b: Bytes): boolean {
  if (a.length !== b.length) throw new RangeError("Input buffers must have the same byte length");
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
  return d === 0;
}

export default { createHash, createHmac, randomBytes, timingSafeEqual };
