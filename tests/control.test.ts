import { afterEach, describe, expect, it } from "vitest";
import { setup, waitFor, type Ctx } from "./helpers.js";

let ctx: Ctx;
afterEach(async () => ctx?.close());

async function online(id = "ctl", o = {}) {
  ctx = await setup();
  const d = ctx.device({ deviceId: id, ...o });
  d.start();
  await waitFor(() => d.connected);
  await waitFor(() => ctx.hub.hub.devices.sessions.get(id)?.schema !== null && ctx.hub.hub.devices.sessions.get(id)?.params.gain !== undefined);
  return d;
}

describe("runtime params", () => {
  it("sets a param, records previous value and changes telemetry", async () => {
    const d = await online();
    const r = await ctx.api("/devices/ctl/params", { method: "PUT", token: ctx.writer, via: "mcp", body: JSON.stringify({ values: { gain: 0, offset: 5 } }) });
    expect(r.status).toBe(200);
    expect(r.body.applied.gain).toEqual({ prev: 1, value: 0 });
    expect(d.values.gain).toBe(0);
    const params = await ctx.api("/devices/ctl/params", { token: ctx.reader });
    expect(params.body.params.find((p: { id: string }) => p.id === "offset").value).toBe(5);
    const hist = await ctx.api("/devices/ctl/history", { token: ctx.reader });
    expect(hist.body.history[0]).toMatchObject({ param_id: "offset", prev: 0, next: 5, actor: "writer", via: "mcp", ok: true });
    // gain=0, offset=5 -> every new sample is exactly 5
    await new Promise((r) => setTimeout(r, 200));
    const m = await ctx.api("/devices/ctl/metrics?ids=ch.0&limit=3", { token: ctx.reader });
    expect(m.body.series["ch.0"].map((s: { v: number }) => s.v)).toEqual([5, 5, 5]);
  });

  it("rejects out-of-range, wrong type, unknown and read-only params before reaching the device", async () => {
    await online();
    const put = (values: object) => ctx.api("/devices/ctl/params", { method: "PUT", token: ctx.writer, body: JSON.stringify({ values }) });
    expect((await put({ gain: 11 })).body.error.code).toBe("out_of_range");
    expect((await put({ gain: "1" })).body.error.code).toBe("invalid_type");
    expect((await put({ mode: "triangle" })).body.error.code).toBe("out_of_range");
    expect((await put({ nope: 1 })).status).toBe(404);
    expect((await put({ "fw.build": "x" })).body.error.code).toBe("read_only");
    // all-or-nothing validation: nothing applied when one value is invalid
    expect((await put({ offset: 1, gain: 99 })).status).toBe(400);
    expect(ctx.hub.hub.devices.sessions.get("ctl")!.params.offset).toBe(0);
  });

  it("device-side validation is authoritative even if the Hub is bypassed", async () => {
    await online();
    const s = ctx.hub.hub.devices.sessions.get("ctl")!;
    await expect(s.call("param.set", { id: "gain", v: 1000 }, 1000)).rejects.toMatchObject({ code: "out_of_range" });
  });

  it("persists and reverts", async () => {
    const d = await online();
    const put = (values: object) => ctx.api("/devices/ctl/params", { method: "PUT", token: ctx.writer, body: JSON.stringify({ values }) });
    await put({ gain: 2 });
    expect((await ctx.api("/devices/ctl/params/gain/persist", { method: "POST", token: ctx.writer })).body.value).toBe(2);
    await put({ gain: 7 });
    const rv = await ctx.api("/devices/ctl/params/gain/revert", { method: "POST", token: ctx.writer });
    expect(rv.body).toMatchObject({ prev: 7, value: 2 });
    expect(d.values.gain).toBe(2);
    expect((await ctx.api("/devices/ctl/params/enabled/persist", { method: "POST", token: ctx.writer })).body.error.code).toBe("unsupported");
  });

  it("rolls back a change from history", async () => {
    const d = await online();
    await ctx.api("/devices/ctl/params", { method: "PUT", token: ctx.writer, body: JSON.stringify({ values: { gain: 4 } }) });
    const h = (await ctx.api("/devices/ctl/history", { token: ctx.reader })).body.history[0];
    const rb = await ctx.api(`/devices/ctl/history/${h.id}/rollback`, { method: "POST", token: ctx.writer });
    expect(rb.status).toBe(200);
    expect(d.values.gain).toBe(1);
  });

  it("enforces scopes", async () => {
    await online();
    const r = await ctx.api("/devices/ctl/params", { method: "PUT", token: ctx.reader, body: JSON.stringify({ values: { gain: 2 } }) });
    expect(r.status).toBe(403);
    expect((await ctx.api("/devices/ctl/actions/ping", { method: "POST", token: ctx.writer })).status).toBe(403);
    expect((await ctx.api("/audit", { token: ctx.agent })).status).toBe(403);
    expect((await ctx.api("/devices", { token: "plt_wrong" })).status).toBe(401);
  });

  it("times out when the device does not answer", async () => {
    await online("slow", { faults: { ignoreRequests: true } });
    const t0 = Date.now();
    const r = await ctx.api("/devices/slow/params", { method: "PUT", token: ctx.writer, body: JSON.stringify({ values: { gain: 2 } }) });
    expect(r.status).toBe(504);
    expect(Date.now() - t0).toBeLessThan(2500);
    const hist = await ctx.api("/devices/slow/history", { token: ctx.reader });
    expect(hist.body.history[0]).toMatchObject({ ok: false, error: "device_timeout" });
  });

  it("returns 503 for an offline device", async () => {
    const d = await online();
    await d.stop();
    await waitFor(() => !ctx.hub.hub.devices.sessions.has("ctl"));
    expect((await ctx.api("/devices/ctl/params", { method: "PUT", token: ctx.writer, body: JSON.stringify({ values: { gain: 2 } }) })).status).toBe(503);
    expect((await ctx.api("/devices/ctl", { token: ctx.reader })).body.online).toBe(false);
  });
});

