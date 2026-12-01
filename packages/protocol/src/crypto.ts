/** Node-only helpers (kept out of the main entry so the protocol types stay browser-safe). */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { DeviceSchema } from "./index.js";

export function authMac(secretHex: string, nonce: string, deviceId: string, bootId: string): string {
  return createHmac("sha256", Buffer.from(secretHex, "hex"))
    .update(`${nonce}|${deviceId}|${bootId}`)
    .digest("hex");
}

export function verifyMac(expectedHex: string, gotHex: string): boolean {
  const a = Buffer.from(expectedHex, "hex");
  const b = Buffer.from(gotHex, "hex");
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

export const randomHex = (bytes: number): string => randomBytes(bytes).toString("hex");

/** Stable JSON (sorted keys) so the same schema always hashes the same. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/** First 16 bytes (32 hex chars) of sha256 over the canonical schema JSON. */
export const schemaHash = (schema: DeviceSchema): string =>
  createHash("sha256").update(canonicalJson(schema)).digest("hex").slice(0, 32);

export const sha256Hex = (s: string): string => createHash("sha256").update(s).digest("hex");
