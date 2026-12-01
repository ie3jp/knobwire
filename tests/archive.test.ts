import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TelemetryArchive } from "@knobwire/hub";
import { setup, waitFor, type Ctx } from "./helpers.js";

describe("TelemetryArchive", () => {
  const mk = () => new TelemetryArchive({ path: ":memory:", bucketMs: 100, chunkMs: 1000 });
  const T = Math.floor(Date.now() / 1000) * 1000 - 60_000;
  const T_ = T; // recent: older data is pruned (retention)
  it("keeps min/max/mean per bucket and merges buckets for long ranges", () => {
    const a = mk();
    for (let t = 0; t < 3000; t += 10) a.add("d", "m", T + t, t % 100 === 0 ? 10 : 1); // one spike per bucket
    a.flush(true);
    const fine = a.query("d", "m", T, T + 3000);
    expect(fine.t).toHaveLength(30);
    expect(fine.max[0]).toBe(10);
    expect(fine.min[0]).toBe(1);
    expect(fine.mean[0]).toBeCloseTo(1.9);
    const coarse = a.query("d", "m", T, T + 3000, 3);
    expect(coarse.t).toEqual([T, T + 1000, T + 2000]);
    expect(coarse.max).toEqual([10, 10, 10]);
    expect(a.query("d", "m", T + 1000, T + 1200).t).toEqual([T + 1000, T + 1100]);
    a.close();
  });
  it("includes data not yet written, and merges late samples into a written chunk", () => {
    const a = mk();
    a.add("d", "m", T + 50, 1);
    expect(a.query("d", "m", T, T + 1000).mean).toEqual([1]);
    a.add("d", "m", T + 1050, 5); // closes chunk 0
    a.flush(false);
    a.add("d", "m", T + 60, 3); // late sample for chunk 0
    a.add("d", "m", T + 1060, 5); // closes it again
    a.flush(false);
    expect(a.query("d", "m", T, T + 100).mean).toEqual([2]);
    expect(a.oldest("d")).toBe(T);
    a.forgetDevice("d");
    expect(a.oldest("d")).toBeNull();
    a.close();
  });
  it("reads rows with the bucket width they were written with (review 2026-11-28 #17)", () => {
    const T = Math.floor(T_ / 2000) * 2000; // one chunk in both widths
    const dir = mkdtempSync(join(tmpdir(), "knobwire-arch-"));
    const path = join(dir, "a.db");
    const a = new TelemetryArchive({ path, bucketMs: 100, chunkMs: 1000 });
    a.add("d", "m", T + 50, 1); // bucket at T
    a.add("d", "m", T + 950, 9); // bucket at T+900
    a.flush(true);
    a.close();
    const b = new TelemetryArchive({ path, bucketMs: 200, chunkMs: 2000 }); // settings changed
    const q = b.query("d", "m", T, T + 1000);
    expect(q.t).toEqual([T, T + 800]); // T+900 in 200 ms buckets, not T+1800
    expect(q.mean).toEqual([1, 9]);
    // appending to that same chunk with the new width keeps the old samples at their times (Codex review 2026-12-01)
    b.add("d", "m", T + 1100, 5);
    b.flush(true);
    const q2 = b.query("d", "m", T, T + 2000);
    expect(q2.t).toEqual([T, T + 800, T + 1000]);
    expect(q2.mean).toEqual([1, 9, 5]);
    b.close();
    rmSync(dir, { recursive: true, force: true });
  });
  it("can be turned off", () => {
    const a = new TelemetryArchive({ path: ":memory:", retentionMs: 0 });
    a.add("d", "m", 0, 1);
    expect(a.enabled).toBe(false);
    expect(a.query("d", "m", 0, 1000).t).toEqual([]);
  });
});

describe("GET /devices/:id/telemetry", () => {
  let ctx: Ctx;
  afterEach(async () => ctx?.close());
  it("serves archived telemetry on the Hub's clock and survives a restart", async () => {
    ctx = await setup();
    const d = ctx.device({ deviceId: "ar", sampleHz: 200, channels: 1 });
    d.start();
    await waitFor(() => d.connected);
    const t0 = Date.now();
    await new Promise((r) => setTimeout(r, 1200));
    const r = await ctx.api(`/devices/ar/telemetry?metrics=ch.0&from=${t0 - 1000}&to=${Date.now()}`, { token: ctx.reader });
    expect(r.status).toBe(200);
    const s = r.body.series["ch.0"];
    expect(s.t.length).toBeGreaterThan(8);
    expect(Math.abs(s.t[0] - t0)).toBeLessThan(1500);
    expect(r.body.bucket_ms).toBe(100);
    d.stop();
    await ctx.restartHub();
    const again = await ctx.api(`/devices/ar/telemetry?metrics=ch.0&from=${t0 - 1000}&to=${Date.now()}`, { token: ctx.reader });
    expect(again.body.series["ch.0"].t.length).toBeGreaterThanOrEqual(s.t.length);
    expect((await ctx.api("/devices/ar/telemetry?metrics=nope", { token: ctx.reader })).status).toBe(404);
  });
});
