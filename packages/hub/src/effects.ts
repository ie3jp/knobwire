/**
 * Change effects: for every applied param change, the Hub compares each metric in the seconds
 * before the change with the seconds after it, from raw samples (not the decimated live stream).
 *
 * The "before" window is summarised at the moment of the change (those samples are already in
 * the ring buffer and could be overwritten later). The "after" window is summarised once it has
 * passed. Results are stored with the history entry, so they survive a reload and are the same
 * for every client (Dashboard, CLI, MCP).
 *
 * Numbers are observations, not verdicts: the windows are short and the samples correlated.
 */
import type { DeviceTelemetry, Sample } from "./telemetry.js";

export interface EffectWindows {
  beforeMs: number;
  settleMs: number;
  afterMs: number;
}

export const DEFAULT_EFFECT_WINDOWS: EffectWindows = { beforeMs: 5000, settleMs: 1000, afterMs: 5000 };

export interface WindowStats {
  n: number;
  mean: number;
  /** population standard deviation */
  std: number;
  min: number;
  max: number;
  /** effective rate from device timestamps (median interval) */
  rate_hz: number | null;
  /** samples missing inside the window, from intervals > 1.5 × median */
  missing: number;
}

export interface MetricEffect {
  before: WindowStats | null;
  after: WindowStats | null;
}

export interface ChangeEffect {
  /** pending: the "after" window has not passed yet. done: both windows complete. partial: the
   * after window is shorter than asked (device went offline or rebooted). unavailable: no data. */
  status: "pending" | "done" | "partial" | "unavailable";
  /** device time of the change (µs, current boot) */
  t_dev_us: number | null;
  boot: string | null;
  windows: { before_ms: number; settle_ms: number; after_ms: number };
  /** another change happened inside the "before" window, so "before" is not a clean baseline */
  overlap_before: boolean;
  /** another change happened before the "after" window ended, so "after" mixes two changes */
  interrupted: boolean;
  metrics: Record<string, MetricEffect>;
}

/** Stats of the samples with t in [from, to) (device µs, one boot). */
export function windowStats(samples: readonly Sample[], boot: string, fromUs: number, toUs: number): WindowStats | null {
  const t: number[] = [];
  const v: number[] = [];
  for (const s of samples) {
    if (s.boot !== boot || s.t_dev_us < fromUs || s.t_dev_us >= toUs || !Number.isFinite(s.v)) continue;
    t.push(s.t_dev_us);
    v.push(s.v);
  }
  const n = v.length;
  if (!n) return null;
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const x of v) {
    sum += x;
    if (x < min) min = x;
    if (x > max) max = x;
  }
  const mean = sum / n;
  let m2 = 0;
  for (const x of v) m2 += (x - mean) ** 2;
  let rate: number | null = null;
  let missing = 0;
  if (n > 2) {
    const dts: number[] = [];
    for (let i = 1; i < n; i++) if (t[i]! > t[i - 1]!) dts.push(t[i]! - t[i - 1]!);
    if (dts.length) {
      const sorted = [...dts].sort((a, b) => a - b);
      const med = sorted[Math.floor(sorted.length / 2)]!;
      rate = 1e6 / med;
      for (const d of dts) if (d > 1.5 * med) missing += Math.round(d / med) - 1;
    }
  }
  return { n, mean, std: Math.sqrt(m2 / n), min, max, rate_hz: rate, missing };
}

interface Pending {
  historyId: number;
  /** every history entry of one applied set (they share one comparison) */
  ids: number[];
  deviceId: string;
  effect: ChangeEffect;
  tel: DeviceTelemetry;
  metrics: string[];
  timer: NodeJS.Timeout;
}

export class EffectTracker {
  private pending = new Map<number, Pending>();
  /** Last change per device (device µs + boot), to flag overlapping windows. */
  private lastChange = new Map<string, { t: number; boot: string; historyId: number }>();

  constructor(
    private readonly save: (historyId: number, e: ChangeEffect) => void,
    readonly windows: EffectWindows = DEFAULT_EFFECT_WINDOWS,
    /** extra wait after the window so the last batch has arrived */
    private readonly graceMs = 600,
  ) {}

