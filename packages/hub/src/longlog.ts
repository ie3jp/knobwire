/**
 * Long logs: record every sample of selected metrics to disk for hours or days, until stopped.
 *
 * Unlike captures (held in memory until stop, bounded) and the archive (reduced, 24 h), long
 * logs write raw samples to SQLite every few seconds, so a crash loses at most one flush period
 * and the length is bounded only by disk. They live in a separate `*-logs.db` next to the Hub DB.
 *
 * Time axis: Hub wall time (device µs + the boot's clock offset), like the archive, so a log
 * spanning reboots stays on one axis and lines up with the change history.
 *
 * Storage: one row per (log, metric, flush) holding n samples as [dt u32 µs from t0][v f32]
 * (8 bytes per sample). The total size is capped like a ring buffer: past the cap the oldest rows
 * (of any log) are deleted and recording goes on. Logs left with no data are removed.
 */
import type Database from "better-sqlite3";
import { openPrivateDb } from "./store.js";
import { randomHex } from "@knobwire/protocol/crypto";
import type { Scalar } from "@knobwire/protocol";
import type { DeviceTelemetry } from "./telemetry.js";

export interface LongLogOptions {
  /** SQLite path, or ":memory:" */
  path: string;
  /**
   * Total sample data of all logs (bytes, 8 per sample); beyond it the oldest samples are deleted
   * (recording goes on). This counts the samples only, not SQLite pages, indexes, the WAL or log
   * metadata, and deleting rows does not shrink the file: the file on disk is larger than this
   * (review 2026-11-28 #10). Leave room for that when choosing it.
   */
  maxBytes: number;
  /** how often buffered samples are written (ms) */
  flushMs: number;
}

export const DEFAULT_LONGLOG: Omit<LongLogOptions, "path"> = { maxBytes: 5 * 1024 ** 3, flushMs: 5000 };

export type LongLogStatus = "recording" | "done" | "stopped";

export interface LongLogRecord {
  id: string;
  device_id: string;
  metrics: string[];
  /** Hub wall time (ms) */
  started_at: number;
  /** planned end (ms), or null = until stopped */
  ends_at: number | null;
  stopped_at: number | null;
  status: LongLogStatus;
  label: string | null;
  fw: string | null;
  schema_hash: string | null;
  params: Record<string, Scalar>;
  rates_hz: Record<string, number | null>;
  started_by: string;
  samples: number;
  bytes: number;
  /** samples deleted because the size cap was reached (oldest first) */
  dropped: number;
  /** first and last sample times (Hub ms); first_t moves forward when old data is deleted */
  first_t: number | null;
  last_t: number | null;
}

export interface LongLogSeries {
  /** true: every sample in range; false: min/max per bucket (more samples than max_points) */
  raw: boolean;
  bucket_ms: number | null;
  t: number[];
  min: number[];
  max: number[];
  mean: number[];
  n: number;
}

/** Shortest decimal that reads back as the same f32 (51.54044 instead of 51.54043960571289): no precision is lost. */
export function f32str(v: number): string {
  if (!Number.isFinite(v)) return String(v);
  for (let p = 6; p <= 9; p++) {
    const s = v.toPrecision(p);
    if (Math.fround(Number(s)) === v) return String(Number(s));
  }
  return String(v);
}

export class LongLogError extends Error {
  constructor(
    readonly status: 404 | 409,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}

interface Active {
  rec: LongLogRecord;
  want: Set<string>;
  buf: Map<string, { t: number[]; v: number[] }>; // metric -> pending samples (t in Hub µs)
  /**
   * Clock offset fixed for this log while the device stays on one boot. The live estimate only
   * ever drops (it tightens as faster batches arrive); applying each new value would move later
   * samples onto times already written and make the log's time run backward (CI 2026-12-01).
   */
  pin?: { boot: string | null; off: number };
}

const REC = 8;
const MAX_ROW_SPAN_US = 0xffffffff; // dt must fit u32 µs (~71 min); flushes are far shorter

export class LongLogManager {
  private db: Database.Database;
  private active = new Map<string, Active>();
  private attached = new WeakSet<DeviceTelemetry>();
  private timer: NodeJS.Timeout;
  private totalBytes: number;
  readonly opts: LongLogOptions;

