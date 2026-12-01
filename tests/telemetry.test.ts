import { afterEach, describe, expect, it } from "vitest";
import { setup, waitFor, type Ctx } from "./helpers.js";

let ctx: Ctx;
afterEach(async () => ctx?.close());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("telemetry", () => {
  it("receives every sample at 1 kHz x 10 channels with no loss", async () => {
    ctx = await setup();
    const d = ctx.device({ deviceId: "fast", channels: 10, sampleHz: 1000, batchMs: 20, bufferSamples: 5000 });
    d.start();
    await waitFor(() => d.connected);
    await sleep(3000);
    await d.stop();
    await sleep(100);
    const stats = ctx.hub.hub.devices.telemetryOf("fast")!.stats;
    expect(d.counters.samplesSent).toBeGreaterThan(10 * 1000 * 2.5);
    expect(stats.samples).toBe(d.counters.samplesSent);
    expect(stats.missing_batches).toBe(0);
    expect(stats.device_dropped).toBe(0);
    // Device timestamps per metric are strictly increasing at 1 ms spacing.
    const s = ctx.hub.hub.devices.telemetryOf("fast")!.get("ch.3", 1000)!;
    for (let i = 1; i < s.length; i++) expect(s[i]!.t_dev_us - s[i - 1]!.t_dev_us).toBe(1000);
  });

  it("detects lost batches via seq gaps", async () => {
    ctx = await setup();
    const d = ctx.device({ deviceId: "lossy", faults: { dropBatchEvery: 4 } });
    d.start();
    await waitFor(() => d.connected);
    await sleep(1000);
    await d.stop();
    await sleep(100);
    const stats = ctx.hub.hub.devices.telemetryOf("lossy")!.stats;
    expect(d.counters.batchesSkipped).toBeGreaterThan(0);
    // The last skipped batch may come after the last sent one and is then undetectable.
    expect(stats.missing_batches).toBeGreaterThanOrEqual(d.counters.batchesSkipped - 1);
    expect(stats.missing_batches).toBeLessThanOrEqual(d.counters.batchesSkipped);
  });

  it("keeps sampling while offline, bounds the buffer, and reports drops", async () => {
    ctx = await setup();
    const d = ctx.device({ deviceId: "offline", sampleHz: 1000, channels: 1, bufferSamples: 200, reconnectMinMs: 800, reconnectMaxMs: 800 });
    d.start();
    await waitFor(() => d.connected);
    const before = d.samplesProduced;
    d.dropConnection();
    await sleep(500);
    // Sampling continued without a connection.
    expect(d.samplesProduced - before).toBeGreaterThan(300);
    await waitFor(() => d.connected, 5000);
    await sleep(200);
    const stats = ctx.hub.hub.devices.telemetryOf("offline")!.stats;
    expect(d.counters.samplesDropped).toBeGreaterThan(0);
    expect(stats.device_dropped).toBeGreaterThan(0);
  });

  it("serves metrics through the API with three separate clocks", async () => {
    ctx = await setup();
    const d = ctx.device({ deviceId: "api" });
    d.start();
    await waitFor(() => d.connected);
    await waitFor(() => (ctx.hub.hub.devices.telemetryOf("api")?.stats.samples ?? 0) > 20);
    const r = await ctx.api("/devices/api/metrics?ids=ch.0&limit=5", { token: ctx.reader });
    expect(r.status).toBe(200);
    expect(r.body.series["ch.0"]).toHaveLength(5);
    expect(r.body.series["ch.0"][0]).toEqual({ boot: d.bootId, t_dev_us: expect.any(Number), t_hub_ms: expect.any(Number), v: expect.any(Number) });
    expect((await ctx.api("/devices/api/metrics?ids=nope", { token: ctx.reader })).status).toBe(404);
  });
});
