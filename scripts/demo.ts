#!/usr/bin/env -S npx tsx
/**
 * One-command local demo: a fresh Hub + simulated device(s) + the Dashboard.
 *
 *   pnpm demo                 # generic Mock Device (ch.0..2 signals)
 *   pnpm demo --keep          # keep the demo database between runs
 *
 * Other repositories can reuse `startDemo()` with their own simulated device
 * (see the DATUM repository's sim/ folder for an example).
 *
 * Everything runs on this machine. The demo database lives in ./.demo/ (deleted on start unless --keep).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { startHub, type RunningHub } from "@knobwire/hub";
import { MockDevice, type MockDeviceOptions } from "@knobwire/mock-device";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface DemoDevice {
  id: string;
  name?: string;
  /** Extra MockDevice options: a custom schema, sampler, actions, fw, board. */
  options?: Partial<Omit<MockDeviceOptions, "url" | "deviceId" | "secret">>;
}

export interface DemoOptions {
  devices: DemoDevice[];
  /** Keep the database from a previous run (default false: start clean). */
  keep?: boolean;
  dir?: string;
  apiPort?: number;
  devicePort?: number;
  /** Rebuild the Dashboard even if dist/ exists. */
  rebuild?: boolean;
  log?: (line: string) => void;
}

export interface RunningDemo {
  hub: RunningHub;
  devices: MockDevice[];
  url: string;
  setupUrl: string | null;
  close: () => Promise<void>;
}

export async function startDemo(o: DemoOptions): Promise<RunningDemo> {
  const log = o.log ?? ((l: string) => console.log(l));
  const dist = join(root, "packages/dashboard/dist/index.html");
  if (o.rebuild || !existsSync(dist)) {
    log("building the Dashboard (first run only)…");
    execFileSync("pnpm", ["--filter", "@knobwire/dashboard", "build"], { cwd: root, stdio: "inherit" });
  }
  const dir = o.dir ?? join(root, ".demo");
  if (!o.keep) rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });

  const hub = await startHub({
    dbPath: join(dir, "demo.db"),
    apiHost: "127.0.0.1",
    apiPort: o.apiPort ?? 7301,
    device: { host: "127.0.0.1", port: o.devicePort ?? 7300 },
    mdnsName: false,
    // Demo only: a browser on this machine connects with one click (no link to copy).
    trustLocalhost: true,
  });
  const store = hub.hub.store;
  const devices: MockDevice[] = [];
  for (const d of o.devices) {
    if (store.getDevice(d.id)) store.removeDevice(d.id);
    const secret = store.addDevice(d.id, d.name);
    const dev = new MockDevice({ url: `ws://127.0.0.1:${hub.devicePort}${hub.hub.devices.path}`, deviceId: d.id, secret, ...d.options });
    dev.start();
    devices.push(dev);
  }
  const url = `http://127.0.0.1:${hub.apiPort}/`;
  const setupUrl = hub.setupCode ? `${url}#/setup?code=${hub.setupCode}` : null;
  log("");
  log("  Knobwire demo is running (local only, 127.0.0.1)");
  log(`  devices: ${o.devices.map((d) => d.id).join(", ")}`);
  log(`  open:    ${url}   (a browser on this machine connects with one click)`);
  log("  stop:    Ctrl+C");
  log("");
  return {
    hub,
    devices,
    url,
    setupUrl,
    close: async () => {
      await Promise.all(devices.map((d) => d.stop()));
      await hub.close();
    },
  };
}

/** Run until Ctrl+C. */
export async function runDemo(o: DemoOptions): Promise<void> {
  const demo = await startDemo(o);
  const stop = () => void demo.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { keep: { type: "boolean" }, rebuild: { type: "boolean" }, port: { type: "string" } } });
  const port = values.port ? Number(values.port) : undefined;
  await runDemo({
    devicePort: port ? port - 1 : undefined,
    dir: port ? join(root, `.demo-${port}`) : undefined,
    keep: values.keep,
    rebuild: values.rebuild,
    apiPort: port,
    devices: [{ id: "mock-01", name: "Mock Device" }],
  });
}
