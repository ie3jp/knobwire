import { afterEach, describe, expect, it } from "vitest";
import { chartGroups, changeSummary, diffToRestore, splitByRange, compareWindows, whoLabel } from "../packages/dashboard/src/lib/tuning.js";
import { latestWins } from "../packages/dashboard/src/lib/order.js";
import { mergeSamples, type LiveSeries } from "../packages/dashboard/src/lib/livemerge.js";
import type { DeviceSchema, ParamDef, Scalar } from "../packages/dashboard/src/lib/types.js";
import { setup, waitFor, type Ctx } from "./helpers.js";

const series = (lo: number, hi: number, n = 20) => [Array.from({ length: n }, (_, i) => i), Array.from({ length: n }, (_, i) => lo + ((hi - lo) * i) / (n - 1))];

describe("dashboard tuning helpers", () => {
  it("groups metrics by group and unit, splits big groups, flags high-rate raw streams", () => {
    const schema: DeviceSchema = {
      params: [],
      metrics: [
        { id: "a", type: "f32", unit: "deg", group: "guide", rate_hz: 50 },
        { id: "b", type: "f32", unit: "deg", group: "guide", rate_hz: 50 },
        { id: "v", type: "f32", unit: "g", group: "guide", rate_hz: 50 },
        { id: "x", type: "f32", unit: "g", group: "raw", rate_hz: 400 },
        ...["p", "q", "r", "s", "t"].map((id) => ({ id, type: "f32", unit: "V", group: "many" })),
        { id: "solo", type: "f32" },
      ],
      actions: [],
      states: [],
    };
    const g = chartGroups(schema);
    expect(g.find((x) => x.key === "guide|deg")!.metrics.map((m) => m.id)).toEqual(["a", "b"]);
    expect(g.find((x) => x.key === "guide|g")!.metrics.map((m) => m.id)).toEqual(["v"]);
    expect(g.find((x) => x.key === "raw|g")!.heavy).toBe(true);
    expect(g.find((x) => x.key === "guide|deg")!.heavy).toBe(false);
    expect(g.filter((x) => x.key.startsWith("many|V")).map((x) => x.metrics.length)).toEqual([5]);
    expect(g.find((x) => x.key === "|")!.title).toBe("solo");
  });

  it("splits metrics with far-apart value ranges but keeps overlapping ones together", () => {
    const frames = { err: series(0, 2), dx: series(-0.5, 1.5), dy: series(-1.6, -0.3), elev: series(88, 89.5) };
    expect(splitByRange(frames, ["err", "dx", "dy", "elev"])).toEqual([["dy", "dx", "err"], ["elev"]]);
    expect(splitByRange({ a: series(0, 1, 5) }, ["a"])).toBeNull(); // not enough data yet
    expect(splitByRange(frames, ["err", "missing"])).toBeNull();
  });

  it("computes the writable params to restore and a short change label", () => {
    const defs = [
      { id: "lpf", type: "f32", default: 10, value: 5 },
      { id: "tau", type: "f32", default: 0.5, value: 0.5 },
      { id: "build", type: "string", default: "x", readonly: true, value: "y" },
      { id: "new", type: "f32", default: 1, value: 2 },
    ] as (ParamDef & { value: Scalar | null })[];
    expect(diffToRestore(defs, { lpf: 10, tau: 0.5, build: "x" })).toEqual({ lpf: 10 });
    expect(changeSummary({ lpf: 5, tau: 2, m: "a", n: 1 }, { lpf: 10, tau: 2, m: "b", n: 2 }, 2)).toBe("lpf=5, m=a +1");
    expect(changeSummary({ lpf: 5 }, null)).toBe("");
  });
});

let ctx: Ctx | null = null;
afterEach(async () => {
  await ctx?.close();
  ctx = null;
});

