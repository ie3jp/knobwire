import { describe, expect, it } from "vitest";
import { adoptLegacyEnv, parseDeviceMessage, parseHubMessage, validateValue } from "./index.js";
import { authMac, canonicalJson, schemaHash, verifyMac } from "./crypto.js";

describe("protocol parsing", () => {
  it("accepts a valid hello", () => {
    const r = parseDeviceMessage(JSON.stringify({ t: "hello", proto: [1], device_id: "datum-01", boot_id: "a1b2c3d4", fw: "0.1", sdk: "x" }));
    expect(r.ok).toBe(true);
  });
  it("rejects invalid JSON, unknown types and bad ids", () => {
    expect(parseDeviceMessage("{nope").ok).toBe(false);
    expect(parseDeviceMessage({ t: "bogus" }).ok).toBe(false);
    expect(parseDeviceMessage({ t: "hello", proto: [1], device_id: "Bad ID", boot_id: "a1b2c3d4", fw: "", sdk: "" }).ok).toBe(false);
  });
  it("defaults telemetry drop to 0 and ignores unknown fields", () => {
    const r = parseDeviceMessage({ t: "tm", seq: 0, boot: "abcdef01", t0: 0, s: [[0, [0], [1.5]]], extra: 1 });
    expect(r.ok && r.msg.t === "tm" && r.msg.drop).toBe(0);
  });
  it("rejects a telemetry boot id that is not hex (it is written to CSV files)", () => {
    expect(parseDeviceMessage({ t: "tm", seq: 0, boot: "=1+1", t0: 0, s: [] }).ok).toBe(false);
  });
  it("rejects negative seq and malformed series", () => {
    expect(parseDeviceMessage({ t: "tm", seq: -1, boot: "ab", t0: 0, s: [] }).ok).toBe(false);
    expect(parseDeviceMessage({ t: "tm", seq: 0, boot: "ab", t0: 0, s: [[0, [0]]] }).ok).toBe(false);
  });
  it("parses hub requests with default args", () => {
    const r = parseHubMessage({ t: "req", id: 1, m: "param.get", to: 1000 });
    expect(r.ok && r.msg.t === "req" && r.msg.a).toEqual({});
    expect(parseHubMessage({ t: "req", id: 1, m: "rm -rf", to: 1000 }).ok).toBe(false);
  });
});

describe("validateValue", () => {
  it("rejects values that do not fit the wire type even without min/max", () => {
    expect(validateValue({ type: "i32" }, 2147483647)).toBeNull();
    expect(validateValue({ type: "i32" }, -2147483648)).toBeNull();
    expect(validateValue({ type: "i32" }, 2147483648)?.code).toBe("out_of_range");
    expect(validateValue({ type: "f32" }, 3.4e38)).toBeNull();
    expect(validateValue({ type: "f32" }, 1e100)?.code).toBe("out_of_range");
    expect(validateValue({ type: "f32" }, -1e39)?.code).toBe("out_of_range");
  });
  it("checks numeric type and range", () => {
    expect(validateValue({ type: "f32", min: 0, max: 1 }, 0.5)).toBeNull();
    expect(validateValue({ type: "f32", min: 0, max: 1 }, 2)?.code).toBe("out_of_range");
    expect(validateValue({ type: "f32" }, Number.NaN)?.code).toBe("invalid_type");
    expect(validateValue({ type: "i32" }, 1.5)?.code).toBe("invalid_type");
    expect(validateValue({ type: "f32" }, "1")?.code).toBe("invalid_type");
  });
  it("checks enums and bools", () => {
    expect(validateValue({ type: "enum", options: ["a", "b"] }, "a")).toBeNull();
    expect(validateValue({ type: "enum", options: ["a", "b"] }, "c")?.code).toBe("out_of_range");
    expect(validateValue({ type: "bool" }, 1)?.code).toBe("invalid_type");
  });
});

describe("crypto", () => {
  it("verifies MACs in constant-time compare and rejects mismatches", () => {
    const secret = "11".repeat(32);
    const mac = authMac(secret, "00".repeat(16), "dev", "abcd1234");
    expect(verifyMac(mac, mac)).toBe(true);
    expect(verifyMac(mac, authMac(secret, "00".repeat(16), "dev", "abcd1235"))).toBe(false);
    expect(verifyMac(mac, "")).toBe(false);
  });
  it("hashes schemas independent of key order", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] })).toBe('{"a":[{"c":3,"d":2}],"b":1}');
    const s1 = { params: [], metrics: [{ id: "x", type: "f32" as const }], actions: [], states: [] };
    const s2 = { states: [], actions: [], metrics: [{ type: "f32" as const, id: "x" }], params: [] };
    expect(schemaHash(s1)).toBe(schemaHash(s2));
  });
});

describe("adoptLegacyEnv", () => {
  it("copies PINLOOP_* to KNOBWIRE_* with a warning, without overriding new names", () => {
    const env: Record<string, string | undefined> = { PINLOOP_TOKEN: "old", PINLOOP_PORT: "1", KNOBWIRE_PORT: "2" };
    const warns: string[] = [];
    adoptLegacyEnv(env, (m) => warns.push(m));
    expect(env.KNOBWIRE_TOKEN).toBe("old");
    expect(env.KNOBWIRE_PORT).toBe("2");
    expect(warns).toHaveLength(1);
  });
});
