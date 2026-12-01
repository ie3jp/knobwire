import { afterEach, describe, expect, it } from "vitest";
import { setup, waitFor, type Ctx } from "./helpers.js";

let ctx: Ctx;
afterEach(async () => ctx?.close());
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("reconnection and restarts", () => {
  it("reconnects after the Hub restarts and keeps its schema", async () => {
    ctx = await setup();
    const d = ctx.device({ deviceId: "rc" });
    d.start();
    await waitFor(() => d.connected);
    await ctx.restartHub();
    await waitFor(() => d.counters.connects >= 2, 8000);
    await waitFor(() => (ctx.hub.hub.devices.telemetryOf("rc")?.stats.samples ?? 0) > 0);
    const dev = await ctx.api("/devices/rc", { token: ctx.reader });
    expect(dev.body.online).toBe(true);
    expect(dev.body.schema_hash).toBe(d.hash);
  });

  it("device keeps sampling through a Hub outage", async () => {
    ctx = await setup();
    const d = ctx.device({ deviceId: "outage", sampleHz: 200 });
    d.start();
    await waitFor(() => d.connected);
    const port = ctx.hub.devicePort;
    await ctx.hub.close();
    const before = d.samplesProduced;
    await sleep(500);
    expect(d.connected).toBe(false);
    expect(d.samplesProduced - before).toBeGreaterThanOrEqual(80);
    expect(port).toBeGreaterThan(0);
  });

  it("handles a reboot: new boot id, RAM params reset to persisted values", async () => {
    ctx = await setup();
    const d = ctx.device({ deviceId: "rb" });
    d.start();
    await waitFor(() => d.connected);
    await waitFor(() => ctx.hub.hub.devices.sessions.get("rb")?.params.gain !== undefined);
    const put = (values: object) => ctx.api("/devices/rb/params", { method: "PUT", token: ctx.writer, body: JSON.stringify({ values }) });
    await put({ gain: 3 });
    await ctx.api("/devices/rb/params/gain/persist", { method: "POST", token: ctx.writer });
    await put({ offset: 9 });
    const oldBoot = d.bootId;
    const req = await ctx.api("/devices/rb/reboot", { method: "POST", token: ctx.agent });
    expect(req.status).toBe(202);
    await ctx.api(`/approvals/${req.body.approval.id}/approve`, { method: "POST", token: ctx.admin });
    await waitFor(() => d.bootId !== oldBoot && d.connected, 5000);
    await waitFor(() => ctx.hub.hub.devices.sessions.get("rb")?.hello.boot_id === d.bootId);
    const params = (await ctx.api("/devices/rb/params", { token: ctx.reader })).body.params;
    expect(params.find((p: { id: string }) => p.id === "gain").value).toBe(3);
    expect(params.find((p: { id: string }) => p.id === "offset").value).toBe(0);
    await waitFor(() => (ctx.hub.hub.devices.telemetryOf("rb")?.stats.boots_seen ?? 0) >= 2);
    expect(ctx.hub.hub.devices.telemetryOf("rb")!.stats.missing_batches).toBe(0);
  });

  it("marks a silent device offline via heartbeat", async () => {
    ctx = await setup({ heartbeatMs: 150 });
    const d = ctx.device({ deviceId: "hb" });
    d.start();
    await waitFor(() => d.connected);
    // Freeze the device's socket: stop responding to pings by pausing the underlying stream.
    const s = ctx.hub.hub.devices.sessions.get("hb")!;
    (d as unknown as { ws: { _socket: { pause(): void } } }).ws._socket.pause();
    await waitFor(() => !ctx.hub.hub.devices.sessions.has("hb"), 3000);
    expect(s.ws.readyState).toBeGreaterThanOrEqual(2);
  });
});
