import { openLive, type LiveStatus } from "./live";
import { mergeSamples } from "./livemerge";

/**
 * Live telemetry kept in plain arrays and copied into reactive state on a timer, so charts
 * redraw at a bounded rate no matter how fast samples arrive.
 */
export class LiveBuffer {
  frames = $state<Record<string, (number | null)[][]>>({});
  latest = $state<Record<string, number>>({});
  conn = $state<"connecting" | "open" | "closed">("connecting");
  status = $state<LiveStatus | null>(null);
  windowS = $state(10);
  paused = $state(false);
  /** redraws per second */
  refreshHz = $state(5);
  /** seconds of history kept for scrolling back */
  keepS = 600;
  /** right edge of the view in device seconds; null follows the newest sample */
  viewEnd = $state<number | null>(null);
  /** newest device time seen (updated on every redraw) */
  liveEnd = $state<number | null>(null);

  private buf = new Map<string, { t: number[]; v: number[] }>();

  /** Subscribe; returns a stop function (use it as an $effect cleanup). */
  start(device: string, maxHz: number, keep = false): () => void {
    if (!keep) this.buf.clear();
    const sub = openLive(device, maxHz, {
      samples: (s) => this.onSamples(s),
      status: (s) => this.onStatus(s),
      conn: (c) => (this.conn = c),
    });
    let draw = setInterval(() => this.draw(), 1000 / this.refreshHz);
    let hz = this.refreshHz;
    const retime = setInterval(() => {
      if (hz === this.refreshHz) return;
      hz = this.refreshHz;
      clearInterval(draw);
      draw = setInterval(() => this.draw(), 1000 / hz);
    }, 250);
    return () => {
      clearInterval(draw);
      clearInterval(retime);
      sub.close();
    };
  }

  private bootId: string | null = null;

  private onSamples(series: Record<string, [number, number][]>) {
    // a reboot restarts the device clock: drop every metric and the scroll position, not just the
    // metric that showed it, or the view stays on the old boot's times (review 2026-11-28 #13)
    if (mergeSamples(this.buf, series)) this.viewEnd = null;
  }

  private onStatus(s: LiveStatus) {
    if (s.boot_id && this.bootId && s.boot_id !== this.bootId) {
      this.buf.clear();
      this.viewEnd = null;
    }
    if (s.boot_id) this.bootId = s.boot_id;
    this.status = s;
  }

  private draw() {
    const latest: Record<string, number> = {};
    const next: Record<string, (number | null)[][]> = {};
    const liveEnd = this.end();
    for (const [m, b] of this.buf) {
      const end = b.t[b.t.length - 1];
      if (end === undefined) continue;
      const drop = lowerBound(b.t, end - this.keepS);
      if (drop) (b.t.splice(0, drop), b.v.splice(0, drop));
      latest[m] = b.v[b.v.length - 1]!;
      const right = this.viewEnd ?? liveEnd ?? end;
      const i = lowerBound(b.t, right - this.windowS);
      const j = lowerBound(b.t, right + 1e-9);
      next[m] = [b.t.slice(i, j), b.v.slice(i, j)];
    }
    this.latest = latest;
    this.liveEnd = liveEnd;
    if (!this.paused) this.frames = next;
  }

  /** Oldest device time still kept. */
  oldest(): number | null {
    let s: number | null = null;
    for (const b of this.buf.values()) if (b.t.length && (s === null || b.t[0]! < s)) s = b.t[0]!;
    return s;
  }

  /** Latest device time (s) seen on any metric. Read `frames` first to make a caller reactive. */
  end(): number | null {
    let e: number | null = null;
    for (const b of this.buf.values()) {
      const t = b.t[b.t.length - 1];
      if (t !== undefined && (e === null || t > e)) e = t;
    }
    return e;
  }

  /** Raw samples of one metric with t0 <= t < t1 (device seconds; up to the last 60 s are kept). */
  range(metric: string, t0: number, t1: number): { t: number[]; v: number[] } {
    const b = this.buf.get(metric);
    const out = { t: [] as number[], v: [] as number[] };
    if (!b) return out;
    const i = lowerBound(b.t, t0);
    const j = lowerBound(b.t, t1);
    out.t = b.t.slice(i, j);
    out.v = b.v.slice(i, j);
    return out;
  }

  /** Several metrics on one x axis (uPlot aligned data). Metrics share the device clock. */
  joined(metrics: string[]): (number | null)[][] {
    const parts = metrics.map((m) => this.frames[m] ?? [[], []]);
    if (parts.length === 1) return parts[0]!;
    // Merge on the union of timestamps; missing points stay null (spanGaps draws through them).
    const ts = [...new Set(parts.flatMap((p) => p[0] as number[]))].sort((a, b) => a - b);
    const idx = new Map(ts.map((t, i) => [t, i]));
    const out: (number | null)[][] = [ts, ...parts.map(() => new Array<number | null>(ts.length).fill(null))];
    parts.forEach((p, k) => (p[0] as number[]).forEach((t, i) => (out[k + 1]![idx.get(t)!] = p[1]![i] ?? null)));
    return out;
  }
}


/** First index with a[i] >= x (a sorted ascending). */
function lowerBound(a: number[], x: number): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid]! < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
