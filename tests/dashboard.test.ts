import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { setup, waitFor, type Ctx } from "./helpers.js";

type Msg = { t: string } & Record<string, any>;

function liveClient(ctx: Ctx) {
  const ws = new WebSocket(`ws://127.0.0.1:${ctx.hub.apiPort}/api/v1/live`);
  const msgs: Msg[] = [];
  let closed: { code: number; reason: string } | null = null;
  ws.on("message", (d) => msgs.push(JSON.parse(d.toString())));
  ws.on("close", (code, reason) => (closed = { code, reason: reason.toString() }));
  const open = new Promise<void>((r) => ws.once("open", () => r()));
  return {
    ws,
    msgs,
    open,
    closed: () => closed,
    send: (o: unknown) => ws.send(JSON.stringify(o)),
  };
}

let ctx: Ctx | null = null;
let tmp: string | null = null;
afterEach(async () => {
  await ctx?.close();
  ctx = null;
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = null;
});

describe("dashboard live telemetry websocket", () => {
  it("rejects a bad token with 4003", async () => {
    ctx = await setup();
    const c = liveClient(ctx);
    await c.open;
    c.send({ t: "auth", token: "plt_nope" });
    await waitFor(() => c.closed() !== null);
    expect(c.closed()!.code).toBe(4003);
  });

  it("rejects a subscription before auth", async () => {
    ctx = await setup();
    const c = liveClient(ctx);
    await c.open;
    c.send({ t: "sub", device: "mock-1" });
    await waitFor(() => c.closed() !== null);
    expect(c.closed()!.code).toBe(4003);
  });

  it("closes on malformed messages", async () => {
    ctx = await setup();
    const c = liveClient(ctx);
    await c.open;
    c.ws.send("{not json");
    await waitFor(() => c.closed() !== null);
    expect(c.closed()!.code).toBe(4000);
  });

  it("streams decimated samples and status for a subscribed device", async () => {
    ctx = await setup();
    const d = ctx.device({ sampleHz: 1000, channels: 2 });
    d.start();
    await waitFor(() => d.connected);
    const c = liveClient(ctx);
    await c.open;
    c.send({ t: "auth", token: ctx.reader });
    await waitFor(() => c.msgs.some((m) => m.t === "ready"));
    c.send({ t: "sub", device: "mock-1", metrics: ["ch.0"], max_hz: 50 });
    await waitFor(() => c.msgs.some((m) => m.t === "subscribed"));
    const t0 = Date.now();
    await new Promise((r) => setTimeout(r, 1500));
    const elapsed = (Date.now() - t0) / 1000;

    const samples = c.msgs.filter((m) => m.t === "samples");
    expect(samples.length).toBeGreaterThan(5);
    const pts: [number, number][] = samples.flatMap((m) => m.series["ch.0"] ?? []);
    // Only the requested metric is sent.
    expect(samples.every((m) => Object.keys(m.series).every((k) => k === "ch.0"))).toBe(true);
    // 50 buckets/s, each sending its min and max (device produces 1000 Hz); allow one window of slack.
    expect(pts.length).toBeLessThanOrEqual(2 * 50 * (elapsed + 0.2));
    expect(pts.length).toBeGreaterThan(20 * elapsed);
    for (let i = 1; i < pts.length; i++) expect(pts[i]![0]).toBeGreaterThan(pts[i - 1]![0]);

    const status = c.msgs.find((m) => m.t === "status");
    expect(status?.online).toBe(true);
    expect(status?.params.gain).toBeDefined();
    c.ws.close();
  });

  it("sends the last bucket of a metric that stopped (review 2026-11-28 #14)", async () => {
    ctx = await setup();
    const d = ctx.device({ sampleHz: 100, channels: 1 });
    d.start();
    await waitFor(() => d.connected);
    const c = liveClient(ctx);
    await c.open;
    c.send({ t: "auth", token: ctx.reader });
    await waitFor(() => c.msgs.some((m) => m.t === "ready"));
    c.send({ t: "sub", device: "mock-1", metrics: ["ch.0"], max_hz: 0.4 }); // 2.5 s buckets
    await waitFor(() => c.msgs.some((m) => m.t === "subscribed"));
    await new Promise((r) => setTimeout(r, 3300)); // first bucket closed by a sample, second still open
    await d.stop(); // no later sample will close the second bucket
    await new Promise((r) => setTimeout(r, 700));
    const ts = c.msgs.filter((m) => m.t === "samples").flatMap((m) => (m.series["ch.0"] ?? []).map((p: [number, number]) => p[0]));
    expect(Math.max(...ts) - Math.min(...ts)).toBeGreaterThanOrEqual(2.5e6); // points from the second bucket arrived
    c.ws.close();
  });

  it("reports unknown devices without closing", async () => {
    ctx = await setup();
    const c = liveClient(ctx);
    await c.open;
    c.send({ t: "auth", token: ctx.reader });
    await waitFor(() => c.msgs.some((m) => m.t === "ready"));
    c.send({ t: "sub", device: "ghost" });
    await waitFor(() => c.msgs.some((m) => m.t === "error"));
    expect(c.msgs.find((m) => m.t === "error")?.code).toBe("unknown_device");
    expect(c.closed()).toBeNull();
    c.ws.close();
  });

  it("starts streaming when a registered device connects after the subscription", async () => {
    ctx = await setup();
    const c = liveClient(ctx);
    await c.open;
    c.send({ t: "auth", token: ctx.reader });
    await waitFor(() => c.msgs.some((m) => m.t === "ready"));
    const d = ctx.device({ sampleHz: 200 });
    c.send({ t: "sub", device: "mock-1" });
    await waitFor(() => c.msgs.some((m) => m.t === "subscribed"));
    d.start();
    await waitFor(() => c.msgs.some((m) => m.t === "samples"), 5000);
    c.ws.close();
  });
});

describe("dashboard static files and whoami", () => {
  it("serves the SPA without shadowing the API", async () => {
    tmp = mkdtempSync(join(tmpdir(), "knobwire-dash-"));
    mkdirSync(join(tmp, "assets"));
    writeFileSync(join(tmp, "index.html"), "<!doctype html><title>Knobwire</title>");
    writeFileSync(join(tmp, "assets", "app.js"), "console.log(1)");
    ctx = await setup({ dashboardDir: tmp });
    const base = `http://127.0.0.1:${ctx.hub.apiPort}`;

    const root = await fetch(`${base}/`);
    expect(root.status).toBe(200);
    expect(await root.text()).toContain("Knobwire");
    const js = await fetch(`${base}/assets/app.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("javascript");

    const api = await fetch(`${base}/api/v1/devices`);
    expect(api.status).toBe(401);
    const traversal = await fetch(`${base}/..%2f..%2fetc%2fpasswd`);
    expect(await traversal.text()).not.toContain("root:");
  });

  it("does not serve a dashboard when disabled", async () => {
    ctx = await setup({ dashboardDir: false });
    const r = await fetch(`http://127.0.0.1:${ctx.hub.apiPort}/`);
    expect(r.status).toBe(404);
  });

  it("whoami returns the token's name and scopes", async () => {
    ctx = await setup();
    const r = await ctx.api("/whoami", { token: ctx.writer });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ id: expect.any(String), name: "writer", scopes: ["read", "write"] });
  });
});
