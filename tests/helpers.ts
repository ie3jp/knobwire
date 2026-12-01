import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHub, type RunningHub } from "@knobwire/hub";
import { MockDevice, type MockDeviceOptions } from "@knobwire/mock-device";
import { randomHex } from "@knobwire/protocol/crypto";

export interface Ctx {
  hub: RunningHub;
  dir: string;
  admin: string;
  reader: string;
  writer: string;
  agent: string;
  api: (path: string, init?: RequestInit & { token?: string; via?: string }) => Promise<{ status: number; body: any }>;
  device: (o?: Partial<MockDeviceOptions>) => MockDevice;
  restartHub: () => Promise<void>;
  close: () => Promise<void>;
}

export async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 5000, stepMs = 20): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error("waitFor: timed out");
}

export async function setup(
  hubOpts: { heartbeatMs?: number; handshakeTimeoutMs?: number; defaultRpcTimeoutMs?: number; dashboardDir?: string | false; effectWindows?: { beforeMs: number; settleMs: number; afterMs: number }; longlog?: { maxBytes?: number; flushMs?: number } } = {},
): Promise<Ctx> {
  const dir = mkdtempSync(join(tmpdir(), "knobwire-test-"));
  const dbPath = join(dir, "hub.db");
  const mk = (devicePort = 0) =>
    startHub({
      dbPath,
      apiPort: 0,
      dashboardDir: hubOpts.dashboardDir ?? false,
      defaultRpcTimeoutMs: hubOpts.defaultRpcTimeoutMs ?? 1000,
      ...(hubOpts.effectWindows ? { effectWindows: hubOpts.effectWindows } : {}),
      ...(hubOpts.longlog ? { longlog: hubOpts.longlog } : {}),
      device: { host: "127.0.0.1", port: devicePort, heartbeatMs: hubOpts.heartbeatMs ?? 1000, handshakeTimeoutMs: hubOpts.handshakeTimeoutMs ?? 1000 },
    });
  let hub = await mk();
  const admin = hub.hub.store.createToken("admin", ["admin"]).token;
  const reader = hub.hub.store.createToken("reader", ["read"]).token;
  const writer = hub.hub.store.createToken("writer", ["read", "write"]).token;
  const agent = hub.hub.store.createToken("agent", ["read", "write", "execute"]).token;
  const devices: MockDevice[] = [];

  const ctx: Ctx = {
    get hub() {
      return hub;
    },
    dir,
    admin,
    reader,
    writer,
    agent,
    api: async (path, init = {}) => {
      const { token = admin, via, ...rest } = init;
      const res = await fetch(`http://127.0.0.1:${hub.apiPort}/api/v1${path}`, {
        ...rest,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(via ? { "x-knobwire-via": via } : {}) },
      });
      return { status: res.status, body: await res.json() };
    },
    device: (o = {}) => {
      const id = o.deviceId ?? `mock-${devices.length + 1}`;
      let secret = o.secret;
      if (!secret) {
        secret = randomHex(32);
        hub.hub.store.addDeviceWithSecret(id, secret);
      }
      const d = new MockDevice({ url: `ws://127.0.0.1:${hub.devicePort}/device/v1`, deviceId: id, secret, reconnectMinMs: 50, reconnectMaxMs: 300, ...o });
      devices.push(d);
      return d;
    },
    restartHub: async () => {
      const port = hub.devicePort;
      await hub.close();
      hub = await mk(port);
    },
    close: async () => {
      await Promise.all(devices.map((d) => d.stop()));
      await hub.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return ctx;
}