describe("actions and approvals", () => {
  it("invokes safe actions and reports device-side failures", async () => {
    await online();
    const ok = await ctx.api("/devices/ctl/actions/ping", { method: "POST", token: ctx.agent, body: "{}" });
    expect(ok.status).toBe(200);
    expect(ok.body.result.pong).toBe(true);
    const fail = await ctx.api("/devices/ctl/actions/fail", { method: "POST", token: ctx.agent, body: "{}" });
    expect(fail.status).toBe(502);
    expect(fail.body.error.code).toBe("device_precondition_failed");
    const badArg = await ctx.api("/devices/ctl/actions/sleep", { method: "POST", token: ctx.agent, body: JSON.stringify({ args: { ms: -1 } }) });
    expect(badArg.body.error.code).toBe("out_of_range");
    const extra = await ctx.api("/devices/ctl/actions/ping", { method: "POST", token: ctx.agent, body: JSON.stringify({ args: { x: 1 } }) });
    expect(extra.body.error.code).toBe("invalid_args");
  });

  it("runs a confirm-action at once for an admin in the Dashboard, but not for other clients", async () => {
    await online();
    const dash = await ctx.api("/devices/ctl/actions/calibrate", { method: "POST", token: ctx.admin, via: "dashboard", body: "{}" });
    expect(dash.status).toBe(200);
    expect(dash.body.result.calibrated).toBe(true);
    // the same admin token from the CLI or API, or a non-admin token claiming to be the Dashboard, still waits
    for (const [token, via] of [[ctx.admin, "cli"], [ctx.admin, undefined], [ctx.agent, "dashboard"]] as const) {
      const r = await ctx.api("/devices/ctl/actions/calibrate", { method: "POST", token, via, body: "{}" });
      expect(r.status, `${via}`).toBe(202);
      await ctx.api(`/approvals/${r.body.approval.id}/reject`, { method: "POST", token: ctx.admin });
    }
  });

  it("requires a different, admin token to approve confirm-actions and safety params", async () => {
    const d = await online();
    const req = await ctx.api("/devices/ctl/actions/calibrate", { method: "POST", token: ctx.agent, via: "mcp", body: "{}" });
    expect(req.status).toBe(202);
    const id = req.body.approval.id;
    // the requester cannot approve (no admin scope)
    expect((await ctx.api(`/approvals/${id}/approve`, { method: "POST", token: ctx.agent })).status).toBe(403);
    const ok = await ctx.api(`/approvals/${id}/approve`, { method: "POST", token: ctx.admin, via: "dashboard" });
    expect(ok.status).toBe(200);
    expect(ok.body.result.result.calibrated).toBe(true);
    expect((await ctx.api(`/approvals/${id}/approve`, { method: "POST", token: ctx.admin })).status).toBe(409);

    const p = await ctx.api("/devices/ctl/params", { method: "PUT", token: ctx.writer, body: JSON.stringify({ values: { "motor.limit": 25 } }) });
    expect(p.status).toBe(202);
    expect(d.values["motor.limit"]).toBe(20);
    const big = await ctx.api("/devices/ctl/params", { method: "PUT", token: ctx.writer, body: JSON.stringify({ values: { "motor.limit": 90 } }) });
    expect(big.body.error.message).toMatch(/max_step/);
    await ctx.api(`/approvals/${p.body.approval.id}/reject`, { method: "POST", token: ctx.admin });
    expect(d.values["motor.limit"]).toBe(20);
  });

  // D22: an admin approving its own request is allowed (see review-fixes.test.ts).
});
