import { serve, type ServerType } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { createApi } from "./api.js";
import { Hub, type HubOptions } from "./hub.js";
import { advertiseHub, type MdnsAdvert } from "./mdns.js";
import { attachLive } from "./live.js";
import { serveStatic } from "@hono/node-server/serve-static";
import { existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { Server } from "node:http";
import { randomBytes } from "node:crypto";

export { Hub, HubError, sameValue, type Actor, type Approval } from "./hub.js";
export { createApi, type ApiOptions } from "./api.js";
export { Store, type Scope } from "./store.js";
export { RingBuffer, DeviceTelemetry } from "./telemetry.js";
export { TelemetryArchive, type ArchiveOptions, type ArchivedSeries } from "./archive.js";
export { LongLogManager, type LongLogOptions, type LongLogRecord, type LongLogSeries, type LongLogStatus } from "./longlog.js";
export { EffectTracker, windowStats, type ChangeEffect, type EffectWindows, type WindowStats } from "./effects.js";
export { advertiseHub, MDNS_SERVICE_TYPE } from "./mdns.js";

export interface RunningHub {
  hub: Hub;
  devicePort: number;
  apiPort: number;
  /** Set when the Hub started without an admin token: open `#/setup?code=…` in the Dashboard to claim it. */
  setupCode: string | null;
  close: () => Promise<void>;
}

/** Start device endpoint and client API together. */
export async function startHub(
  opts: Partial<HubOptions> & {
    dbPath: string;
    apiHost?: string;
    apiPort?: number;
    mdnsName?: string | false;
    /** Directory with the built Dashboard (default: packages/dashboard/dist if it exists). */
    dashboardDir?: string | false;
    /** First-run setup code (default: random when no admin token exists; false disables). */
    setupCode?: string | false;
    /** One-click connect from a browser on this machine (see ApiOptions.trustLocalhost). Default false. */
    trustLocalhost?: boolean;
  },
): Promise<RunningHub> {
  const hub = new Hub(opts);
  const { devicePort } = await hub.start();
  const needsSetup = !hub.store.listTokens().some((t) => t.scopes.includes("admin"));
  const setupCode = opts.setupCode === false || !needsSetup ? null : (opts.setupCode ?? randomBytes(12).toString("base64url"));
  const app = createApi(hub, { setupCode: setupCode ?? undefined, trustLocalhost: opts.trustLocalhost, device: { port: devicePort, path: hub.devices.path } });
  const dash =
    opts.dashboardDir === false
      ? null
      : (opts.dashboardDir ?? join(dirname(fileURLToPath(import.meta.url)), "../../dashboard/dist"));
  if (dash && existsSync(join(dash, "index.html"))) {
    // serveStatic resolves `root` relative to the process cwd.
    const root = relative(process.cwd(), dash) || ".";
    app.use("/*", serveStatic({ root }));
    app.get("*", serveStatic({ path: join(root, "index.html") }));
  }
  const server: ServerType = await new Promise((resolve) => {
    const s = serve({ fetch: app.fetch, hostname: opts.apiHost ?? "127.0.0.1", port: opts.apiPort ?? 7301 }, () => resolve(s));
  });
  const apiPort = (server.address() as AddressInfo).port;
  const live = attachLive(server as Server, hub);
  let mdns: MdnsAdvert | null = null;
  if (opts.mdnsName) {
    try {
      mdns = advertiseHub({ name: opts.mdnsName, port: devicePort, path: hub.devices.path });
    } catch (e) {
      console.warn(`mDNS advertisement failed (devices need a fixed Hub address): ${String(e)}`);
    }
  }
  return {
    hub,
    devicePort,
    apiPort,
    setupCode,
    close: async () => {
      await mdns?.stop();
      live.close();
      await new Promise<void>((r) => server.close(() => r()));
      await hub.stop();
    },
  };
}
