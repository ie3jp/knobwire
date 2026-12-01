import { afterEach, describe, expect, it } from "vitest";
import { setup, waitFor, type Ctx } from "./helpers.js";

let ctx: Ctx;
afterEach(async () => ctx?.close());
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function online() {
  ctx = await setup();
  const d = ctx.device({ deviceId: "cap", sampleHz: 200, channels: 2 });
  d.start();
  await waitFor(() => d.connected && ctx.hub.hub.devices.sessions.get("cap")?.params.gain !== undefined);
  return d;
}

describe("capture sessions", () => {
  it("records with context, analyzes, and stops automatically after duration", async () => {
    await online();
    const start = await ctx.api("/devices/cap/captures", { method: "POST", token: ctx.writer, body: JSON.stringify({ metrics: ["ch.0"], duration_ms: 1000, label: "baseline" }) });
    expect(start.status).toBe(201);
    const id = start.body.id;
    expect(start.body).toMatchObject({ status: "recording", fw: "mock-0.1.0", params: { gain: 1, offset: 0 } });
    expect((await ctx.api(`/captures/${id}/analysis`, { token: ctx.reader })).status).toBe(409);
    await waitFor(async () => (await ctx.api(`/captures/${id}`, { token: ctx.reader })).body.status === "done", 3000);
    const a = await ctx.api(`/captures/${id}/analysis`, { token: ctx.reader });
    const s = a.body.stats["ch.0"];
    expect(s.count).toBeGreaterThan(150);
    expect(s.sample_rate_hz).toBeCloseTo(200, 5);
    expect(s.missing_samples).toBe(0);
    expect(s.min).toBeGreaterThanOrEqual(-1);
    expect(s.max).toBeLessThanOrEqual(1);
    expect(a.body.capture.meta).toMatchObject({ missing_batches: 0, device_dropped: 0, reboots: 0 });
    const series = await ctx.api(`/captures/${id}/series?max_points=50`, { token: ctx.reader });
    expect(series.body.series["ch.0"].v).toHaveLength(50);
    expect(series.body.series["ch.0"].decimated).toBe(true);
  });

  it("compares before/after a param change, reproducibly", async () => {
    await online();
    const cap = async (label: string) => {
      const r = await ctx.api("/devices/cap/captures", { method: "POST", token: ctx.writer, body: JSON.stringify({ metrics: ["ch.0", "ch.1"], label }) });
      await sleep(600);
      await ctx.api(`/captures/${r.body.id}/stop`, { method: "POST", token: ctx.writer });
      return r.body.id as string;
    };
    const a = await cap("before");
    await ctx.api("/devices/cap/params", { method: "PUT", token: ctx.writer, body: JSON.stringify({ values: { gain: 0.1, offset: 2 } }) });
    await sleep(100);
    const b = await cap("after");
    const cmp = await ctx.api(`/captures/compare?a=${a}&b=${b}`, { token: ctx.reader });
    expect(cmp.status).toBe(200);
    expect(cmp.body.param_changes).toEqual({ gain: { a: 1, b: 0.1 }, offset: { a: 0, b: 2 } });
    const m = cmp.body.metrics["ch.0"];
    expect(m.mean.b).toBeCloseTo(2, 1);
    expect(m.std.ratio).toBeLessThan(0.2);
    expect(cmp.body.warnings).toEqual([]);
    // Same capture compared twice gives the same numbers (stored data, not live).
    const again = await ctx.api(`/captures/compare?a=${a}&b=${b}`, { token: ctx.reader });
    expect(again.body.metrics).toEqual(cmp.body.metrics);
  });

  it("exports CSV and lists captures; validates input", async () => {
    await online();
    const r = await ctx.api("/devices/cap/captures", { method: "POST", token: ctx.writer, body: JSON.stringify({ metrics: ["ch.1"] }) });
    await sleep(300);
    await ctx.api(`/captures/${r.body.id}/stop`, { method: "POST", token: ctx.writer });
    const res = await fetch(`http://127.0.0.1:${ctx.hub.apiPort}/api/v1/captures/${r.body.id}/csv`, { headers: { authorization: `Bearer ${ctx.reader}` } });
    expect(res.headers.get("content-type")).toMatch(/text\/csv/);
    const lines = (await res.text()).trim().split("\n");
    expect(lines[0]).toBe("metric,boot,t_dev_us,value");
    expect(lines.length).toBeGreaterThan(20);
    expect(lines[1]).toMatch(/^ch\.1,[0-9a-f]+,\d+,-?[\d.e-]+$/);
    const list = await ctx.api("/captures?device=cap", { token: ctx.reader });
    expect(list.body.captures).toHaveLength(1);
    expect((await ctx.api("/devices/cap/captures", { method: "POST", token: ctx.writer, body: JSON.stringify({ metrics: ["nope"] }) })).status).toBe(404);
    expect((await ctx.api("/devices/cap/captures", { method: "POST", token: ctx.reader, body: "{}" })).status).toBe(403);
    expect((await ctx.api("/captures/zzz", { token: ctx.reader })).status).toBe(404);
  });

  it("keeps recording across a reconnect and reports the loss", async () => {
    const d = await online();
    const r = await ctx.api("/devices/cap/captures", { method: "POST", token: ctx.writer, body: JSON.stringify({ metrics: ["ch.0"] }) });
    await sleep(300);
    d.dropConnection();
    await waitFor(() => d.connected, 5000);
    await sleep(300);
    const stop = await ctx.api(`/captures/${r.body.id}/stop`, { method: "POST", token: ctx.writer });
    expect(stop.body.status).toBe("done");
    const a = await ctx.api(`/captures/${r.body.id}/analysis`, { token: ctx.reader });
    // Samples produced while offline were buffered on the device and delivered after reconnect.
    expect(a.body.stats["ch.0"].missing_samples).toBe(0);
    expect(a.body.stats["ch.0"].count).toBeGreaterThan(100);
  });

  it("marks captures interrupted by a Hub shutdown as truncated", async () => {
    await online();
    const r = await ctx.api("/devices/cap/captures", { method: "POST", token: ctx.writer, body: "{}" });
    await sleep(200);
    await ctx.restartHub();
    const c = await ctx.api(`/captures/${r.body.id}`, { token: ctx.reader });
    expect(c.body.status).toBe("truncated");
    expect(c.body.meta.samples).toBeGreaterThan(0);
  });
});
