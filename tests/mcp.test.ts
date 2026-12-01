import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer, HubClient } from "@knobwire/mcp";
import { setup, waitFor, type Ctx } from "./helpers.js";

let ctx: Ctx;
let client: Client;
afterEach(async () => {
  await client?.close();
  await ctx?.close();
});

async function connect(token: string) {
  const server = createMcpServer(new HubClient(`http://127.0.0.1:${ctx.hub.apiPort}`, token, "mcp"));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
    const text = r.content[0]!.text;
    const json = text.slice(text.indexOf("{") >= 0 && !r.isError ? text.indexOf("{") : 0);
    return { isError: !!r.isError, text, data: r.isError ? null : JSON.parse(json) };
  };
  return call;
}

describe("MCP server", () => {
  it("exposes the 14 tools with read-only hints", async () => {
    ctx = await setup();
    await connect(ctx.agent);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["analyze_capture", "compare_captures", "get_capture", "get_changes", "get_device_info", "get_logs", "get_metrics", "get_params", "get_schema", "invoke_action", "list_devices", "set_params", "start_capture", "stop_capture"],
    );
    expect(tools.find((t) => t.name === "get_schema")!.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "set_params")!.annotations?.destructiveHint).toBe(true);
  });

  it("runs discover → capture → analyze → change → re-capture → compare → restore", async () => {
    ctx = await setup();
    const d = ctx.device({ deviceId: "agent-dev", sampleHz: 200, channels: 1 });
    d.start();
    await waitFor(() => d.connected && ctx.hub.hub.devices.sessions.get("agent-dev")?.params.gain !== undefined);
    const call = await connect(ctx.agent);

    const devs = await call("list_devices");
    expect(devs.data.devices[0]).toMatchObject({ id: "agent-dev", online: true });
    const schema = await call("get_schema", { device: "agent-dev" });
    expect(schema.data.schema.params.find((p: { id: string }) => p.id === "gain").max).toBe(10);

    // 20 Hz signal so a 500 ms capture covers whole periods (comparable std).
    await call("set_params", { device: "agent-dev", values: { freq_hz: 20 } });
    const capture = async (label: string) => {
      const s = await call("start_capture", { device: "agent-dev", metrics: ["ch.0"], duration_ms: 500, label });
      await waitFor(async () => (await call("get_capture", { capture: s.data.id })).data.status === "done", 3000);
      return s.data.id as string;
    };
    const a = await capture("before");
    const an = await call("analyze_capture", { capture: a });
    expect(an.data.stats["ch.0"].std).toBeGreaterThan(0.5);

    const set = await call("set_params", { device: "agent-dev", values: { gain: 0.2 } });
    expect(set.data.applied.gain).toEqual({ prev: 1, value: 0.2 });
    const ch = await call("get_changes", { device: "agent-dev", limit: 1 });
    expect(ch.data.history[0]).toMatchObject({ param_id: "gain", via: "mcp", effect: { status: "pending" } });
    const b = await capture("after");
    const cmp = await call("compare_captures", { a, b });
    expect(cmp.data.param_changes).toEqual({ gain: { a: 1, b: 0.2 } });
    expect(cmp.data.param_changes.gain).toEqual({ a: 1, b: 0.2 });
    expect(cmp.data.metrics["ch.0"].std.ratio).toBeCloseTo(0.2, 1);

    const restore = await call("set_params", { device: "agent-dev", values: { gain: 1 } });
    expect(restore.isError).toBe(false);
    expect(d.values.gain).toBe(1);

    const series = await call("get_capture", { capture: b, include_series: true, max_points: 20 });
    expect(series.data.series["ch.0"].v.length).toBeLessThanOrEqual(20);
  });

  it("reports validation errors, approvals and missing scopes clearly", async () => {
    ctx = await setup();
    const d = ctx.device({ deviceId: "agent-dev" });
    d.start();
    await waitFor(() => d.connected && ctx.hub.hub.devices.sessions.get("agent-dev")?.params.gain !== undefined);
    const call = await connect(ctx.agent);
    const bad = await call("set_params", { device: "agent-dev", values: { gain: 50 } });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/out_of_range/);
    const appr = await call("invoke_action", { device: "agent-dev", action: "calibrate" });
    expect(appr.text).toMatch(/APPROVAL REQUIRED/);
    expect(appr.text).toMatch(/NOT executed/);

    await client.close();
    const ro = await connect(ctx.reader);
    const denied = await ro("set_params", { device: "agent-dev", values: { gain: 2 } });
    expect(denied.isError).toBe(true);
    expect(denied.text).toMatch(/forbidden/);
    expect(d.values.gain).toBe(1);
  });
});
