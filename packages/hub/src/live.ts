/**
 * Live telemetry for Dashboards: WebSocket at /api/v1/live on the client API port.
 *
 * Browsers cannot set Authorization headers on WebSockets, so the first message must be
 * {t:"auth", token}. Then {t:"sub", device, metrics?, max_hz?} subscribes to one device.
 * The Hub pushes {t:"samples", device, series:{metric:[[t_dev_us, v], ...]}} every 100 ms,
 * reduced to max_hz buckets per second per metric (default 100). Each bucket sends its min and
 * its max sample (an envelope), so vibration above the display rate shows up as a band instead
 * of aliasing into a false low-frequency wave (D15). Plus
 * {t:"status", ...} once per second. Slow clients get frames dropped, never queued unbounded.
 */
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import type { Hub } from "./hub.js";
import type { Sample, SampleListener } from "./telemetry.js";

const ClientMsg = z.discriminatedUnion("t", [
  z.object({ t: z.literal("auth"), token: z.string() }),
  z.object({ t: z.literal("sub"), device: z.string(), metrics: z.array(z.string()).max(64).optional(), max_hz: z.number().positive().max(1000).optional() }),
  z.object({ t: z.literal("unsub") }),
]);

const PUSH_MS = 100;
/** A min/max bucket that got no sample for this long is sent as it is. */
const IDLE_BUCKET_MS = 250;
const MAX_BUFFERED = 512 * 1024;