  constructor(opts: Partial<LongLogOptions> & { path: string }) {
    this.opts = { ...DEFAULT_LONGLOG, ...opts };
    this.db = openPrivateDb(this.opts.path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS logs (id TEXT PRIMARY KEY, rec TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS chunks (
        log_id TEXT NOT NULL, metric_id TEXT NOT NULL, t0_us INTEGER NOT NULL, t1_us INTEGER NOT NULL,
        n INTEGER NOT NULL, vmin REAL NOT NULL, vmax REAL NOT NULL, vsum REAL NOT NULL, data BLOB NOT NULL,
        PRIMARY KEY (log_id, metric_id, t0_us));
    `);
    // logs that were recording when the Hub stopped continue (the gap is simply missing data);
    // samples resume when the device comes online again (attachDevice)
    for (const r of this.all()) if (r.status === "recording") this.active.set(r.id, { rec: r, want: new Set(r.metrics), buf: new Map() });
    this.totalBytes = this.all().reduce((s, r) => s + r.bytes, 0);
    this.timer = setInterval(() => this.flush(), this.opts.flushMs);
    this.timer.unref?.();
  }

  private all(): LongLogRecord[] {
    return (this.db.prepare("SELECT rec FROM logs").all() as { rec: string }[]).map((r) => JSON.parse(r.rec) as LongLogRecord);
  }
  private save(r: LongLogRecord): void {
    this.db.prepare("INSERT OR REPLACE INTO logs (id, rec) VALUES (?, ?)").run(r.id, JSON.stringify(r));
  }

  list(device?: string): LongLogRecord[] {
    return this.all()
      .filter((r) => !device || r.device_id === device)
      .map((r) => this.active.get(r.id)?.rec ?? r)
      .sort((a, b) => b.started_at - a.started_at);
  }

  get(id: string): LongLogRecord {
    const a = this.active.get(id);
    if (a) return a.rec;
    const row = this.db.prepare("SELECT rec FROM logs WHERE id = ?").get(id) as { rec: string } | undefined;
    if (!row) throw new LongLogError(404, "not_found", `long log ${id}`);
    return JSON.parse(row.rec) as LongLogRecord;
  }

  get usedBytes(): number {
    return this.totalBytes;
  }

  isRecording(device: string): boolean {
    return [...this.active.values()].some((a) => a.rec.device_id === device);
  }

  /** Start recording. `tel` is the device's telemetry (kept across reconnects). */
  start(o: {
    deviceId: string;
    tel: DeviceTelemetry;
    metrics: string[];
    durationMs?: number;
    label?: string;
    fw: string | null;
    schemaHash: string | null;
    params: Record<string, Scalar>;
    rates: Record<string, number | null>;
    actor: string;
    now?: number;
  }): LongLogRecord {
    if (this.isRecording(o.deviceId)) throw new LongLogError(409, "already_recording", "this device already has a long log running");
    const now = o.now ?? Date.now();
    const rec: LongLogRecord = {
      id: `ll_${randomHex(6)}`,
      device_id: o.deviceId,
      metrics: o.metrics,
      started_at: now,
      ends_at: o.durationMs ? now + o.durationMs : null,
      stopped_at: null,
      status: "recording",
      label: o.label ?? null,
      fw: o.fw,
      schema_hash: o.schemaHash,
      params: o.params,
      rates_hz: o.rates,
      started_by: o.actor,
      samples: 0,
      bytes: 0,
      dropped: 0,
      first_t: null,
      last_t: null,
    };
    this.save(rec);
    this.active.set(rec.id, { rec, want: new Set(o.metrics), buf: new Map() });
    this.attach(o.deviceId, o.tel);
    return rec;
  }

  /** Feed a device's samples to its running logs (call when it comes online; idempotent). */
  attachDevice(deviceId: string, tel: DeviceTelemetry): void {
    this.attach(deviceId, tel);
  }

  private attach(deviceId: string, tel: DeviceTelemetry): void {
    if (this.attached.has(tel)) return;
    this.attached.add(tel);
    tel.listeners.add((metric, samples) => {
      const live = tel.stats.clock_offset_ms;
      for (const a of this.active.values()) {
        if (a.rec.device_id !== deviceId || !a.want.has(metric)) continue;
        if (live !== null && (!a.pin || a.pin.boot !== tel.stats.boot)) a.pin = { boot: tel.stats.boot, off: live };
        const off = a.pin && a.pin.boot === tel.stats.boot ? a.pin.off : live;
        let b = a.buf.get(metric);
        if (!b) a.buf.set(metric, (b = { t: [], v: [] }));
        const startUs = a.rec.started_at * 1000;
        // timed logs end exactly at ends_at: samples after it are not kept, even though the flush
        // that stops the log can come up to flushMs later (review 2026-11-28 #9)
        const endUs = a.rec.ends_at !== null ? a.rec.ends_at * 1000 : Infinity;
        for (const s of samples) {
          if (!Number.isFinite(s.v)) continue;
          const t = off !== null ? s.t_dev_us + off * 1000 : s.t_hub_ms * 1000;
          if (t < startUs) continue; // batch in flight from before the start
          if (t > endUs) continue;
          b.t.push(t);
          b.v.push(s.v);
        }
      }
    });
  }

  stop(id: string, status: LongLogStatus = "stopped", now = Date.now()): LongLogRecord {
    const a = this.active.get(id);
    if (!a) {
      const r = this.get(id);
      throw new LongLogError(409, "not_recording", `long log ${id} is ${r.status}`);
    }
    this.flushOne(a);
    if (this.totalBytes > this.opts.maxBytes) this.trim();
    this.active.delete(id);
    a.rec.status = status;
    a.rec.stopped_at = now;
    this.save(a.rec);
    return a.rec;
  }

  delete(id: string): void {
    if (this.active.has(id)) throw new LongLogError(409, "recording", "stop the log before deleting it");
    const r = this.get(id);
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM chunks WHERE log_id = ?").run(id);
      this.db.prepare("DELETE FROM logs WHERE id = ?").run(id);
    })();
    this.totalBytes = Math.max(0, this.totalBytes - r.bytes);
  }

  /** Write buffered samples; end logs that reached their end time or the size cap. */
  flush(now = Date.now()): void {
    for (const a of [...this.active.values()]) {
      this.flushOne(a);
      if (a.rec.ends_at !== null && now >= a.rec.ends_at) this.stop(a.rec.id, "done", a.rec.ends_at);
    }
    if (this.totalBytes > this.opts.maxBytes) this.trim();
  }

  /** Delete the oldest rows (any log) until the total is back under 95 % of the cap. */
  private trim(): void {
    const target = this.opts.maxBytes * 0.95;
    const oldest = this.db.prepare("SELECT log_id, metric_id, t0_us, n, length(data) AS b FROM chunks ORDER BY t0_us LIMIT 500");
    const del = this.db.prepare("DELETE FROM chunks WHERE log_id = ? AND metric_id = ? AND t0_us = ?");
    const touched = new Set<string>();
    this.db.transaction(() => {
      while (this.totalBytes > target) {
        const rows = oldest.all() as { log_id: string; metric_id: string; t0_us: number; n: number; b: number }[];
        if (!rows.length) break;
        for (const r of rows) {
          if (this.totalBytes <= target) break;
          del.run(r.log_id, r.metric_id, r.t0_us);
          this.totalBytes -= r.b;
          const rec = this.active.get(r.log_id)?.rec ?? this.get(r.log_id);
          rec.samples -= r.n;
          rec.bytes -= r.b;
          rec.dropped += r.n;
          touched.add(r.log_id);
          if (!this.active.has(r.log_id)) this.save(rec);
        }
      }
      for (const id of touched) {
        const rec = this.active.get(id)?.rec ?? this.get(id);
        const f = (this.db.prepare("SELECT MIN(t0_us) AS t FROM chunks WHERE log_id = ?").get(id) as { t: number | null }).t;
        rec.first_t = f === null ? null : f / 1000;
        if (f === null && !this.active.has(id)) this.db.prepare("DELETE FROM logs WHERE id = ?").run(id);
        else this.save(rec);
      }
    })();
  }

  private flushOne(a: Active): void {
    const put = this.db.prepare(
      "INSERT OR REPLACE INTO chunks (log_id, metric_id, t0_us, t1_us, n, vmin, vmax, vsum, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    // Totals change only after the transaction commits: if a write fails (disk full), SQLite rolls
    // back and the samples stay buffered for the next flush, with nothing counted twice or lost
    // (Codex review 2026-12-01).
    let samples = 0;
    let bytes = 0;
    let first = a.rec.first_t;
    let last = a.rec.last_t;
    this.db.transaction(() => {
      for (const [metric, b] of a.buf) {
        if (!b.t.length) continue;
        // samples arrive in order per boot; sort to be safe (a reconnect can interleave batches)
        const idx = b.t.map((_, i) => i).sort((x, y) => b.t[x]! - b.t[y]!);
        let i = 0;
        while (i < idx.length) {
          const t0 = Math.floor(b.t[idx[i]!]!);
          let j = i;
          while (j < idx.length && b.t[idx[j]!]! - t0 <= MAX_ROW_SPAN_US) j++;
          const n = j - i;
          const buf = Buffer.alloc(n * REC);
          let mn = Infinity;
          let mx = -Infinity;
          let sum = 0;
          for (let k = 0; k < n; k++) {
            const s = idx[i + k]!;
            const v = b.v[s]!;
            buf.writeUInt32LE(Math.round(b.t[s]! - t0), k * REC);
            buf.writeFloatLE(v, k * REC + 4);
            if (v < mn) mn = v;
            if (v > mx) mx = v;
            sum += v;
          }
          const t1 = Math.floor(b.t[idx[j - 1]!]!);
          // a second flush starting in the same µs (practically never): keep both by nudging t0
          let key = t0;
          while (this.db.prepare("SELECT 1 FROM chunks WHERE log_id = ? AND metric_id = ? AND t0_us = ?").get(a.rec.id, metric, key)) key++;
          put.run(a.rec.id, metric, key, t1, n, mn, mx, sum, buf);
          samples += n;
          bytes += buf.length;
          first = Math.min(first ?? Infinity, t0 / 1000);
          last = Math.max(last ?? -Infinity, t1 / 1000);
          i = j;
        }
      }
      if (samples) this.save({ ...a.rec, samples: a.rec.samples + samples, bytes: a.rec.bytes + bytes, first_t: first, last_t: last });
    })();
    if (!samples) return;
    for (const b of a.buf.values()) {
      b.t = [];
      b.v = [];
    }
    a.rec.samples += samples;
    a.rec.bytes += bytes;
    a.rec.first_t = first;
    a.rec.last_t = last;
    this.totalBytes += bytes;
  }

  /** Stored samples per metric (buffered ones included); a metric that never sent anything is 0. */
  counts(id: string): Record<string, number> {
    const rec = this.get(id);
    const a = this.active.get(id);
    const out: Record<string, number> = Object.fromEntries(rec.metrics.map((m) => [m, 0]));
    for (const r of this.db.prepare("SELECT metric_id AS m, SUM(n) AS n FROM chunks WHERE log_id = ? GROUP BY metric_id").all(id) as { m: string; n: number }[])
      out[r.m] = r.n;
    if (a) for (const [m, b] of a.buf) out[m] = (out[m] ?? 0) + b.t.length;
    return out;
  }

  /** Write what is buffered for one log now (so a read sees it, and its time range includes it). */
  flushLog(id: string): void {
    const a = this.active.get(id);
    if (a) this.flushOne(a);
  }

  /** Samples of one metric with from <= t < to (Hub ms). Raw when they fit in maxPoints, else min/max buckets. */
  series(id: string, metric: string, from: number, to: number, maxPoints = 2000): LongLogSeries {
    const rec = this.get(id);
    const a = this.active.get(id);
    if (a) this.flushOne(a); // include what is buffered
    const out: LongLogSeries = { raw: true, bucket_ms: null, t: [], min: [], max: [], mean: [], n: 0 };
    if (!rec.metrics.includes(metric) || !(to > from)) return out;
    // summaries only: the sample BLOBs are read one row at a time, and only for rows that cannot
    // be answered from the summary (raw view, or a row spanning a bucket edge); loading every
    // BLOB of hours of data at once stalled the Hub (review 2026-11-28 #18)
    const rows = this.db
      .prepare("SELECT t0_us, t1_us, n, vmin, vmax, vsum FROM chunks WHERE log_id = ? AND metric_id = ? AND t1_us >= ? AND t0_us < ? ORDER BY t0_us")
      .all(id, metric, Math.floor(from * 1000), Math.ceil(to * 1000)) as { t0_us: number; t1_us: number; n: number; vmin: number; vmax: number; vsum: number }[];
    const blob = this.db.prepare("SELECT data FROM chunks WHERE log_id = ? AND metric_id = ? AND t0_us = ?");
    // whole µs: ms → µs float rounding must not drop the first sample (stored at a whole µs)
    const fromUs = Math.floor(from * 1000);
    const toUs = Math.ceil(to * 1000);
    // count first: decide raw vs buckets without decoding everything twice
    let total = 0;
    for (const r of rows) total += r.t0_us >= fromUs && r.t1_us < toUs ? r.n : estimateIn(r, fromUs, toUs);
    const raw = total <= maxPoints;
    const stepUs = raw ? 0 : Math.max(1000, Math.ceil(((to - from) * 1000) / Math.max(1, maxPoints)));
    let cur: { k: number; mn: number; mx: number; sum: number; n: number } | null = null;
    const emit = () => {
      if (!cur) return;
      out.t.push((cur.k * stepUs) / 1000);
      out.min.push(cur.mn);
      out.max.push(cur.mx);
      out.mean.push(cur.sum / cur.n);
    };
    for (const r of rows) {
      // a whole row inside one bucket: use its summary, no decoding
      if (!raw && r.t0_us >= fromUs && r.t1_us < toUs && Math.floor(r.t0_us / stepUs) === Math.floor(r.t1_us / stepUs)) {
        const k = Math.floor(r.t0_us / stepUs);
        if (cur && cur.k === k) {
          cur.mn = Math.min(cur.mn, r.vmin);
          cur.mx = Math.max(cur.mx, r.vmax);
          cur.sum += r.vsum;
          cur.n += r.n;
        } else {
          emit();
          cur = { k, mn: r.vmin, mx: r.vmax, sum: r.vsum, n: r.n };
        }
        out.n += r.n;
        continue;
      }
      const data = (blob.get(id, metric, r.t0_us) as { data: Buffer }).data;
      for (let i = 0; i < r.n; i++) {
        const t = r.t0_us + data.readUInt32LE(i * REC);
        if (t < fromUs || t >= toUs) continue;
        const v = data.readFloatLE(i * REC + 4);
        out.n++;
        if (raw) {
          out.t.push(t / 1000);
          out.min.push(v);
          out.max.push(v);
          out.mean.push(v);
          continue;
        }
        const k = Math.floor(t / stepUs);
        if (cur && cur.k === k) {
          if (v < cur.mn) cur.mn = v;
          if (v > cur.mx) cur.mx = v;
          cur.sum += v;
          cur.n++;
        } else {
          emit();
          cur = { k, mn: v, mx: v, sum: v, n: 1 };
        }
      }
    }
    emit();
    out.raw = raw;
    out.bucket_ms = raw ? null : stepUs / 1000;
    return out;
  }

  /** Every sample as CSV rows (long format: metric,t_ms,value), streamed row by row. */
  *csv(id: string, metrics?: string[]): Generator<string> {
    const rec = this.get(id);
    const a = this.active.get(id);
    if (a) this.flushOne(a);
    const want = metrics?.length ? metrics.filter((m) => rec.metrics.includes(m)) : rec.metrics;
    yield "metric,t_ms,value\n";
    for (const m of want) {
      // Read in pages, not with an open iterate(): a flush (setInterval) that writes to this same
      // connection while a slow download holds a cursor open throws "connection is busy" and
      // takes the Hub down (Codex review 2026-12-01). t0_us is unique per (log, metric).
      const page = this.db.prepare("SELECT t0_us, n, data FROM chunks WHERE log_id = ? AND metric_id = ? AND t0_us > ? ORDER BY t0_us LIMIT 64");
      for (let after = -Infinity; ; ) {
        const rows = page.all(id, m, after) as { t0_us: number; n: number; data: Buffer }[];
        if (!rows.length) break;
        after = rows[rows.length - 1]!.t0_us;
        let s = "";
        for (const r of rows)
          for (let i = 0; i < r.n; i++) {
            const t = (r.t0_us + r.data.readUInt32LE(i * REC)) / 1000;
            s += `${m},${t.toFixed(3)},${f32str(r.data.readFloatLE(i * REC + 4))}\n`;
          }
        yield s;
      }
    }
  }

  /** Drop all logs of a removed device. */
  forgetDevice(device: string): void {
    for (const r of this.list(device)) {
      if (this.active.has(r.id)) this.active.delete(r.id);
      this.delete(r.id);
    }
  }

  /** Write what is buffered and close. Running logs stay "recording" and resume on next start. */
  close(): void {
    clearInterval(this.timer);
    for (const a of this.active.values()) this.flushOne(a);
    this.active.clear();
    this.db.close();
  }
}

function estimateIn(r: { t0_us: number; t1_us: number; n: number }, from: number, to: number): number {
  const span = Math.max(1, r.t1_us - r.t0_us);
  const lo = Math.max(r.t0_us, from);
  const hi = Math.min(r.t1_us, to);
  return hi < lo ? 0 : Math.ceil((r.n * (hi - lo + 1)) / span);
}
