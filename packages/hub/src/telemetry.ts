/**
 * Bounded in-memory telemetry storage and loss accounting.
 *
 * Three clocks are kept apart on purpose:
 *   - t_dev_us: device monotonic time (µs since that device's boot)
 *   - boot_id:  which boot the device time belongs to
 *   - t_hub_ms: Hub wall-clock time when the batch arrived
 */
import type { MetricDef, TelemetryMsg } from "@knobwire/protocol";

export interface Sample {
  boot: string;
  t_dev_us: number;
  t_hub_ms: number;
  v: number;
}

/** Fixed-capacity ring buffer; overwrites the oldest entry when full. */
export class RingBuffer<T> {
  private buf: (T | undefined)[];
  private head = 0; // next write index
  private len = 0;

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) throw new Error("capacity must be > 0");
    this.buf = new Array<T | undefined>(capacity);
  }

  push(v: T): void {
    this.buf[this.head] = v;
    this.head = (this.head + 1) % this.capacity;
    if (this.len < this.capacity) this.len++;
  }

  get size(): number {
    return this.len;
  }

  /** Oldest to newest. */
  toArray(): T[] {
    const out: T[] = [];
    const start = (this.head - this.len + this.capacity) % this.capacity;
    for (let i = 0; i < this.len; i++) out.push(this.buf[(start + i) % this.capacity] as T);
    return out;
  }

  /** Newest `n` entries, oldest first. */
  last(n: number): T[] {
    const all = this.toArray();
    return n >= all.length ? all : all.slice(all.length - n);
  }

  clear(): void {
    this.buf = new Array<T | undefined>(this.capacity);
    this.head = 0;
    this.len = 0;
  }
}

export interface TelemetryStats {
  batches: number;
  samples: number;
  /** Batches missing according to seq gaps (network / transport loss). */
  missing_batches: number;
  /** Samples the device reported dropping locally (buffer overflow). */
  device_dropped: number;
  /** Batches that arrived with seq <= last seen (duplicates / reordering). */
  out_of_order: number;
  last_seq: number | null;
  boot: string | null;
  boots_seen: number;
  /** Batch for an unknown metric index (schema mismatch). */
  unknown_metric: number;
  /** Estimated offset hub_ms - device_ms for the current boot (min over batches). */
  clock_offset_ms: number | null;
  last_batch_hub_ms: number | null;
  /** Newest device timestamp seen in the current boot (µs). */
  last_t_dev_us: number | null;
}

export type SampleListener = (metricId: string, samples: readonly Sample[]) => void;

export class DeviceTelemetry {
  private series = new Map<string, RingBuffer<Sample>>();
  /** Called for every accepted batch, per metric (used by captures). */
  readonly listeners = new Set<SampleListener>();
  private metrics: MetricDef[] = [];
  readonly stats: TelemetryStats = {
    batches: 0,
    samples: 0,
    missing_batches: 0,
    device_dropped: 0,
    out_of_order: 0,
    last_seq: null,
    boot: null,
    boots_seen: 0,
    unknown_metric: 0,
    clock_offset_ms: null,
    last_batch_hub_ms: null,
    last_t_dev_us: null,
  };

  /**
   * Estimated current device time (µs) for the current boot. Two lower bounds, and the later one
   * wins: the newest sample plus the Hub time since its batch arrived (low by that batch's
   * latency), and Hub time minus the clock offset (low by the fastest batch's latency). On a busy
   * machine the last batch can be tens of ms late; a capture started right after a change then
   * took in samples from before the change (CI 2026-12-01).
   */
  estimateDeviceNowUs(hubNowMs: number): number | null {
    const s = this.stats;
    if (s.last_t_dev_us === null || s.last_batch_hub_ms === null) return null;
    const fromLast = s.last_t_dev_us + (hubNowMs - s.last_batch_hub_ms) * 1000;
    const fromOffset = s.clock_offset_ms !== null ? (hubNowMs - s.clock_offset_ms) * 1000 : -Infinity;
    return Math.max(fromLast, fromOffset);
  }

  constructor(private readonly capacityPerMetric: number) {}

  /** Samples kept per metric (older ones are overwritten). */
  get capacity(): number {
    return this.capacityPerMetric;
  }

