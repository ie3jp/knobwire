/**
 * Capture sessions: record selected metrics of one device for a time window, with the
 * context needed to reproduce and compare (device, fw, schema hash, param snapshot,
 * sampling conditions, loss counters). Recording happens in memory (bounded) and is
 * written to SQLite when the capture stops.
 */
import type { Scalar } from "@knobwire/protocol";
import { randomHex } from "@knobwire/protocol/crypto";
import { decimate, seriesStats, type SeriesStats } from "./analysis.js";
import type { DeviceTelemetry, Sample, SampleListener } from "./telemetry.js";
import type { CaptureRecord, Store, StoredSeries } from "./store.js";

interface ActiveCapture {
  rec: CaptureRecord;
  tel: DeviceTelemetry;
  listener: SampleListener;
  data: Map<string, { t: number[]; v: number[]; boots: { from: number; boot: string }[] }>;
  total: number;
  timer: NodeJS.Timeout | null;
  startStats: { missing_batches: number; device_dropped: number; out_of_order: number; boots_seen: number; boot: string | null };
}

export class CaptureError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

export interface CaptureSummary {
  capture: CaptureRecord;
  stats: Record<string, SeriesStats>;
}

export class CaptureManager {
  private active = new Map<string, ActiveCapture>();

  constructor(
    private readonly store: Store,
    /** Upper bound of samples held in memory per capture. */
    private readonly maxSamples = 5_000_000,
    /** Concurrent recordings allowed per device and in total (memory bound). */
    private readonly maxActivePerDevice = 4,
    private readonly maxActiveTotal = 16,
  ) {
    const n = store.recoverCaptures();
    if (n) console.warn(`captures: marked ${n} unfinished capture(s) as truncated`);
  }

  isActive(id: string): boolean {
    return this.active.has(id);
  }

  start(args: {
    deviceId: string;
    tel: DeviceTelemetry;
    metrics: string[];
    params: Record<string, Scalar>;
    fw: string | null;
    schemaHash: string | null;
    sampleRates: Record<string, number | undefined>;
    durationMs?: number;
    label?: string;
    actor: string;
  }): CaptureRecord {
    const mine = [...this.active.values()].filter((c) => c.rec.device_id === args.deviceId).length;
    if (mine >= this.maxActivePerDevice || this.active.size >= this.maxActiveTotal)
      throw new CaptureError("too_many_captures", `at most ${this.maxActivePerDevice} recordings per device and ${this.maxActiveTotal} in total; stop one first`);
    const s = args.tel.stats;
    // Samples produced before the capture started can still be in flight (one batch period).
    // Drop them using an estimate of the device clock at start.
    const startDevUs = args.tel.estimateDeviceNowUs(Date.now());
    const startBoot = s.boot;
    const rec: CaptureRecord = {
      id: randomHex(6),
      device_id: args.deviceId,
      label: args.label ?? null,
      status: "recording",
      started_at: Date.now(),
      stopped_at: null,
      duration_ms: args.durationMs ?? null,
      fw: args.fw,
      schema_hash: args.schemaHash,
      params: { ...args.params },
      metrics: [...args.metrics],
      meta: { nominal_rate_hz: args.sampleRates, boot_at_start: s.boot, start_t_dev_us_est: startDevUs },
      created_by: args.actor,
    };
    const data: ActiveCapture["data"] = new Map(args.metrics.map((m) => [m, { t: [], v: [], boots: [] }]));
    const ac: ActiveCapture = {
      rec,
      tel: args.tel,
      data,
      total: 0,
      timer: null,
      startStats: { missing_batches: s.missing_batches, device_dropped: s.device_dropped, out_of_order: s.out_of_order, boots_seen: s.boots_seen, boot: s.boot },
      listener: (metricId: string, samples: readonly Sample[]) => {
        const d = data.get(metricId);
        if (!d) return;
        for (const smp of samples) {
          if (startDevUs !== null && smp.boot === startBoot && smp.t_dev_us < startDevUs) continue;
          if (ac.total >= this.maxSamples) {
            void this.stop(rec.id, "truncated");
            return;
          }
          const last = d.boots[d.boots.length - 1];
          if (!last || last.boot !== smp.boot) d.boots.push({ from: d.v.length, boot: smp.boot });
          d.t.push(smp.t_dev_us);
          d.v.push(smp.v);
          ac.total++;
        }
      },
    };
    args.tel.listeners.add(ac.listener);
    if (args.durationMs) ac.timer = setTimeout(() => void this.stop(rec.id), args.durationMs);
    this.store.insertCapture(rec);
    this.active.set(rec.id, ac);
    return rec;
  }

