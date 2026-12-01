import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { setup, waitFor, type Ctx } from "./helpers.js";

let ctx: Ctx;
afterEach(async () => ctx?.close());

describe("device connection and authentication", () => {
  it("registers, authenticates and publishes its schema", async () => {
    ctx = await setup();
    const d = ctx.device({ deviceId: "mock-a" });
    d.start();
    await waitFor(() => d.connected);
    await waitFor(() => ctx.hub.hub.store.getDevice("mock-a")?.schema_hash === d.hash);
    const list = await ctx.api("/devices", { token: ctx.reader });
    expect(list.status).toBe(200);
    expect(list.body.devices).toEqual([expect.objectContaining({ id: "mock-a", online: true, fw: "mock-0.1.0" })]);
    const schema = await ctx.api("/devices/mock-a/schema", { token: ctx.reader });
    expect(schema.body.hash).toBe(d.hash);
    expect(schema.body.schema.metrics.map((m: { id: string }) => m.id)).toContain("ch.0");
  });

  it("rejects a wrong secret and an unregistered device, and audits it", async () => {
    ctx = await setup();
    const bad = ctx.device({ deviceId: "mock-bad", faults: { badSecret: true } });
    const unknown = ctx.device({ deviceId: "mock-unknown", secret: "22".repeat(32) });
    bad.start();
    unknown.start();
    await waitFor(() => bad.counters.authRejected > 0 && unknown.counters.authRejected > 0);
    expect(bad.connected || unknown.connected).toBe(false);
    expect(ctx.hub.hub.devices.sessions.size).toBe(0);
    const audit = await ctx.api("/audit");
    expect(audit.body.audit.filter((a: { op: string }) => a.op === "device.auth_failed").length).toBeGreaterThanOrEqual(2);
  });

  it("closes connections that never finish the handshake", async () => {
    ctx = await setup({ handshakeTimeoutMs: 200 });
    const ws = new WebSocket(`ws://127.0.0.1:${ctx.hub.devicePort}/device/v1`);
    const code = await new Promise<number>((r) => ws.on("close", (c) => r(c)));
    expect(code).toBe(4008);
  });

  it("rejects an unsupported protocol version and garbage before auth", async () => {
    ctx = await setup();
    const tryHello = (payload: string) =>
      new Promise<number>((r) => {
        const ws = new WebSocket(`ws://127.0.0.1:${ctx.hub.devicePort}/device/v1`);
        ws.on("open", () => ws.send(payload));
        ws.on("close", (c) => r(c));
      });
    expect(await tryHello(JSON.stringify({ t: "hello", proto: [99], device_id: "x", boot_id: "abcdabcd", fw: "", sdk: "" }))).toBe(4001);
    expect(await tryHello("not json")).toBe(4000);
  });

  it("replaces an older connection of the same device", async () => {
    ctx = await setup();
    const d = ctx.device({ deviceId: "mock-dup" });
    d.start();
    await waitFor(() => d.connected);
    const first = ctx.hub.hub.devices.sessions.get("mock-dup")!;
    const twin = ctx.device({ deviceId: "mock-dup", secret: ctx.hub.hub.store.deviceSecret("mock-dup")! });
    twin.start();
    await waitFor(() => twin.connected && ctx.hub.hub.devices.sessions.get("mock-dup") !== first);
    expect(ctx.hub.hub.devices.sessions.size).toBe(1);
  });
});