  setMetrics(metrics: MetricDef[]): void {
    this.metrics = metrics;
    for (const m of metrics) {
      if (!this.series.has(m.id)) this.series.set(m.id, new RingBuffer<Sample>(this.capacityPerMetric));
    }
    // drop rings of metrics the new schema no longer has: a device sending ever-new metric ids
    // must not grow memory without bound (Codex review 2026-12-01)
    const keep = new Set(metrics.map((m) => m.id));
    for (const id of [...this.series.keys()]) if (!keep.has(id)) this.series.delete(id);
  }

  ingest(msg: TelemetryMsg, hubNowMs: number): void {
    const s = this.stats;
    if (msg.boot !== s.boot) {
      // New boot: sequence restarts, clocks are unrelated to the previous boot.
      s.boot = msg.boot;
      s.boots_seen++;
      s.last_seq = null;
      s.clock_offset_ms = null;
      s.last_t_dev_us = null;
    }
    if (s.last_seq !== null) {
      if (msg.seq <= s.last_seq) {
        s.out_of_order++;
        return; // drop duplicates/reordered batches; keeps per-boot time monotonic
      }
      s.missing_batches += msg.seq - s.last_seq - 1;
    }
    s.last_seq = msg.seq;
    s.batches++;
    s.device_dropped += msg.drop;
    s.last_batch_hub_ms = hubNowMs;

    // Lower bound of the offset: a sample can't arrive before it was taken. Use the batch's newest
    // sample: t0 is its oldest, which added the batch length (and any backlog sent after a
    // reconnect) to the offset; as tighter batches lowered it, data archived earlier ended up
    // shifted against data archived later (review 2026-11-28 #6).
    let newestUs = msg.t0;
    for (const [, dts] of msg.s) for (const d of dts) if (msg.t0 + d > newestUs) newestUs = msg.t0 + d;
    const off = hubNowMs - newestUs / 1000;
    s.clock_offset_ms = s.clock_offset_ms === null ? off : Math.min(s.clock_offset_ms, off);

    for (const [idx, dts, vals] of msg.s) {
      const def = this.metrics[idx];
      if (!def || dts.length !== vals.length) {
        s.unknown_metric++;
        continue;
      }
      const ring = this.series.get(def.id)!;
      const batch: Sample[] = [];
      for (let i = 0; i < vals.length; i++) {
        const smp = { boot: msg.boot, t_dev_us: msg.t0 + dts[i]!, t_hub_ms: hubNowMs, v: vals[i]! };
        ring.push(smp);
        batch.push(smp);
        if (s.last_t_dev_us === null || smp.t_dev_us > s.last_t_dev_us) s.last_t_dev_us = smp.t_dev_us;
        this.countRate(def.id, msg.boot, smp.t_dev_us);
      }
      s.samples += vals.length;
      for (const l of this.listeners) l(def.id, batch);
    }
  }

  /**
   * Measured sample rate per metric (Hz, device clock), over windows of about 2 s. A metric
   * that has sent nothing is absent. Declared rates (rate_hz) can differ from what arrives.
   */
  measuredRates(): Record<string, number> {
    const now = this.stats.last_t_dev_us;
    const out: Record<string, number> = {};
    for (const [id, hz] of this.rateHz) {
      const a = this.rateAcc.get(id);
      // a stream that stopped (e.g. switched off) is no longer "sending"
      if (a && a.boot === this.stats.boot && now !== null && now - a.t1 < 3_000_000) out[id] = hz;
    }
    return out;
  }

  private rateHz = new Map<string, number>();
  private rateAcc = new Map<string, { boot: string; n: number; t0: number; t1: number }>();
  private countRate(id: string, boot: string, t: number): void {
    let a = this.rateAcc.get(id);
    if (!a || a.boot !== boot || t < a.t1) {
      this.rateAcc.set(id, { boot, n: 1, t0: t, t1: t });
      return;
    }
    a.n++;
    a.t1 = t;
    if (a.t1 - a.t0 >= 2_000_000) {
      this.rateHz.set(id, (a.n - 1) / ((a.t1 - a.t0) / 1e6));
      this.rateAcc.set(id, { boot, n: 1, t0: t, t1: t });
    }
  }

  get(metricId: string, limit: number): Sample[] | null {
    const r = this.series.get(metricId);
    return r ? r.last(limit) : null;
  }

  latest(): Record<string, Sample | null> {
    const out: Record<string, Sample | null> = {};
    for (const [id, r] of this.series) out[id] = r.last(1)[0] ?? null;
    return out;
  }
}