  stop(id: string, status: "done" | "truncated" = "done"): CaptureRecord {
    const ac = this.active.get(id);
    if (!ac) {
      const rec = this.store.getCapture(id);
      if (!rec) throw new CaptureError("unknown_capture");
      return rec; // already stopped: idempotent
    }
    if (ac.timer) clearTimeout(ac.timer);
    ac.tel.listeners.delete(ac.listener);
    const s = ac.tel.stats;
    ac.rec.status = status;
    ac.rec.stopped_at = Date.now();
    ac.rec.meta = {
      ...ac.rec.meta,
      samples: ac.total,
      // Loss observed on the device link while the capture was running.
      missing_batches: s.missing_batches - ac.startStats.missing_batches,
      device_dropped: s.device_dropped - ac.startStats.device_dropped,
      out_of_order: s.out_of_order - ac.startStats.out_of_order,
      // The first boot seen after capture start is not a reboot if none was known yet.
      reboots: Math.max(0, s.boots_seen - ac.startStats.boots_seen - (ac.startStats.boot === null ? 1 : 0)),
    };
    const series: StoredSeries[] = [...ac.data].map(([metric_id, d]) => ({
      metric_id,
      t_dev_us: Float64Array.from(d.t),
      v: Float64Array.from(d.v),
      boots: d.boots,
    }));
    try {
      this.store.finishCapture(ac.rec, series);
    } catch (e) {
      // Saving failed (disk full…): keep the capture recording with its samples, so a later stop
      // can save it (Codex review 2026-12-01).
      ac.rec.status = "recording";
      ac.rec.stopped_at = null;
      ac.tel.listeners.add(ac.listener);
      throw e;
    }
    this.active.delete(id);
    return ac.rec;
  }

  stopDevice(deviceId: string): void {
    for (const [id, c] of [...this.active]) if (c.rec.device_id === deviceId) this.stop(id, "truncated");
  }

  /** Called by the Hub after every param change, so captures can say the params moved under them. */
  noteParamChange(deviceId: string, paramId: string): void {
    for (const c of this.active.values()) {
      if (c.rec.device_id !== deviceId) continue;
      const m = c.rec.meta as { params_changed?: string[] };
      const list = (m.params_changed ??= []);
      if (!list.includes(paramId)) list.push(paramId);
    }
  }

  stopAll(): void {
    for (const id of [...this.active.keys()]) this.stop(id, "truncated");
  }

  get(id: string): CaptureRecord {
    const rec = this.store.getCapture(id);
    if (!rec) throw new CaptureError("unknown_capture");
    return rec;
  }

  private requireDone(id: string): CaptureRecord {
    const rec = this.get(id);
    if (rec.status === "recording") throw new CaptureError("capture_recording", "stop the capture first");
    return rec;
  }

  series(id: string, metrics?: string[], maxPoints = 2000) {
    const rec = this.requireDone(id);
    const unknown = metrics?.filter((m) => !rec.metrics.includes(m)) ?? [];
    if (unknown.length) throw new CaptureError("unknown_metric", unknown.join(", "));
    return {
      capture: rec,
      series: Object.fromEntries(
        this.store.captureSeries(id, metrics).map((s) => {
          const idx = decimate(Array.from({ length: s.v.length }, (_, i) => i), maxPoints);
          // boot segments point into the returned (thinned) arrays, not the stored ones (Codex review 2026-12-01)
          const at = (from: number) => {
            const k = idx.findIndex((i) => i >= from);
            return k < 0 ? idx.length : k;
          };
          const boots = s.boots.map((b) => ({ ...b, from: at(b.from) }));
          return [s.metric_id, { n: s.v.length, decimated: idx.length < s.v.length, t_dev_us: idx.map((i) => s.t_dev_us[i]!), v: idx.map((i) => s.v[i]!), boots }];
        }),
      ),
    };
  }

