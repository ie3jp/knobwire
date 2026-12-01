import { describe, expect, it } from "vitest";
import { DeviceTelemetry } from "@knobwire/hub";

const batch = (seq: number) => ({ t: "tm" as const, seq, boot: "aabbccdd", t0: seq * 50_000, s: [[0, [0, 25_000, 45_000], [0, 0, 0]]] as [number, number[], number[]][], drop: 0 });

describe("device clock estimate", () => {
  it("is not pulled back by a late last batch", () => {
    const tel = new DeviceTelemetry(100);
    tel.setMetrics([{ id: "m", type: "f32" }]);
    const T = 1_000_000; // Hub ms at device time 0
    tel.ingest(batch(0), T + 45 + 1); // prompt: newest sample at 45 ms, arrives at 46 ms
    tel.ingest(batch(1), T + 95 + 60); // late by 60 ms
    // true device time at Hub T+200 ms is 200 ms; the last batch alone would say 95 + 45 = 140 ms
    const est = tel.estimateDeviceNowUs(T + 200)!;
    expect(est).toBeLessThanOrEqual(200_000); // still a lower bound
    expect(est).toBeGreaterThan(198_000); // low only by the fastest batch's latency (1 ms)
  });

  it("starts over on a new boot", () => {
    const tel = new DeviceTelemetry(100);
    tel.setMetrics([{ id: "m", type: "f32" }]);
    tel.ingest(batch(0), 1_000_046);
    tel.ingest({ ...batch(0), boot: "11223344" }, 2_000_046);
    expect(tel.estimateDeviceNowUs(2_000_100)!).toBeCloseTo(99_000, -3);
  });
});