describe("mock device with a custom schema and sampler", () => {
  it("advertises the custom schema and streams sampler values at their own rates", async () => {
    ctx = await setup();
    const dev = ctx.device({
      sampleHz: 200,
      board: "sim-board",
      schema: {
        params: [{ id: "k", type: "f32", default: 2, min: 0, max: 10 }],
        metrics: [
          { id: "fast", type: "f32", rate_hz: 200 },
          { id: "slow", type: "f32", rate_hz: 1 },
        ],
        actions: [],
        states: [],
      },
      sampler: (t, v) => ({ fast: Number(v.k) * 10, ...(Math.round(t * 200) % 200 === 0 ? { slow: t } : {}) }),
    });
    dev.start();
    await waitFor(() => dev.connected);
    const schema = (await ctx.api("/devices/mock-1/schema")).body.schema;
    expect(schema.metrics.map((m: { id: string }) => m.id)).toEqual(["fast", "slow"]);
    expect((await ctx.api("/devices/mock-1")).body.board).toBe("sim-board");

    const put = await ctx.api("/devices/mock-1/params", { method: "PUT", body: JSON.stringify({ values: { k: 3 } }) });
    expect(put.status).toBe(200);
    await new Promise((r) => setTimeout(r, 200)); // let samples taken before the change flush
    const cap = await ctx.api("/devices/mock-1/captures", { method: "POST", body: JSON.stringify({ duration_ms: 1200 }) });
    await waitFor(async () => (await ctx!.api(`/captures/${cap.body.id}`)).body.status !== "recording", 5000);
    const s = (await ctx.api(`/captures/${cap.body.id}/series`)).body.series;
    expect(s.fast.v.every((x: number) => x === 30)).toBe(true);
    expect(s.fast.n).toBeGreaterThan(150);
    expect(s.slow.n).toBeLessThanOrEqual(3);
  });
});

describe("compareWindows", () => {
  const wave = (n: number, mean: number, amp: number) => Array.from({ length: n }, (_, i) => mean + amp * Math.sin(i / 2));
  it("reports a clear drop in shake and a clear mean shift", () => {
    const d = compareWindows(wave(100, 89, 0.5), wave(100, 88, 0.25))!;
    expect(d.stdChange).toBeCloseTo(-0.5, 1);
    expect(d.stdClear).toBe(true);
    expect(d.meanShift).toBeCloseTo(-1, 1);
    expect(d.meanClear).toBe(true);
  });
  it("calls small differences unclear", () => {
    const d = compareWindows(wave(100, 89, 0.5), wave(100, 89.05, 0.47))!;
    expect(d.stdClear).toBe(false);
    expect(d.meanClear).toBe(false);
  });
  it("refuses to judge thin windows", () => {
    expect(compareWindows(wave(5, 1, 1), wave(100, 1, 1))).toBeNull();
  });
  it("labels who changed a value", () => {
    expect(whoLabel("mcp", "claude")).toBe("claude · MCP");
    expect(whoLabel("dashboard", "browser")).toBe("browser");
  });
});

describe("polling order (review 2026-11-28 #20)", () => {
  it("drops a response that is older than one already shown", () => {
    const g = latestWins();
    const slowPoll = g.begin(); // interval GET, still in flight
    const refresh = g.begin(); // refresh after Apply
    expect(g.accept(refresh)).toBe(true); // shows the new value
    expect(g.accept(slowPoll)).toBe(false); // the old answer arrives later: ignored
    const next = g.begin();
    expect(g.accept(next)).toBe(true);
  });
});

describe("live buffer after a reboot (review 2026-11-28 #13)", () => {
  it("clears every metric when the device clock restarts, so the newest time follows the new boot", () => {
    const buf: LiveSeries = new Map();
    mergeSamples(buf, { a: [[3_600_000_000, 1]], b: [[3_600_000_000, 2]] }); // old boot, uptime 1 h
    const rebooted = mergeSamples(buf, { a: [[1_000_000, 3], [1_020_000, 4]] }); // new boot, only "a" so far
    expect(rebooted).toBe(true);
    expect(buf.get("b")!.t).toEqual([]); // the old boot's "b" no longer holds the newest time
    expect(buf.get("a")!.t).toEqual([1, 1.02]);
    expect(mergeSamples(buf, { a: [[1_040_000, 5]] })).toBe(false);
  });
});
