import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeviceTelemetry, LongLogManager } from "@knobwire/hub";

let dir = "";
let ll: LongLogManager | null = null;
afterEach(() => {
  ll?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("long log time axis", () => {
  it("keeps time moving forward when the clock offset estimate tightens mid-log", () => {
    dir = mkdtempSync(join(tmpdir(), "knobwire-llclock-"));
    ll = new LongLogManager({ path: join(dir, "ll.db"), flushMs: 60_000 });
    const tel = new DeviceTelemetry(1000);
    tel.setMetrics([{ id: "m", type: "f32" }]);
    const T = 1_000_000; // Hub ms at device time 0
    // 200 Hz, 10 samples per batch (50 ms of device time)
    const batch = (seq: number) => ({ t: "tm" as const, seq, boot: "aabbccdd", t0: seq * 50_000, s: [[0, Array.from({ length: 10 }, (_, i) => i * 5000), Array.from({ length: 10 }, (_, i) => seq * 10 + i)]] as [number, number[], number[]][], drop: 0 });
    // the first batch arrives 40 ms late (a busy machine), so the first offset estimate is 40 ms too high
    tel.ingest(batch(0), T + 45 + 40);
    const rec = ll.start({ deviceId: "d", tel, metrics: ["m"], fw: null, schemaHash: null, params: {}, rates: {}, actor: "test", now: T });
    tel.ingest(batch(1), T + 95 + 40);
    // later batches arrive promptly: the estimate drops by 40 ms
    for (let seq = 2; seq < 6; seq++) tel.ingest(batch(seq), T + seq * 50 + 45 + 1);
    expect(tel.stats.clock_offset_ms).toBeLessThan(T + 2);

    const s = ll.series(rec.id, "m", T - 1000, T + 10_000);
    expect(s.raw).toBe(true);
    expect(s.n).toBe(50); // batches 1..5
    for (let i = 1; i < s.t.length; i++) expect(s.t[i]! - s.t[i - 1]!).toBeCloseTo(5, 3);
  });
});