export function attachLive(server: Server, hub: Hub, path = "/api/v1/live"): { close: () => void } {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", "http://x").pathname;
    } catch {
      socket.destroy(); // a malformed URL ("//[") used to throw here and stop the Hub (Codex review 2026-12-01)
      return;
    }
    if (pathname !== path) return; // not ours
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  };
  server.on("upgrade", onUpgrade);

  const byToken = new Map<WebSocket, string>();
  const onRevoke = (tokenId: string) => {
    for (const [c, t] of byToken) if (t === tokenId) c.close(4003, "token revoked");
  };
  hub.onTokenRevoked.add(onRevoke);

  wss.on("connection", (ws: WebSocket) => {
    let authed = false;
    let sub: { device: string; metrics: Set<string> | null; maxHz: number; listener: SampleListener; detach: () => void } | null = null;
    let pending = new Map<string, [number, number][]>();
    type Bucket = { start: number; lo: [number, number]; hi: [number, number]; at: number };
    let buckets = new Map<string, Bucket>(); // metric -> open min/max bucket
    const authTimer = setTimeout(() => !authed && ws.close(4003, "auth required"), 5000);

    const send = (o: unknown) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (ws.bufferedAmount > MAX_BUFFERED) return; // drop frame for slow client
      ws.send(JSON.stringify(o));
    };

    const unsubscribe = () => {
      sub?.detach();
      sub = null;
      pending = new Map();
      buckets = new Map();
    };

    const subscribe = (device: string, metrics: string[] | undefined, maxHz: number) => {
      unsubscribe();
      let tel = hub.devices.telemetryOf(device);
      const minDtUs = 1e6 / maxHz;
      const listener: SampleListener = (metricId: string, samples: readonly Sample[]) => {
        if (sub?.metrics && !sub.metrics.has(metricId)) return;
        let arr = pending.get(metricId);
        if (!arr) pending.set(metricId, (arr = []));
        let b = buckets.get(metricId);
        const close = (x: Bucket) => closeInto(arr!, x);
        const at = Date.now();
        for (const s of samples) {
          const p: [number, number] = [s.t_dev_us, s.v];
          if (b && (s.t_dev_us < b.start || s.t_dev_us - b.start >= minDtUs)) {
            close(b); // bucket full, or a new boot restarted the device clock
            b = undefined;
          }
          if (!b) b = { start: s.t_dev_us, lo: p, hi: p, at };
          else if (s.v < b.lo[1]) b.lo = p;
          else if (s.v > b.hi[1]) b.hi = p;
        }
        if (b) (b.at = at), buckets.set(metricId, b);
        if (arr.length > maxHz * 4) arr.splice(0, arr.length - maxHz * 4); // bound per-client memory
      };
      // Telemetry objects are created on first connect; poll until the device appears.
      let poll: NodeJS.Timeout | null = null;
      const attach = () => {
        tel = hub.devices.telemetryOf(device);
        if (tel) {
          tel.listeners.add(listener);
          if (poll) clearInterval(poll);
          poll = null;
        }
      };
      attach();
      if (!tel) poll = setInterval(attach, 500);
      sub = {
        device,
        metrics: metrics?.length ? new Set(metrics) : null,
        maxHz,
        listener,
        detach: () => {
          if (poll) clearInterval(poll);
          hub.devices.telemetryOf(device)?.listeners.delete(listener);
        },
      };
    };

    const closeInto = (arr: [number, number][], x: Bucket) => {
      if (x.lo[0] === x.hi[0]) arr.push(x.lo);
      else if (x.lo[0] < x.hi[0]) arr.push(x.lo, x.hi);
      else arr.push(x.hi, x.lo);
    };
    const pushTimer = setInterval(() => {
      if (!sub) return;
      // A bucket only closes when the next sample crosses it, so a metric that stopped (or sends
      // rarely) never showed its last value (review 2026-11-28 #14). Close buckets that got
      // nothing for a while.
      const now = Date.now();
      for (const [m, b] of buckets) {
        if (now - b.at < IDLE_BUCKET_MS) continue;
        let arr = pending.get(m);
        if (!arr) pending.set(m, (arr = []));
        closeInto(arr, b);
        buckets.delete(m);
      }
      if (pending.size === 0) return;
      const series = Object.fromEntries(pending);
      pending = new Map();
      send({ t: "samples", device: sub.device, series });
    }, PUSH_MS);
    const statusTimer = setInterval(() => {
      if (!sub) return;
      const s = hub.devices.sessions.get(sub.device);
      send({
        t: "status",
        device: sub.device,
        online: !!s,
        boot_id: s?.hello.boot_id ?? null,
        params: s?.params ?? {},
        states: s?.states ?? {},
        telemetry: hub.devices.telemetryOf(sub.device)?.stats ?? null,
        rates_hz: hub.devices.telemetryOf(sub.device)?.measuredRates() ?? {},
      });
    }, 1000);

    ws.on("message", (raw) => {
      let data: unknown;
      try {
        data = JSON.parse(raw.toString());
      } catch {
        return ws.close(4000, "invalid json");
      }
      const p = ClientMsg.safeParse(data);
      if (!p.success) return ws.close(4000, "invalid message");
      const m = p.data;
      if (m.t === "auth") {
        const tok = hub.store.verifyToken(m.token);
        if (!tok || !(tok.scopes.includes("read") || tok.scopes.includes("admin"))) return ws.close(4003, "unauthorized");
        authed = true;
        byToken.set(ws, tok.id);
        clearTimeout(authTimer);
        send({ t: "ready", scopes: tok.scopes, name: tok.name });
        return;
      }
      if (!authed) return ws.close(4003, "auth required");
      if (m.t === "sub") {
        if (!hub.store.getDevice(m.device)) return send({ t: "error", code: "unknown_device" });
        subscribe(m.device, m.metrics, m.max_hz ?? 100);
        send({ t: "subscribed", device: m.device });
      } else unsubscribe();
    });
    ws.on("close", () => {
      byToken.delete(ws);
      clearTimeout(authTimer);
      clearInterval(pushTimer);
      clearInterval(statusTimer);
      unsubscribe();
    });
    ws.on("error", () => {});
  });

  return {
    close: () => {
      server.off("upgrade", onUpgrade);
      hub.onTokenRevoked.delete(onRevoke);
      for (const c of wss.clients) c.terminate();
      wss.close();
    },
  };
}
