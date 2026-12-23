import { afterEach, describe, expect, it } from "vitest";
import { windowStats } from "@knobwire/hub";
import { setup, waitFor, type Ctx } from "./helpers.js";

let ctx: Ctx;
afterEach(async () => ctx?.close());
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const W = { beforeMs: 600, settleMs: 100, afterMs: 600 };

async function online() {
  ctx = await setup({ effectWindows: W });
  const d = ctx.device({ deviceId: "fx", sampleHz: 200, channels: 1 });
  // Three whole periods in each window, so the mean does not depend on when the change lands. At the
  // default 1 Hz the 600 ms mean moves by up to 0.0505, just over the tolerance of 0.05 used below.
  d.values.freq_hz = 5;
  d.start();
  await waitFor(() => d.connected && ctx.hub.hub.devices.sessions.get("fx")?.params.gain !== undefined);
  await sleep(W.beforeMs + 100); // a full "before" window of data
  return d;
}
const put = (values: Record<string, unknown>) =>
  ctx.api("/devices/fx/params", { method: "PUT", token: ctx.writer, via: "mcp", body: JSON.stringify({ values }) });
const latest = async () => (await ctx.api("/devices/fx/history?limit=5", { token: ctx.reader })).body.history[0];

describe("change effects (Hub-side before/after)", () => {
  it("compares raw samples before and after a change and stores the result", async () => {
    await online();
    await put({ gain: 0.1, offset: 2 });
    const pending = await latest();
    expect(pending.effect.status).toBe("pending");
    expect(pending.effect.metrics["ch.0"].before.n).toBeGreaterThan(100); // raw 200 Hz, not decimated
    expect(pending.effect.metrics["ch.0"].after).toBeNull();
    await waitFor(async () => (await latest()).effect.status === "done", 4000);
    const h = await latest();
    const m = h.effect.metrics["ch.0"];
    expect(m.before.rate_hz).toBeCloseTo(200, 0);
    expect(m.after.n).toBeGreaterThan(100);
    expect(m.after.mean).toBeCloseTo(2, 1);
    expect(m.after.std / m.before.std).toBeLessThan(0.2);
    expect(h.effect.windows).toEqual({ before_ms: 600, settle_ms: 100, after_ms: 600 });
    // stored: the same after a Hub restart
    await ctx.restartHub();
    expect((await latest()).effect).toEqual(h.effect);
  });

  it("flags overlapping changes instead of hiding them", async () => {
    await online();
    await put({ gain: 0.5 });
    await sleep(200);
    await put({ gain: 0.2 });
    await waitFor(async () => {
      const hs = (await ctx.api("/devices/fx/history?limit=2", { token: ctx.reader })).body.history;
      return hs.every((x: any) => x.effect.status !== "pending");
    }, 4000);
    const [second, first] = (await ctx.api("/devices/fx/history?limit=2", { token: ctx.reader })).body.history;
    expect(first.effect.interrupted).toBe(true);
    expect(second.effect.overlap_before).toBe(true);
  });

  it("a set of params is one step: one timestamp, one shared comparison", async () => {
    await online();
    await put({ gain: 0.1, offset: 2 });
    await waitFor(async () => (await latest()).effect.status === "done", 4000);
    const [b, a] = (await ctx.api("/devices/fx/history?limit=2", { token: ctx.reader })).body.history;
    expect(new Set([a.param_id, b.param_id])).toEqual(new Set(["gain", "offset"]));
    expect(a.ts).toBe(b.ts);
    expect(a.effect).toEqual(b.effect);
    expect(a.effect.overlap_before).toBe(false);
    expect(a.effect.interrupted).toBe(false);
  });

  it("a set that fails part-way puts back what it had changed", async () => {
    const d = await online();
    const before = d.values.gain;
    d.faults.rejectParams = ["offset"];
    const r = await put({ gain: 0.3, offset: 1 });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.body.error.details.results.gain.status).toBe("rolled_back");
    expect(r.body.error.details.results.offset.status).toBe("rejected");
    expect(d.values.gain).toBe(before);
    expect(ctx.hub.hub.devices.sessions.get("fx")!.params.gain).toBe(before);
  });

  it("does not compare failed changes", async () => {
    await online();
    const r = await put({ gain: 1e9 });
    expect(r.status).toBe(400);
    const h = await latest();
    expect(h?.effect ?? null).toBeNull();
  });
});

describe("windowStats", () => {
  const s = (t: number, v: number, boot = "b") => ({ boot, t_dev_us: t, t_hub_ms: 0, v });
  it("uses only the window and the boot, and counts gaps", () => {
    const xs = [s(0, 1), s(1000, 3), s(2000, 1), s(5000, 3), s(6000, 1), s(7000, 9, "other"), s(9000, 100)];
    const w = windowStats(xs, "b", 0, 9000)!;
    expect(w.n).toBe(5);
    expect(w.mean).toBeCloseTo(1.8);
    expect(w.rate_hz).toBeCloseTo(1000);
    expect(w.missing).toBe(2);
    expect(windowStats(xs, "b", 10_000, 20_000)).toBeNull();
  });

  it("review 2026-11-28 #7: a reboot during the after-window keeps what was measured (partial)", async () => {
    const d = await online();
    await put({ offset: 3 });
    await sleep(W.settleMs + 350); // part of the after-window recorded
    await d.simulateReboot();
    await waitFor(async () => (await latest()).effect.status !== "pending", 4000);
    const e = (await latest()).effect;
    expect(e.status).toBe("partial");
    expect(e.metrics["ch.0"].after.n).toBeGreaterThan(20);
  });

  it("review 2026-11-28 #7: a comparison left pending by a Hub stop is reported unavailable", async () => {
    await online();
    await put({ offset: 1 });
    expect((await latest()).effect.status).toBe("pending");
    // a crash (not a clean stop, which finishes it) leaves "pending" in the DB with no tracker
    const h = await latest();
    await ctx.restartHub();
    ctx.hub.hub.store.setEffect(h.id, { ...h.effect, status: "pending" });
    expect((await latest()).effect.status).toBe("unavailable");
  });
});