  /**
   * Call right after the device confirmed a change. `ids` are the history entries of one applied
   * set of params: one comparison is made for the set and stored on each of them.
   */
  noteChange(ids: number | number[], deviceId: string, tel: DeviceTelemetry | undefined, metrics: string[], hubNowMs = Date.now(), startedHubMs = hubNowMs): ChangeEffect {
    const all = Array.isArray(ids) ? ids : [ids];
    const historyId = all[0]!;
    const saveAll = (e: ChangeEffect) => all.forEach((h) => this.save(h, e));
    const w = this.windows;
    const base: ChangeEffect = {
      status: "unavailable",
      t_dev_us: null,
      boot: null,
      windows: { before_ms: w.beforeMs, settle_ms: w.settleMs, after_ms: w.afterMs },
      overlap_before: false,
      interrupted: false,
      metrics: {},
    };
    const t = tel?.estimateDeviceNowUs(hubNowMs) ?? null;
    const boot = tel?.stats.boot ?? null;
    if (!tel || t === null || boot === null) {
      saveAll(base);
      return base;
    }
    const e: ChangeEffect = { ...base, status: "pending", t_dev_us: Math.round(t), boot };

    const prev = this.lastChange.get(deviceId);
    if (prev && prev.boot === boot) {
      if (t - prev.t < w.beforeMs * 1000) e.overlap_before = true;
      const p = this.pending.get(prev.historyId);
      if (p && t - prev.t < (w.settleMs + w.afterMs) * 1000) p.effect.interrupted = true;
    }
    this.lastChange.set(deviceId, { t, boot, historyId });

    // A set of several params takes one RPC each: "before" ends when the first one was sent, so
    // it holds no samples taken after a change (Codex review 2026-12-01).
    const tStart = t - Math.max(0, hubNowMs - startedHubMs) * 1000;
    for (const m of metrics) {
      const before = windowStats(tel.get(m, Number.MAX_SAFE_INTEGER) ?? [], boot, tStart - w.beforeMs * 1000, tStart);
      e.metrics[m] = { before, after: null };
    }
    saveAll(e);
    const timer = setTimeout(() => this.finish(historyId), w.settleMs + w.afterMs + this.graceMs);
    timer.unref?.();
    const p: Pending = { historyId, ids: all, deviceId, effect: e, tel, metrics, timer };
    for (const h of all) this.pending.set(h, p);
    return e;
  }

  private finish(historyId: number): void {
    const p = this.pending.get(historyId);
    if (!p) return;
    for (const h of p.ids) this.pending.delete(h);
    const e = p.effect;
    const w = this.windows;
    const from = e.t_dev_us! + w.settleMs * 1000;
    const to = from + w.afterMs * 1000;
    const sameBoot = p.tel.stats.boot === e.boot;
    // after a reboot the old boot's samples are still in the ring (windowStats keeps only e.boot):
    // use what was recorded before it as a partial result instead of discarding it (review
    // 2026-11-28 #7); the window can only be complete if the device stayed on the same boot
    const reached = sameBoot && (p.tel.stats.last_t_dev_us ?? 0) >= to - 50_000; // within one batch
    let any = false;
    let covered = true;
    for (const m of p.metrics) {
      const ring = p.tel.get(m, Number.MAX_SAFE_INTEGER) ?? [];
      // a fast metric's ring may no longer reach back to the window's start: the result covers
      // only part of the window, so it must not be reported as complete (Codex review 2026-12-01)
      const oldest = ring.find((x) => x.boot === e.boot)?.t_dev_us;
      if (ring.length >= p.tel.capacity && oldest !== undefined && oldest > from + 50_000) covered = false;
      const after = windowStats(ring, e.boot!, from, to);
      e.metrics[m] = { before: e.metrics[m]?.before ?? null, after };
      if (after) any = true;
    }
    e.status = !any ? "unavailable" : reached && covered ? "done" : "partial";
    for (const h of p.ids) this.save(h, e);
  }

  /**
   * Something changed the device's params outside an applied set (a rolled-back set, a change made
   * on the device itself): comparisons still measuring their "after" window are marked interrupted,
   * so their result is not read as the effect of their own change alone (Codex review 2026-12-01).
   */
  noteDisturbance(deviceId: string): void {
    for (const p of new Set(this.pending.values())) if (p.deviceId === deviceId) p.effect.interrupted = true;
  }

  /** Effects still waiting for their "after" window (served from memory). */
  pendingOf(historyId: number): ChangeEffect | undefined {
    return this.pending.get(historyId)?.effect;
  }

  forgetDevice(deviceId: string): void {
    this.lastChange.delete(deviceId);
    for (const [id, p] of this.pending) {
      if (p.deviceId !== deviceId) continue;
      clearTimeout(p.timer);
      this.pending.delete(id);
    }
  }

  /** Finish everything now (Hub shutdown): what has arrived so far is stored as partial. */
  flush(): void {
    for (const p of new Set(this.pending.values())) {
      clearTimeout(p.timer);
      this.finish(p.historyId);
    }
  }
}
