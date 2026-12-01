import { auth } from "./api.svelte";
import type { Scalar, TelemetryStats } from "./types";

export interface LiveStatus {
  online: boolean;
  boot_id: string | null;
  params: Record<string, Scalar>;
  states: Record<string, Scalar>;
  telemetry: TelemetryStats | null;
  /** measured samples per second for each metric that is sending (absent = nothing arrived) */
  rates_hz?: Record<string, number>;
}

export interface LiveHandlers {
  samples: (series: Record<string, [number, number][]>) => void;
  status?: (s: LiveStatus) => void;
  conn?: (state: "connecting" | "open" | "closed", reason?: string) => void;
}

/** Subscribe to decimated live telemetry. Reconnects with backoff until closed. */
export function openLive(device: string, maxHz: number, h: LiveHandlers): { close: () => void } {
  let ws: WebSocket | null = null;
  let closed = false;
  let delay = 500;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const connect = () => {
    h.conn?.("connecting");
    const proto = location.protocol === "https:" ? "wss" : "ws";
    ws = new WebSocket(`${proto}://${location.host}/api/v1/live`);
    ws.onopen = () => ws?.send(JSON.stringify({ t: "auth", token: auth.token }));
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data)) as { t: string } & Record<string, unknown>;
      if (m.t === "ready") {
        delay = 500;
        ws?.send(JSON.stringify({ t: "sub", device, max_hz: maxHz }));
      } else if (m.t === "subscribed") h.conn?.("open");
      else if (m.t === "samples") h.samples(m.series as Record<string, [number, number][]>);
      else if (m.t === "status") h.status?.(m as unknown as LiveStatus);
    };
    ws.onclose = (ev) => {
      h.conn?.("closed", ev.reason || undefined);
      if (closed || ev.code === 4003) return; // auth failures do not retry
      timer = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 10_000);
    };
  };
  connect();
  return {
    close: () => {
      closed = true;
      if (timer) clearTimeout(timer);
      ws?.close();
    },
  };
}
