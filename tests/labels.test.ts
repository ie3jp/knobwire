import { afterEach, describe, expect, it } from "vitest";
import { setup, waitFor, type Ctx } from "./helpers.js";

let ctx: Ctx | null = null;
afterEach(async () => {
  await ctx?.close();
  ctx = null;
});

const put = (c: Ctx, body: unknown, token?: string) => c.api("/devices/mock-1/labels", { method: "PUT", body: JSON.stringify(body), ...(token ? { token } : {}) });

describe("Hub-side labels", () => {
  it("overrides the device's names in the schema, keeps the device name, and resets on null/empty", async () => {
    ctx = await setup();
    const dev = ctx.device({
      schema: {
        params: [{ id: "lpf", name: "LPF", type: "f32", default: 2, min: 0, max: 10 }],
        metrics: [{ id: "err", type: "f32", rate_hz: 10 }],
        actions: [],
        states: [],
      },
    });
    dev.start();
    await waitFor(() => dev.connected);

    expect((await put(ctx, { kind: "param", key: "lpf", name: "  加速度フィルタ " })).body).toEqual({ kind: "param", key: "lpf", name: "加速度フィルタ" });
    expect((await put(ctx, { kind: "metric", key: "err", name: "ずれ" })).status).toBe(200);
    let r = (await ctx.api("/devices/mock-1/schema")).body;
    expect(r.schema.params[0]).toMatchObject({ id: "lpf", name: "加速度フィルタ", device_name: "LPF" });
    expect(r.schema.metrics[0]).toMatchObject({ id: "err", name: "ずれ", device_name: null });
    expect(r.labels.metric).toEqual({ err: "ずれ" });
    // params listing goes through the same names
    expect(JSON.stringify((await ctx.api("/devices/mock-1/params")).body)).toContain("加速度フィルタ");

    // labels survive a Hub restart
    await ctx.restartHub();
    r = (await ctx.api("/devices/mock-1/schema")).body;
    expect(r.schema.params[0].name).toBe("加速度フィルタ");

    await put(ctx, { kind: "param", key: "lpf", name: null });
    await put(ctx, { kind: "metric", key: "err", name: "" });
    r = (await ctx.api("/devices/mock-1/schema")).body;
    expect(r.schema.params[0]).toEqual(expect.objectContaining({ name: "LPF" }));
    expect(r.schema.params[0].device_name).toBeUndefined();
    expect(r.schema.metrics[0].name).toBeUndefined();

    const audit = (await ctx.api("/audit?device=mock-1")).body;
    expect(JSON.stringify(audit)).toContain("label.set");
  });

  it("needs write scope and validates the body", async () => {
    ctx = await setup();
    ctx.hub.hub.store.addDeviceWithSecret("mock-1", "00".repeat(32));
    expect((await put(ctx, { kind: "param", key: "x", name: "a" }, ctx.reader)).status).toBe(403);
    expect((await put(ctx, { kind: "nope", key: "x", name: "a" })).status).toBe(400);
    expect((await put(ctx, { kind: "param", key: "x", name: "a".repeat(81) })).status).toBe(400);
    expect((await ctx.api("/devices/ghost/labels", { method: "PUT", body: JSON.stringify({ kind: "param", key: "x", name: "a" }) })).status).toBe(404);
  });

  it("drops the labels when the device is removed", async () => {
    ctx = await setup();
    const s = ctx.hub.hub.store;
    s.addDeviceWithSecret("mock-1", "00".repeat(32));
    s.setLabel("mock-1", "param", "x", "X");
    expect(s.labels("mock-1").param).toEqual({ x: "X" });
    s.removeDevice("mock-1");
    expect(s.labels("mock-1").param).toEqual({});
  });
});

describe("labels migration", () => {
  it("rebuilds a labels table left by the earlier draft (item_id/label columns)", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { Store } = await import("@knobwire/hub");
    const path = join(mkdtempSync(join(tmpdir(), "knobwire-mig-")), "hub.db");
    let s = new Store(path);
    s.db.exec("DROP TABLE labels; CREATE TABLE labels (device_id TEXT, kind TEXT, item_id TEXT, label TEXT, updated_at INTEGER); PRAGMA user_version = 5;");
    s.db.close();
    s = new Store(path);
    s.addDeviceWithSecret("d", "00".repeat(32));
    s.setLabel("d", "metric", "m", "M");
    expect(s.labels("d").metric).toEqual({ m: "M" });
    s.db.close();
  });

  it("review 2026-11-28 #16: keeps the rows of a v5 table already in the right shape, and converts draft rows", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { Store } = await import("@knobwire/hub");
    const path = join(mkdtempSync(join(tmpdir(), "knobwire-mig-")), "hub.db");
    let s = new Store(path);
    s.addDeviceWithSecret("d", "00".repeat(32));
    s.setLabel("d", "metric", "m", "Kept");
    s.db.exec("PRAGMA user_version = 5;"); // as if migration 6 had not run yet
    s.db.close();
    s = new Store(path);
    expect(s.labels("d").metric).toEqual({ m: "Kept" });
    s.db.exec("DROP TABLE labels; CREATE TABLE labels (device_id TEXT, kind TEXT, item_id TEXT, label TEXT, updated_at INTEGER); INSERT INTO labels VALUES ('d','params','gain','ゲイン',0); PRAGMA user_version = 5;");
    s.db.close();
    s = new Store(path);
    expect(s.labels("d").param).toEqual({ gain: "ゲイン" });
    s.db.close();
  });
});
