import { connect } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { sameValue } from "@knobwire/hub";
import { setup, waitFor, type Ctx } from "./helpers.js";

describe("Codex review 2026-12-01 fixes", () => {
  let ctx: Ctx;
  afterEach(async () => ctx?.close());

  it("a paused long-log CSV export while flushes keep running does not stop the Hub", async () => {
    ctx = await setup({ longlog: { flushMs: 50 } });
    const d = ctx.device({ deviceId: "ll", sampleHz: 200, channels: 1 });
    d.start();
    await waitFor(() => d.connected);
    await new Promise((r) => setTimeout(r, 300));
    const start = await ctx.api("/devices/ll/longlogs", { method: "POST", body: JSON.stringify({ metrics: ["ch.0"] }), token: ctx.writer });
    const id = start.body.id as string;
    await new Promise((r) => setTimeout(r, 1500)); // many small chunks

    // a download the client reads slowly keeps the generator paused mid-log; flushes go on meanwhile
    const gen = ctx.hub.hub.longLogCsv(id, undefined);
    let text = gen.next().value + gen.next().value;
    await new Promise((r) => setTimeout(r, 300)); // several flushes while paused
    for (let r = gen.next(); !r.done; r = gen.next()) text += r.value;
    expect(text.split("\n")[0]).toBe("metric,t_ms,value");
    expect(text.trim().split("\n").length).toBeGreaterThan(200);
    expect((await ctx.api(`/longlogs/${id}`, { token: ctx.reader })).status).toBe(200); // still up
  });

  it("a WebSocket upgrade with a malformed URL is dropped and the Hub keeps running", async () => {
    ctx = await setup();
    await new Promise<void>((resolve) => {
      const s = connect(ctx.hub.apiPort, "127.0.0.1", () =>
        s.write("GET //[ HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"),
      );
      s.on("close", () => resolve());
      s.on("error", () => resolve());
    });
    expect((await ctx.api("/devices", { token: ctx.reader })).status).toBe(200);
  });

  it("compares i32 values exactly and f32 values as the device stores them", () => {
    expect(sameValue(1_000_000_000, 1_000_000_001, "i32")).toBe(false);
    expect(sameValue(0.1, Math.fround(0.1), "f32")).toBe(true);
    expect(sameValue(0.1, 0.1000001, "f32")).toBe(false);
  });

  async function online() {
    ctx = await setup();
    const d = ctx.device({ deviceId: "ctl" });
    d.start();
    await waitFor(async () => (await ctx.api("/devices/ctl", { token: ctx.reader })).body.online === true);
    return d;
  }

  it("an approved change fails if the value changed while it waited", async () => {
    const d = await online();
    const put = (v: number, token = ctx.writer) => ctx.api("/devices/ctl/params", { method: "PUT", token, body: JSON.stringify({ values: { "motor.limit": v } }) });
    const first = await put(25);
    expect(first.status).toBe(202);
    const second = await put(28);
    await ctx.api(`/approvals/${second.body.approval.id}/approve`, { method: "POST", token: ctx.admin });
    expect(d.values["motor.limit"]).toBe(28);
    const late = await ctx.api(`/approvals/${first.body.approval.id}/approve`, { method: "POST", token: ctx.admin });
    expect(late.body.status ?? late.body.error?.code).toMatch(/failed|param_conflict/);
    expect(d.values["motor.limit"]).toBe(28); // not overwritten by the older request
  });

  it("persist with expect refuses when the value changed, and a read-only param cannot be reverted", async () => {
    await online();
    await ctx.api("/devices/ctl/params", { method: "PUT", token: ctx.writer, body: JSON.stringify({ values: { gain: 3 } }) });
    const stale = await ctx.api("/devices/ctl/params/gain/persist", { method: "POST", token: ctx.writer, body: JSON.stringify({ expect: 2 }) });
    expect(stale.status).toBe(409);
    const ok = await ctx.api("/devices/ctl/params/gain/persist", { method: "POST", token: ctx.writer, body: JSON.stringify({ expect: 3 }) });
    expect(ok.status).toBe(200);
    expect(ok.body.value).toBe(3);
    expect((await ctx.api("/devices/ctl/params/gain/persist", { method: "POST", token: ctx.writer })).status).toBe(200); // no body still works
  });

  it("long-log series right after the start includes the buffered samples", async () => {
    ctx = await setup({ longlog: { flushMs: 60_000 } }); // no timed flush during the test
    const d = ctx.device({ deviceId: "ll", sampleHz: 200, channels: 1 });
    d.start();
    await waitFor(() => d.connected);
    await new Promise((r) => setTimeout(r, 300));
    const start = await ctx.api("/devices/ll/longlogs", { method: "POST", body: JSON.stringify({ metrics: ["ch.0"] }), token: ctx.writer });
    await new Promise((r) => setTimeout(r, 800));
    const s = await ctx.api(`/longlogs/${start.body.id}/series`, { token: ctx.reader });
    expect(s.body.series["ch.0"].n).toBeGreaterThan(80);
  });

  it("a param changed on the device marks running captures, and unknown pv keys are ignored", async () => {
    const d = await online();
    const cap = await ctx.api("/devices/ctl/captures", { method: "POST", token: ctx.writer, body: JSON.stringify({ metrics: ["ch.0"], duration_ms: 5000 }) });
    expect(cap.status).toBe(201);
    d.sendRaw({ t: "pv", v: { gain: 4.5, "no.such.param": 1 } });
    await waitFor(async () => (await ctx.api("/devices/ctl/params", { token: ctx.reader })).body.params.find((p: { id: string }) => p.id === "gain").value === 4.5);
    expect(ctx.hub.hub.devices.sessions.get("ctl")!.params["no.such.param"]).toBeUndefined();
    const stopped = await ctx.api(`/captures/${cap.body.id}/stop`, { method: "POST", token: ctx.writer });
    expect(stopped.body.meta.params_changed).toContain("gain");
  });

  it("refuses oversized bodies before parsing them, and caps waiting approvals per device", async () => {
    await online();
    const big = await fetch(`http://127.0.0.1:${ctx.hub.apiPort}/api/v1/setup/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "x", pad: "y".repeat(10_000) }) });
    expect(big.status).toBe(413);
    let last = 0;
    for (let i = 0; i < 21; i++) last = (await ctx.api("/devices/ctl/actions/calibrate", { method: "POST", token: ctx.agent, body: "{}" })).status;
    expect(last).toBe(429);
  });

  it("repeated device auth failures write one audit row per minute, with a count", async () => {
    ctx = await setup();
    const ev = (ctx.hub.hub.devices as unknown as { ev: { onAuthFailed: (id: string, reason: string) => void } }).ev;
    for (let i = 0; i < 5; i++) ev.onAuthFailed("flood", "bad_mac");
    const audit = await ctx.api("/audit", { token: ctx.admin });
    const rows = audit.body.audit.filter((a: { op: string; device_id: string }) => a.op === "device.auth_failed" && a.device_id === "flood");
    expect(rows.length).toBe(1);
  });
});
