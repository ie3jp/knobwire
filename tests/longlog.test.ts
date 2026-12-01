import { afterEach, describe, expect, it } from "vitest";
import { setup, waitFor, type Ctx } from "./helpers.js";

describe("long logs", () => {
  let ctx: Ctx;
  afterEach(async () => ctx?.close());

  it("records every sample to disk, keeps recording across a Hub restart, and exports CSV", async () => {
    ctx = await setup({ longlog: { flushMs: 200 } });
    const d = ctx.device({ deviceId: "ll", sampleHz: 200, channels: 2 });
    d.start();
    await waitFor(() => d.connected);
    await new Promise((r) => setTimeout(r, 300)); // schema + clock offset
    const start = await ctx.api("/devices/ll/longlogs", { method: "POST", body: JSON.stringify({ metrics: ["ch.0"], label: "night run" }), token: ctx.writer });
    expect(start.status).toBe(201);
    const id = start.body.id as string;
    expect((await ctx.api("/devices/ll/longlogs", { method: "POST", body: "{}", token: ctx.writer })).status).toBe(409); // one per device
    await new Promise((r) => setTimeout(r, 1000));

    const s1 = await ctx.api(`/longlogs/${id}/series`, { token: ctx.reader });
    expect(s1.status).toBe(200);
    const raw = s1.body.series["ch.0"];
    expect(raw.raw).toBe(true);
    expect(raw.n).toBeGreaterThan(120); // ~200 Hz for ~1 s
    expect(raw.t.length).toBe(raw.n);
    const dts = raw.t.slice(1).map((t: number, i: number) => t - raw.t[i]);
    expect(Math.min(...dts)).toBeGreaterThan(0);
    expect(Math.max(...dts)).toBeLessThan(60); // no gaps beyond one batch
    expect(raw.t[0]).toBeGreaterThanOrEqual(start.body.started_at - 1); // nothing from before the start
    expect(s1.body.series["ch.1"]).toBeUndefined();

    const coarse = await ctx.api(`/longlogs/${id}/series?max_points=20&from=${s1.body.from}&to=${s1.body.to}`, { token: ctx.reader });
    const c = coarse.body.series["ch.0"];
    expect(c.raw).toBe(false);
    expect(c.t.length).toBeLessThanOrEqual(21);
    expect(c.n).toBe(raw.n);
    expect(Math.max(...c.max)).toBeCloseTo(Math.max(...raw.max), 5); // peaks survive

    await ctx.restartHub();
    await waitFor(async () => (await ctx.api(`/devices/ll`, { token: ctx.reader })).body.online === true);
    const before = (await ctx.api(`/longlogs/${id}`, { token: ctx.reader })).body;
    expect(before.status).toBe("recording");
    await new Promise((r) => setTimeout(r, 800));
    const stopped = await ctx.api(`/longlogs/${id}/stop`, { method: "POST", token: ctx.writer });
    expect(stopped.body.status).toBe("stopped");
    expect(stopped.body.samples).toBeGreaterThan(before.samples); // resumed after the restart

    const res = await fetch(`http://127.0.0.1:${ctx.hub.apiPort}/api/v1/longlogs/${id}/csv`, { headers: { authorization: `Bearer ${ctx.reader}` } });
    const text = await res.text();
    const lines = text.trim().split("\n");
    expect(lines[0]).toBe("metric,t_ms,value");
    expect(lines.length - 1).toBe(stopped.body.samples);
    // values are f32: printed as the shortest decimal that reads back as the same f32
    for (const l of lines.slice(1, 50)) {
      const v = l.split(",")[2]!;
      expect(v.replace(/e.*$/, "").replace(/[-.]/g, "").replace(/^0+/, "").length).toBeLessThanOrEqual(9);
    }
    const detail = (await ctx.api(`/longlogs/${id}`, { token: ctx.reader })).body;
    expect(detail.counts).toEqual({ "ch.0": stopped.body.samples });

    const list = await ctx.api(`/longlogs?device=ll`, { token: ctx.reader });
    expect(list.body.logs.map((l: { id: string }) => l.id)).toEqual([id]);
    expect(list.body.used_bytes).toBe(stopped.body.samples * 8);
    expect((await ctx.api(`/longlogs/${id}`, { method: "DELETE", token: ctx.reader })).status).toBe(403);
    expect((await ctx.api(`/longlogs/${id}`, { method: "DELETE", token: ctx.writer })).status).toBe(200);
    expect((await ctx.api(`/longlogs/${id}`, { token: ctx.reader })).status).toBe(404);
  });

  it("ends at the planned time, and past the size cap deletes the oldest data while recording goes on", async () => {
    ctx = await setup({ longlog: { flushMs: 100, maxBytes: 8000 } });
    const d = ctx.device({ deviceId: "cap", sampleHz: 200, channels: 1 });
    d.start();
    await waitFor(() => d.connected);
    await new Promise((r) => setTimeout(r, 300));
    const timed = await ctx.api("/devices/cap/longlogs", { method: "POST", body: JSON.stringify({ duration_ms: 300 }), token: ctx.writer });
    await waitFor(async () => (await ctx.api(`/longlogs/${timed.body.id}`, { token: ctx.reader })).body.status === "done");
    const ring = await ctx.api("/devices/cap/longlogs", { method: "POST", body: "{}", token: ctx.writer });
    expect(ring.status).toBe(201);
    // 200 Hz × 8 B = 1.6 KB/s: the 8 KB cap is passed within a few seconds
    await waitFor(async () => (await ctx.api(`/longlogs/${ring.body.id}`, { token: ctx.reader })).body.dropped > 0, 10_000);
    expect((await ctx.api(`/longlogs/${timed.body.id}`, { token: ctx.reader })).status).toBe(404); // oldest log went first
    const r = (await ctx.api(`/longlogs/${ring.body.id}`, { token: ctx.reader })).body;
    expect(r.status).toBe("recording");
    expect(r.first_t).toBeGreaterThan(r.started_at);
    const list = (await ctx.api("/longlogs?device=cap", { token: ctx.reader })).body;
    expect(list.used_bytes).toBeLessThanOrEqual(8000 + 200 * 8); // at most one flush over the cap
    expect(list.used_bytes).toBe(r.bytes);
    const fin = (await ctx.api(`/longlogs/${ring.body.id}/stop`, { method: "POST", token: ctx.writer })).body;
    // every metric of the device (the mock also sends system.uptime)
    const all = (await ctx.api(`/longlogs/${ring.body.id}/series?max_points=20000`, { token: ctx.reader })).body.series as Record<string, { n: number; raw: boolean }>;
    expect(Object.values(all).reduce((a, x) => a + x.n, 0)).toBe(fin.samples);
    expect(all["ch.0"]!.raw).toBe(true);
  });

  it("keeps the params of the moment it started, even when they change during the recording", async () => {
    ctx = await setup({ longlog: { flushMs: 100 } });
    const d = ctx.device({ deviceId: "lp", sampleHz: 100, channels: 1 });
    d.start();
    await waitFor(() => d.connected && ctx.hub.hub.devices.sessions.get("lp")?.params.gain !== undefined);
    await new Promise((r) => setTimeout(r, 300));
    const start = await ctx.api("/devices/lp/longlogs", { method: "POST", body: JSON.stringify({ metrics: ["ch.0"] }), token: ctx.writer });
    expect(start.status).toBe(201);
    expect(start.body.params.gain).toBe(1);
    expect((await ctx.api("/devices/lp/params", { method: "PUT", body: JSON.stringify({ values: { gain: 4 } }), token: ctx.writer })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 400)); // a few flushes
    const now = (await ctx.api(`/longlogs/${start.body.id}`, { token: ctx.reader })).body;
    expect(now.params.gain).toBe(1);
  });

  it("review 2026-11-28 #9: a timed log keeps nothing after its end, though the stopping flush comes later", async () => {
    ctx = await setup({ longlog: { flushMs: 1000 } }); // the flush that ends it lags up to 1 s
    const d = ctx.device({ deviceId: "te", sampleHz: 200, channels: 1 });
    d.start();
    await waitFor(() => d.connected);
    await new Promise((r) => setTimeout(r, 300));
    const timed = await ctx.api("/devices/te/longlogs", { method: "POST", body: JSON.stringify({ duration_ms: 300 }), token: ctx.writer });
    await waitFor(async () => (await ctx.api(`/longlogs/${timed.body.id}`, { token: ctx.reader })).body.status === "done", 5000);
    const r = (await ctx.api(`/longlogs/${timed.body.id}`, { token: ctx.reader })).body;
    expect(r.last_t).toBeLessThanOrEqual(r.ends_at);
    expect(r.stopped_at).toBe(r.ends_at);
    expect(r.samples).toBeLessThan(200 * 0.3 + 15); // ~60 samples, not up to a second more
  });
});