  analyze(id: string, metrics?: string[]): CaptureSummary {
    const rec = this.requireDone(id);
    const stats: Record<string, SeriesStats> = {};
    for (const s of this.store.captureSeries(id, metrics)) stats[s.metric_id] = seriesStats(Array.from(s.v), Array.from(s.t_dev_us));
    return { capture: rec, stats };
  }

  compare(a: string, b: string, metrics?: string[]) {
    const A = this.analyze(a, metrics);
    const B = this.analyze(b, metrics);
    const keys = new Set([...Object.keys(A.capture.params), ...Object.keys(B.capture.params)]);
    const param_changes: Record<string, { a: Scalar | null; b: Scalar | null }> = {};
    for (const k of keys) {
      const va = A.capture.params[k] ?? null;
      const vb = B.capture.params[k] ?? null;
      if (va !== vb) param_changes[k] = { a: va, b: vb };
    }
    const fields = ["count", "mean", "std", "rms", "min", "max", "p05", "p50", "p95", "sample_rate_hz"] as const;
    const metricsCmp: Record<string, Record<string, { a: number | null; b: number | null; delta: number | null; ratio: number | null }>> = {};
    for (const m of Object.keys(A.stats)) {
      const sa = A.stats[m]!;
      const sb = B.stats[m];
      if (!sb) continue;
      metricsCmp[m] = {};
      const scale = Math.max(Math.abs(sa.min ?? 0), Math.abs(sa.max ?? 0), Math.abs(sb.min ?? 0), Math.abs(sb.max ?? 0)) || 1;
      for (const f of fields) {
        const va = sa[f];
        const vb = sb[f];
        metricsCmp[m][f] = {
          a: va,
          b: vb,
          delta: va !== null && vb !== null ? vb - va : null,
          // A ratio against a value that is ~0 relative to the signal's range (e.g. the mean of a sine) is noise.
          ratio: va !== null && vb !== null && Math.abs(va) > 1e-9 * scale ? vb / va : null,
        };
      }
    }
    const warnings: string[] = [];
    if (A.capture.device_id !== B.capture.device_id) warnings.push("captures are from different devices");
    if (A.capture.fw !== B.capture.fw) warnings.push(`firmware differs (${A.capture.fw} vs ${B.capture.fw})`);
    if (A.capture.schema_hash !== B.capture.schema_hash) warnings.push("schema differs");
    for (const c of [A.capture, B.capture]) {
      const m = c.meta as { missing_batches?: number; device_dropped?: number; reboots?: number };
      if ((m.missing_batches ?? 0) > 0 || (m.device_dropped ?? 0) > 0) warnings.push(`capture ${c.id} has data loss (missing_batches=${m.missing_batches}, device_dropped=${m.device_dropped})`);
      if ((m.reboots ?? 0) > 0) warnings.push(`device rebooted during capture ${c.id}`);
      const changed = (c.meta as { params_changed?: string[] }).params_changed;
      if (changed?.length) warnings.push(`params changed during capture ${c.id} (${changed.join(", ")}); its param snapshot is from the start only`);
    }
    return { a: A.capture, b: B.capture, param_changes, metrics: metricsCmp, warnings };
  }

  /** CSV with one row per sample: metric,boot,t_dev_us,value. */
  csv(id: string, metrics?: string[]): string {
    this.requireDone(id);
    const lines = ["metric,boot,t_dev_us,value"];
    for (const s of this.store.captureSeries(id, metrics)) {
      let bi = 0;
      for (let i = 0; i < s.v.length; i++) {
        while (bi + 1 < s.boots.length && s.boots[bi + 1]!.from <= i) bi++;
        lines.push(`${csvCell(s.metric_id)},${csvCell(s.boots[bi]?.boot ?? "")},${s.t_dev_us[i]},${s.v[i]}`);
      }
    }
    return lines.join("\n") + "\n";
  }
}

/** A text cell that a spreadsheet will not split or run as a formula (ids are validated too; this is the second line of defence). */
export function csvCell(v: string): string {
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\n\r]/.test(safe) || safe !== v ? `"${safe.replace(/"/g, '""')}"` : safe;
}
