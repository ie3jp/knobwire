/**
 * The C++ SDK core (packages/sdk-arduino) compiled for the host and run against a real Hub.
 * This verifies protocol behaviour and threading on a PC. It says nothing about ESP32 timing.
 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authMac, randomHex } from "@knobwire/protocol/crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { setup, waitFor, type Ctx } from "./helpers.js";

const SDK = join(import.meta.dirname, "../packages/sdk-arduino");
const hasCxx = spawnSync(process.env.CXX ?? "g++", ["--version"]).status === 0;
const dir = mkdtempSync(join(tmpdir(), "knobwire-sdk-"));
const BIN = join(dir, "host_device");

type Line = Record<string, any>;
class HostDevice {
  proc: ChildProcess;
  lines: Line[] = [];
  constructor(args: string[]) {
    this.proc = spawn(BIN, args, { stdio: ["ignore", "pipe", "pipe"] });
    let buf = "";
    this.proc.stdout!.on("data", (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const l = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          this.lines.push(JSON.parse(l));
        } catch {
          /* ignore */
        }
      }
    });
  }
  loops(since = 0) {
    return this.lines.slice(since).filter((l) => l.event === "loop");
  }
  kill() {
    this.proc.kill("SIGKILL");
  }
}

let ctx: Ctx | null = null;
let dev: HostDevice | null = null;
afterEach(async () => {
  dev?.kill();
  dev = null;
  await ctx?.close();
  ctx = null;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function start(extra: string[] = [], id = "host-1") {
  ctx = await setup({ heartbeatMs: 500 });
  const secret = randomHex(32);
  ctx.hub.hub.store.addDeviceWithSecret(id, secret);
  dev = new HostDevice(["--url", `ws://127.0.0.1:${ctx.hub.devicePort}/device/v1`, "--id", id, "--secret", secret, "--backoff-ms", "100", ...extra]);
  await waitFor(async () => (await ctx!.api(`/devices/${id}`)).body.online === true, 8000);
  return { ctx, dev, secret };
}

// GitHub's shared macOS runners can't hold a 1 kHz sleep_until loop (seen: 718 Hz, 291 iterations/s).
// There the timing thresholds are skipped; loss, ordering and reconnect checks still run.
// Timing is enforced on Linux CI and on developer machines.
const strictTiming = !(process.env.CI && process.platform === "darwin");

describe.skipIf(!hasCxx)("C++ SDK core on the host", () => {
  beforeAll(() => {
    execFileSync(join(SDK, "host/build.sh"), [BIN], { stdio: "inherit" });
    execFileSync(process.env.CXX ?? "g++", ["-std=c++17", "-O1", "-Wall", "-Wextra", "-Werror", "-pthread", "-o", join(dir, "unit_test"),
      "host/unit_test.cpp", "src/knobwire/core.cpp", "src/knobwire/json.cpp", "src/knobwire/sha256.cpp"], { cwd: SDK, stdio: "inherit" });
  }, 120_000);

  it("passes the serial link unit tests", () => {
    const bin = join(dir, "serial_link_test");
    execFileSync(process.env.CXX ?? "g++", ["-std=c++17", "-O1", "-Wall", "-Wextra", "-Werror", "-pthread", "-o", bin,
      "host/serial_link_test.cpp", "src/knobwire/core.cpp", "src/knobwire/json.cpp", "src/knobwire/sha256.cpp", "src/knobwire/serial_link.cpp"], { cwd: SDK, stdio: "inherit" });
    const r = spawnSync(bin, { encoding: "utf8" });
    expect(r.stdout).toContain("ALL OK");
    expect(r.status).toBe(0);
  });

  it("core compiles as C++11 (arduino-esp32 2.x builds with -std=gnu++11)", () => {
    for (const f of ["src/knobwire/core.cpp", "src/knobwire/json.cpp", "src/knobwire/sha256.cpp", "src/knobwire/serial_link.cpp"])
      execFileSync(process.env.CXX ?? "g++", ["-std=gnu++11", "-Wall", "-Wextra", "-Werror", "-fsyntax-only", f], { cwd: SDK });
  });

  it("passes its C++ unit tests, and its HMAC matches the Hub's", () => {
    const r = spawnSync(join(dir, "unit_test"), { encoding: "utf8" });
    expect(r.stdout).toContain("ALL OK");
    expect(r.status).toBe(0);
    const mac = /MAC ([0-9a-f]{64})/.exec(r.stdout)?.[1];
    expect(mac).toBe(authMac("00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff", "0123456789abcdef0123456789abcdef", "dev-1", "deadbeef"));
  });

  it("registers its schema and streams 1 kHz telemetry without loss", async () => {
    const { ctx } = await start(["--hz", "1000"]);
    const d = (await ctx.api("/devices/host-1")).body;
    expect(d.sdk).toBe("knobwire-arduino/0.1.0");
    const schema = (await ctx.api("/devices/host-1/schema")).body.schema;
    expect(schema.params.map((p: any) => p.id)).toEqual(["gain", "freq_hz", "mode", "enabled", "counter", "motor.limit", "debug.block_ms"]);
    expect(schema.params.find((p: any) => p.id === "mode")).toMatchObject({ type: "enum", options: ["sine", "square"], default: "sine" });
    expect(schema.params.find((p: any) => p.id === "motor.limit").safety).toEqual({ confirm: true, max_step: 10, note: "drives a motor" });

    const cap = (await ctx.api("/devices/host-1/captures", { method: "POST", body: JSON.stringify({ metrics: ["sig"], duration_ms: 2000 }) })).body;
    await waitFor(async () => (await ctx.api(`/captures/${cap.id}`)).body.status === "done", 6000);
    const st = (await ctx.api(`/captures/${cap.id}/analysis`)).body.stats.sig;
    // The host loop is paced with sleep_until, so the measured rate is close to but not exactly 1 kHz.
    if (strictTiming) {
      expect(st.sample_rate_hz).toBeGreaterThan(950);
      expect(st.count).toBeGreaterThan(1800);
    } else expect(st.count).toBeGreaterThan(0);
    const meta = (await ctx.api(`/captures/${cap.id}`)).body.meta;
    expect(meta.missing_batches).toBe(0);
    expect(meta.device_dropped).toBe(0);
    // The sketch advances its 2 Hz sine by one 1 kHz step per loop, so a slow loop lowers the tone
    // in proportion: expect 2 Hz scaled by the measured rate.
    const tone = 2 * (strictTiming ? 1 : st.sample_rate_hz / 1000);
    expect(st.fft_peaks[0].hz).toBeGreaterThan(tone - 0.5);
    expect(st.fft_peaks[0].hz).toBeLessThan(tone + 0.5);
  });

  it("applies params and actions on the app thread, with device-side errors passed through", async () => {
    const { ctx } = await start(["--hz", "200"]);
    const set = await ctx.api("/devices/host-1/params", { method: "PUT", token: ctx.agent, body: JSON.stringify({ values: { gain: 2.5, mode: "square" } }) });
    expect(set.status).toBe(200);
    await waitFor(async () => {
      const ps = (await ctx.api("/devices/host-1/params")).body.params;
      return ps.find((p: any) => p.id === "gain").value === 2.5 && ps.find((p: any) => p.id === "mode").value === "square";
    });
    // The device reports values changed by the app itself (counter increments every second).
    const c0 = (await ctx.api("/devices/host-1/params")).body.params.find((p: any) => p.id === "counter").value;
    await waitFor(async () => (await ctx.api("/devices/host-1/params")).body.params.find((p: any) => p.id === "counter").value > c0, 4000);

    const add = await ctx.api("/devices/host-1/actions/add", { method: "POST", token: ctx.agent, body: JSON.stringify({ args: { a: 2 } }) });
    expect(add.body.result).toEqual({ sum: 3 });
    const fail = await ctx.api("/devices/host-1/actions/fail", { method: "POST", token: ctx.agent, body: "{}" });
    expect(fail.status).toBe(502);
    expect(fail.body.error.code).toBe("device_precondition_failed");
    const cal = await ctx.api("/devices/host-1/actions/calibrate", { method: "POST", token: ctx.agent, body: "{}" });
    expect(cal.status).toBe(202);
  });

  it("persists params across a reboot; RAM-only changes are lost", async () => {
    const store = join(dir, "nvs.txt");
    rmSync(store, { force: true });
    const { ctx, dev } = await start(["--hz", "200", "--store", store]);
    await ctx.api("/devices/host-1/params", { method: "PUT", token: ctx.agent, body: JSON.stringify({ values: { gain: 3, freq_hz: 5 } }) });
    expect((await ctx.api("/devices/host-1/params/gain/persist", { method: "POST", token: ctx.agent })).status).toBe(200);
    const boot1 = (await ctx.api("/devices/host-1")).body.boot_id;
    const req = await ctx.api("/devices/host-1/reboot", { method: "POST", token: ctx.agent });
    expect(req.status).toBe(202);
    const ok = await ctx.api(`/approvals/${req.body.approval.id}/approve`, { method: "POST", token: ctx.admin });
    expect(ok.status).toBe(200);
    await waitFor(async () => {
      const d = (await ctx.api("/devices/host-1")).body;
      return d.online && d.boot_id !== boot1;
    }, 8000);
    expect(dev.lines.filter((l) => l.event === "boot")).toHaveLength(2);
    await waitFor(async () => (await ctx.api("/devices/host-1/params")).body.params.find((p: any) => p.id === "gain").value === 3);
    const ps = (await ctx.api("/devices/host-1/params")).body.params;
    expect(ps.find((p: any) => p.id === "freq_hz").value).toBe(2); // not persisted → default
  });

  it("keeps the app loop running while the Hub is down, then reconnects", async () => {
    const { ctx, dev } = await start(["--hz", "1000"]);
    await waitFor(() => dev.loops().length >= 2, 5000);
    // Stop the Hub entirely: the device sees a refused connection while it retries.
    const port = ctx.hub.devicePort;
    await ctx.hub.close();
    const mark = dev.lines.length;
    await waitFor(() => dev.loops(mark).length >= 3, 6000);
    const down = dev.loops(mark);
    expect(down.every((l) => l.ready === false)).toBe(true);
    // ~1000 iterations per second continue; SDK calls stay in the microsecond range.
    for (const l of down.slice(1)) {
      if (strictTiming) {
        expect(l.iters).toBeGreaterThan(900);
        expect(l.p99_us).toBeLessThan(500);
      } else expect(l.iters).toBeGreaterThan(0);
    }
    expect(down.at(-1)!.dropped).toBeGreaterThan(0); // buffer full while offline, counted
    void port;
    await ctx.restartHub();
    await waitFor(async () => (await ctx.api("/devices/host-1")).body.online === true, 10_000);
    const tel = (await ctx.api("/devices/host-1")).body.telemetry;
    await waitFor(async () => (await ctx.api("/devices/host-1")).body.telemetry.samples > (tel?.samples ?? 0) + 500, 5000);
    expect((await ctx.api("/devices/host-1")).body.telemetry.device_dropped).toBeGreaterThan(0);
  });

  it("rejects a wrong secret and keeps retrying without crashing", async () => {
    ctx = await setup({ heartbeatMs: 500 });
    ctx.hub.hub.store.addDeviceWithSecret("host-1", randomHex(32));
    dev = new HostDevice(["--url", `ws://127.0.0.1:${ctx.hub.devicePort}/device/v1`, "--id", "host-1", "--secret", randomHex(32), "--backoff-ms", "100", "--hz", "100"]);
    await waitFor(() => dev!.lines.filter((l) => l.event === "disconnected" && l.code === 4003).length >= 2, 8000);
    expect((await ctx.api("/devices/host-1")).body.online).toBe(false);
    expect(dev.proc.exitCode).toBeNull();
  });
});
