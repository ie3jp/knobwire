import { describe, expect, it } from "vitest";
import { DeviceTelemetry, RingBuffer } from "./telemetry.js";

const tm = (seq: number, boot = "b1", drop = 0, n = 2) => ({
  t: "tm" as const, seq, boot, t0: seq * 10_000, drop,
  s: [[0, Array.from({ length: n }, (_, i) => i * 1000), Array.from({ length: n }, (_, i) => i)]] as [number, number[], number[]][],
});

describe("RingBuffer", () => {
  it("keeps the newest entries in order", () => {
    const r = new RingBuffer<number>(3);
    [1, 2, 3, 4, 5].forEach((v) => r.push(v));
    expect(r.toArray()).toEqual([3, 4, 5]);
    expect(r.last(2)).toEqual([4, 5]);
    expect(r.size).toBe(3);
  });
  it("rejects invalid capacity", () => {
    expect(() => new RingBuffer(0)).toThrow();
  });
});

describe("DeviceTelemetry", () => {
  const mk = () => {
    const t = new DeviceTelemetry(100);
    t.setMetrics([{ id: "a", type: "f32" }]);
    return t;
  };
  it("estimates the clock offset from the newest sample of a batch (review 2026-11-28 #6)", () => {
    const t = mk();
    // a 100 ms batch (samples at t0 .. t0+100 ms) that arrives 5 ms after its last sample
    const b = { t: "tm" as const, seq: 0, boot: "b1", t0: 1_000_000, drop: 0, s: [[0, [0, 50_000, 100_000], [1, 2, 3]]] as [number, number[], number[]][] };
    t.ingest(b, 10_000 + 1_100 + 5); // hub ms
    expect(t.stats.clock_offset_ms).toBeCloseTo(10_000 + 5, 6); // not +105 (the batch length)
  });
  it("counts seq gaps as missing batches and device drops", () => {
    const t = mk();
    t.ingest(tm(0), 1000);
    t.ingest(tm(1, "b1", 3), 1010);
    t.ingest(tm(4), 1040);
    expect(t.stats.missing_batches).toBe(2);
    expect(t.stats.device_dropped).toBe(3);
    expect(t.stats.samples).toBe(6);
  });
  it("drops duplicates / reordered batches", () => {
    const t = mk();
    t.ingest(tm(0), 0);
    t.ingest(tm(2), 0);
    t.ingest(tm(1), 0);
    expect(t.stats.out_of_order).toBe(1);
    expect(t.stats.samples).toBe(4);
  });
  it("resets sequence tracking on a new boot without counting loss", () => {
    const t = mk();
    t.ingest(tm(5), 0);
    t.ingest(tm(0, "b2"), 0);
    expect(t.stats.missing_batches).toBe(0);
    expect(t.stats.boots_seen).toBe(2);
    expect(t.get("a", 10)!.at(-1)!.boot).toBe("b2");
  });
  it("counts unknown metric indices", () => {
    const t = mk();
    t.ingest({ ...tm(0), s: [[7, [0], [1]]] }, 0);
    expect(t.stats.unknown_metric).toBe(1);
  });
  it("records device time and hub time separately", () => {
    const t = mk();
    t.ingest(tm(3), 123_456);
    const s = t.get("a", 10)!;
    expect(s[1]).toMatchObject({ t_dev_us: 31_000, t_hub_ms: 123_456, boot: "b1" });
  });
});

describe("measured rates", () => {
  // one batch per 100 ms with samples every `stepUs`
  const batch = (seq: number, stepUs: number, n: number) => ({
    t: "tm" as const, seq, boot: "b1", t0: seq * n * stepUs, drop: 0,
    s: [[0, Array.from({ length: n }, (_, i) => i * stepUs), Array.from({ length: n }, () => 1)]] as [number, number[], number[]][],
  });
  it("reports what really arrives, not the declared rate", () => {
    const t = new DeviceTelemetry(10_000);
    t.setMetrics([{ id: "a", type: "f32", rate_hz: 50 }]);
    // 21.8 ms apart, like the StopWatch's "50 Hz" metrics
    for (let s = 0; s < 40; s++) t.ingest(batch(s, 21_800, 5), 0);
    expect(t.measuredRates().a).toBeCloseTo(1e6 / 21_800, 1);
  });
  it("forgets a metric that stopped sending", () => {
    const t = new DeviceTelemetry(10_000);
    t.setMetrics([{ id: "a", type: "f32" }, { id: "b", type: "f32" }]);
    const both = (seq: number, withA: boolean) => ({
      t: "tm" as const, seq, boot: "b1", t0: seq * 100_000, drop: 0,
      s: [
        ...(withA ? [[0, [0, 50_000], [1, 1]]] : []),
        [1, [0, 50_000], [1, 1]],
      ] as [number, number[], number[]][],
    });
    for (let s = 0; s < 30; s++) t.ingest(both(s, true), 0);
    expect(Object.keys(t.measuredRates()).sort()).toEqual(["a", "b"]);
    for (let s = 30; s < 80; s++) t.ingest(both(s, false), 0);
    expect(Object.keys(t.measuredRates())).toEqual(["b"]);
  });
});
