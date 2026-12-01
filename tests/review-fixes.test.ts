/** Regression tests for the 2026-11-26 code review findings (H1–H3, M1–M5, L1–L2). */
import { statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { assertAgentToken, createMcpServer, HubClient } from "@knobwire/mcp";
import { run } from "@knobwire/cli";
import { setup, waitFor, type Ctx } from "./helpers.js";

let ctx: Ctx;
afterEach(async () => ctx?.close());

async function online(id = "p", o: Parameters<Ctx["device"]>[0] = {}) {
  ctx = await setup();
  const d = ctx.device({ deviceId: id, ...o });
  d.start();
  await waitFor(() => d.connected && ctx.hub.hub.devices.sessions.get(id)?.params.gain !== undefined);
  return d;
}
const put = (body: unknown, token = ctx.agent) => ctx.api("/devices/p/params", { method: "PUT", token, body: JSON.stringify(body) });

describe("review fixes", () => {
  it("H2: deleting a device closes its session, so a re-added id needs the new secret; admin ops are audited", async () => {
    const d = await online();
    expect((await ctx.api("/admin/devices/p", { method: "DELETE" })).status).toBe(200);
    await waitFor(() => !d.connected);
    expect(ctx.hub.hub.devices.sessions.has("p")).toBe(false);
    const add = await ctx.api("/admin/devices", { method: "POST", body: JSON.stringify({ id: "p" }) });
    expect(add.status).toBe(201);
    await new Promise((r) => setTimeout(r, 300));
    expect(d.connected).toBe(false); // old secret no longer accepted
    expect((await put({ values: { gain: 3 } })).body.error.code).toBe("device_offline");
    const t = await ctx.api("/admin/tokens", { method: "POST", body: JSON.stringify({ name: "x", scopes: ["read"] }) });
    await ctx.api(`/admin/tokens/${t.body.id}`, { method: "DELETE" });
    const ops = (await ctx.api("/audit?limit=20")).body.audit.map((a: { op: string }) => a.op);
    expect(ops).toEqual(expect.arrayContaining(["admin.device_remove", "admin.device_add", "admin.token_create", "admin.token_revoke"]));
  });

  it("L2: revoking a token closes its live dashboard connections", async () => {
    ctx = await setup();
    const t = await ctx.api("/admin/tokens", { method: "POST", body: JSON.stringify({ name: "viewer", scopes: ["read"] }) });
    const ws = new WebSocket(`ws://127.0.0.1:${ctx.hub.apiPort}/api/v1/live`);
    const msgs: { t: string }[] = [];
    let closed = 0;
    ws.on("message", (b) => msgs.push(JSON.parse(b.toString())));
    ws.on("close", (code) => (closed = code));
    await new Promise((r) => ws.once("open", r));
    ws.send(JSON.stringify({ t: "auth", token: t.body.token }));
    await waitFor(() => msgs.some((m) => m.t === "ready"));
    await ctx.api(`/admin/tokens/${t.body.id}`, { method: "DELETE" });
    await waitFor(() => closed !== 0);
    expect(closed).toBe(4003);
  });

  it("D22: an admin may approve its own request (one-person setup); non-admins never can", async () => {
    await online();
    const req = await ctx.api("/devices/p/actions/calibrate", { method: "POST", token: ctx.admin, body: "{}" });
    expect(req.status).toBe(202);
    expect((await ctx.api(`/approvals/${req.body.approval.id}/approve`, { method: "POST", token: ctx.agent })).status).toBe(403);
    const r = await ctx.api(`/approvals/${req.body.approval.id}/approve`, { method: "POST", token: ctx.admin });
    expect(r.status).toBe(200);
  });

  it("M1: an approval whose execution fails is marked failed, not approved", async () => {
    const d = await online();
    const r = await put({ values: { "motor.limit": 25 } });
    await d.stop();
    await waitFor(() => !ctx.hub.hub.devices.sessions.has("p"));
    const ap = await ctx.api(`/approvals/${r.body.approval.id}/approve`, { method: "POST" });
    expect(ap.body.error.code).toBe("device_offline");
    const a = (await ctx.api("/approvals")).body.approvals.find((x: { id: string }) => x.id === r.body.approval.id);
    expect(a.status).toBe("failed");
    expect(a.error.code).toBe("device_offline");
    expect((await ctx.api(`/approvals/${a.id}/approve`, { method: "POST" })).status).toBe(409);
  });

  it("M3: reverting a safety.confirm param needs approval", async () => {
    const d = await online();
    const rv = await ctx.api("/devices/p/params/motor.limit/revert", { method: "POST", token: ctx.agent });
    expect(rv.status).toBe(202);
    expect(rv.body.approval.kind).toBe("param.revert");
    d.values["motor.limit"] = 15; // will be reverted to the default on approval
    expect((await ctx.api(`/approvals/${rv.body.approval.id}/approve`, { method: "POST" })).status).toBe(200);
    expect(d.values["motor.limit"]).toBe(20);
  });

  it("M4: concurrent captures are limited per device", async () => {
    await online();
    const codes: number[] = [];
    for (let i = 0; i < 6; i++)
      codes.push((await ctx.api("/devices/p/captures", { method: "POST", token: ctx.agent, body: JSON.stringify({ duration_ms: 3_600_000 }) })).status);
    expect(codes.filter((c) => c === 201)).toHaveLength(4);
    expect(codes.at(-1)).toBe(409);
  });

  it("M5: a param change during a capture is recorded and flagged by compare", async () => {
    await online();
    const a = (await ctx.api("/devices/p/captures", { method: "POST", token: ctx.agent, body: JSON.stringify({ duration_ms: 400 }) })).body;
    const b = (await ctx.api("/devices/p/captures", { method: "POST", token: ctx.agent, body: JSON.stringify({ duration_ms: 400 }) })).body;
    expect((await put({ values: { gain: 2 } })).status).toBe(200);
    await waitFor(async () => (await ctx.api(`/captures/${b.id}`)).body.status === "done", 3000);
    const meta = (await ctx.api(`/captures/${b.id}`)).body;
    expect(meta.meta.params_changed).toEqual(["gain"]);
    const cmp = (await ctx.api(`/captures/compare?a=${a.id}&b=${b.id}`)).body;
    expect(cmp.warnings.join(" ")).toMatch(/params changed during capture/);
  });

  it("H3 (Hub side): a lost response is reported as sent, and the value is read back", async () => {
    const d = await online("p", { faults: { dropResponsesFor: ["param.set"] } });
    const r = await put({ values: { gain: 4, freq_hz: 3 } });
    expect(r.status).toBe(200); // verified with param.get after the timeout
    expect(r.body.results.gain).toMatchObject({ status: "applied", verified_after_timeout: true, value: 4 });
    expect(d.values.gain).toBe(4);
    // no response and no read-back either: the outcome is unknown ("sent"), later params are not sent
    d.faults.dropResponsesFor = ["param.set", "param.get"];
    const r2 = await put({ values: { gain: 5, freq_hz: 3 } });
    expect(r2.status).toBe(504);
    expect(r2.body.error.details.results.gain.status).toBe("sent");
    expect(r2.body.error.details.results.freq_hz.status).toBe("not_sent");
  }, 15_000);

  it("H1: the MCP server refuses an admin token; read-only scopes get no write tools", async () => {
    ctx = await setup();
    const url = `http://127.0.0.1:${ctx.hub.apiPort}`;
    await expect(assertAgentToken(new HubClient(url, ctx.admin, "mcp"))).rejects.toThrow(/admin scope/);
    const me = await assertAgentToken(new HubClient(url, ctx.reader, "mcp"));
    const server = createMcpServer(new HubClient(url, ctx.reader, "mcp"), { scopes: me.scopes });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(b);
    const names = (await client.listTools()).tools.map((t) => t.name);
    await client.close();
    expect(names).not.toEqual(expect.arrayContaining(["set_params"]));
    for (const w of ["set_params", "invoke_action", "start_capture", "stop_capture"]) expect(names).not.toContain(w);
    expect(names).toContain("get_params");
  });

  it("H1: CLI approve needs an interactive confirmation", async () => {
    await online();
    const req = await ctx.api("/devices/p/actions/calibrate", { method: "POST", token: ctx.agent, body: "{}" });
    const aid = req.body.approval.id as string;
    const env = { KNOBWIRE_TOKEN: ctx.admin, KNOBWIRE_API_URL: `http://127.0.0.1:${ctx.hub.apiPort}` };
    const err: string[] = [];
    expect(await run(["approve", aid], { out: () => {}, err: (s) => err.push(s) }, env)).toBe(2);
    expect(err.join()).toMatch(/interactive terminal/);
    expect(await run(["approve", aid], { out: () => {}, err: () => {}, confirm: async () => false }, env)).toBe(1);
    const prompts: string[] = [];
    const out: string[] = [];
    const io = { out: (s: string) => out.push(s), err: () => {}, confirm: async (p: string, e: string) => (prompts.push(p), e === aid) };
    expect(await run(["approve", aid], io, env)).toBe(0);
    expect(out.join("\n")).toMatch(/action.invoke calibrate on p .*requested by agent/);
  });

  it("L1: the database file is private (0600)", async () => {
    ctx = await setup();
    expect(statSync(join(ctx.dir, "hub.db")).mode & 0o777).toBe(0o600);
  });
});

describe("review 2026-11-28", () => {
  it("#1: approving the same approval twice at once runs the action once; reject during execution is refused", async () => {
    let runs = 0;
    ctx = await setup();
    const d = ctx.device({
      deviceId: "p",
      actions: {
        calibrate: async () => {
          runs++;
          await new Promise((r) => setTimeout(r, 200));
          return { calibrated: true };
        },
      },
    });
    d.start();
    await waitFor(() => d.connected && ctx.hub.hub.devices.sessions.get("p")?.params.gain !== undefined);
    const req = await ctx.api("/devices/p/actions/calibrate", { method: "POST", token: ctx.agent, body: "{}" });
    expect(req.status).toBe(202);
    const id = req.body.approval.id;
    const [a, b, c] = await Promise.all([
      ctx.api(`/approvals/${id}/approve`, { method: "POST" }),
      ctx.api(`/approvals/${id}/approve`, { method: "POST" }),
      ctx.api(`/approvals/${id}/reject`, { method: "POST" }),
    ]);
    expect([a.status, b.status, c.status].sort()).toEqual([200, 409, 409]);
    expect(runs).toBe(1);
    const st = (await ctx.api("/approvals")).body.approvals.find((x: { id: string }) => x.id === id);
    expect(st.status).toBe("approved");
  });

  it("#3: a set that fails part-way does not undo another client's change made in between", async () => {
    const d = await online("p", { faults: { responseDelayMs: 80, rejectParams: ["offset"] } });
    const a = put({ values: { gain: 2, offset: 5 } }); // gain applied, offset refused, gain put back
    await new Promise((r) => setTimeout(r, 20));
    const b = put({ values: { gain: 3 } }, ctx.writer); // arrives while A is in flight
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.status).toBeGreaterThanOrEqual(400);
    expect(ra.body.error.details.results.gain.status).toBe("rolled_back");
    expect(rb.status).toBe(200);
    expect(d.values.gain).toBe(3); // B ran after A finished, so A's put-back did not erase it
  });

  it("#4: a put-back whose answer is lost is read back, not reported as applied", async () => {
    const d = await online("p", { faults: { rejectParams: ["offset"] } });
    // the put-back of gain (3rd param.set) reaches the device but its answer is lost
    let sets = 0;
    const dev = d as unknown as { handleRequest: (r: { m: string }) => Promise<void> };
    const send = dev.handleRequest.bind(d);
    dev.handleRequest = async (r) => {
      if (r.m === "param.set") sets++;
      d.faults.dropResponsesFor = r.m === "param.set" && sets === 3 ? ["param.set"] : [];
      return send(r);
    };
    const r = await put({ values: { gain: 2, offset: 5 } });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(d.values.gain).toBe(1); // the device did put it back
    expect(r.body.error.details.results.gain.status).toBe("rolled_back");
    expect(r.body.error.details.results.gain.verified_after_timeout).toBe(true);
    expect(r.body.error.details.applied.gain).toBeUndefined();
  });

  it("#15: a set edited from a value that changed meanwhile is refused with param_conflict", async () => {
    const d = await online();
    expect((await put({ values: { gain: 3 } }, ctx.writer)).status).toBe(200); // someone else: 1 -> 3
    const r = await put({ values: { gain: 2, offset: 4 }, expect: { gain: 1, offset: 0 } }); // edited from 1
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("param_conflict");
    expect(r.body.error.details.stale).toEqual({ gain: { expected: 1, current: 3 } });
    expect(d.values.gain).toBe(3);
    expect(d.values.offset).toBe(0); // nothing sent
    const ok = await put({ values: { gain: 2 }, expect: { gain: 3 } }); // re-based: deliberate overwrite
    expect(ok.status).toBe(200);
    expect(d.values.gain).toBe(2);
  });
});
