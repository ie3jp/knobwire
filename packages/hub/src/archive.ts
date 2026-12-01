/**
 * Telemetry archive: a reduced copy of every metric kept on disk for a bounded time, so charts
 * can go back further than the in-memory ring buffers (which hold seconds at high rates).
 *
 * Reduction: fixed buckets (default 100 ms) of min / max / mean / count, keyed by Hub wall time
 * (device time + the boot's clock offset), so data from earlier boots stays on one time axis.
 * Rows hold one chunk (default 10 s) of buckets per metric, in a separate SQLite file that can be
 * deleted at any time. Raw samples are not kept here: use captures for analysis.
 */
import type Database from "better-sqlite3";
import { openPrivateDb } from "./store.js";
import type { DeviceTelemetry } from "./telemetry.js";

export interface ArchiveOptions {
  /** SQLite path, or ":memory:" */
  path: string;
  /** how long data is kept (ms); 0 disables the archive */
  retentionMs: number;
  bucketMs: number;
  chunkMs: number;
}

export const DEFAULT_ARCHIVE: Omit<ArchiveOptions, "path"> = { retentionMs: 24 * 3600_000, bucketMs: 100, chunkMs: 10_000 };

interface Open {
  t0: number;
  min: Float64Array;
  max: Float64Array;
  sum: Float64Array;
  cnt: Uint32Array;
  touched: number;
}

export interface ArchivedSeries {
  /** bucket start, Hub wall time (ms) */
  t: number[];
  min: number[];
  max: number[];
  mean: number[];
}

export class TelemetryArchive {
  private db: Database.Database | null;
  private open = new Map<string, Open>(); // device \0 metric -> chunk being filled
  private queue: { device: string; metric: string; c: Open }[] = [];
  private attached = new WeakSet<DeviceTelemetry>();
  private timer: NodeJS.Timeout | null = null;
  private lastPrune = 0;
  readonly opts: ArchiveOptions;

  constructor(opts: Partial<ArchiveOptions> & { path: string }) {
    this.opts = { ...DEFAULT_ARCHIVE, ...opts };
    if (this.opts.retentionMs <= 0) {
      this.db = null;
      return;
    }
    this.db = openPrivateDb(this.opts.path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.exec(`CREATE TABLE IF NOT EXISTS chunks (
      device_id TEXT NOT NULL, metric_id TEXT NOT NULL, t0 INTEGER NOT NULL, bucket_ms INTEGER NOT NULL,
      data BLOB NOT NULL, PRIMARY KEY (device_id, metric_id, t0))`);
    this.timer = setInterval(() => this.flush(false), 2000);
    this.timer.unref?.();
  }

  get enabled(): boolean {
    return this.db !== null;
  }

  /** Start archiving a device's telemetry (idempotent). */
  attach(deviceId: string, tel: DeviceTelemetry): void {
    if (!this.db || this.attached.has(tel)) return;
    this.attached.add(tel);
    tel.listeners.add((metric, samples) => {
      const off = tel.stats.clock_offset_ms;
      for (const s of samples) this.add(deviceId, metric, off !== null ? s.t_dev_us / 1000 + off : s.t_hub_ms, s.v);
    });
  }

  /** Add one sample at Hub time `t` (ms). Exposed for tests. */
  add(device: string, metric: string, t: number, v: number): void {
    if (!Number.isFinite(v) || !Number.isFinite(t)) return;
    const { bucketMs, chunkMs } = this.opts;
    const key = `${device}\0${metric}`;
    const t0 = Math.floor(t / chunkMs) * chunkMs;
    let c = this.open.get(key);
    if (c && c.t0 !== t0) {
      // a sample from another chunk: close this one (late samples of a closed chunk start a new
      // row for that chunk; INSERT below merges them)
      this.queue.push({ device, metric, c });
      c = undefined;
    }
    if (!c) {
      const n = chunkMs / bucketMs;
      c = { t0, min: new Float64Array(n).fill(Infinity), max: new Float64Array(n).fill(-Infinity), sum: new Float64Array(n), cnt: new Uint32Array(n), touched: 0 };
      this.open.set(key, c);
    }
    const i = Math.floor((t - t0) / bucketMs);
    if (v < c.min[i]!) c.min[i] = v;
    if (v > c.max[i]!) c.max[i] = v;
    c.sum[i]! += v;
    c.cnt[i]!++;
    c.touched = Date.now();
  }

  /** Write closed chunks; with `all`, also the open ones (shutdown, queries). */
  flush(all: boolean): void {
    if (!this.db) return;
    const now = Date.now();
    for (const [key, c] of this.open) {
      // a device that stopped sending: close its chunk once it can no longer grow
      if (all || now - c.touched > this.opts.chunkMs) {
        const [device, metric] = key.split("\0") as [string, string];
        this.queue.push({ device, metric, c });
        this.open.delete(key);
      }
    }
    const q = this.queue;
    this.queue = [];
    if (q.length) {
      const get = this.db.prepare("SELECT bucket_ms, data FROM chunks WHERE device_id = ? AND metric_id = ? AND t0 = ?");
      const put = this.db.prepare("INSERT OR REPLACE INTO chunks (device_id, metric_id, t0, bucket_ms, data) VALUES (?, ?, ?, ?, ?)");
      this.db.transaction(() => {
        for (const { device, metric, c } of q) {
          const old = get.get(device, metric, c.t0) as { bucket_ms: number; data: Buffer } | undefined;
          // a chunk written with another bucket width (settings changed between runs) is re-bucketed
          // by time before merging, so its samples keep their times (Codex review 2026-12-01)
          const prev = old ? rebucket(decode(old.data), old.bucket_ms, this.opts.bucketMs) : null;
          put.run(device, metric, c.t0, this.opts.bucketMs, encode(prev ? merge(prev, c) : c));
        }
      })();
    }
    if (now - this.lastPrune > 60_000) {
      this.lastPrune = now;
      this.db.prepare("DELETE FROM chunks WHERE t0 < ?").run(now - this.opts.retentionMs);
    }
  }

  /**
   * Buckets of one metric with from <= t < to (Hub ms), merged so at most `maxPoints` remain.
   * Includes data not yet written.
   */
  query(device: string, metric: string, from: number, to: number, maxPoints = 1000): ArchivedSeries {
    const out: ArchivedSeries = { t: [], min: [], max: [], mean: [] };
    if (!this.db || !(to > from)) return out;
    const { bucketMs, chunkMs } = this.opts;
    // each row is read with the bucket width it was written with: after a change of bucketMs,
    // older rows would otherwise be stretched or squeezed in time (review 2026-11-28 #17). A
    // chunk may also start earlier than t0 rounded to the current chunk length.
    const rows = this.db
      .prepare("SELECT t0, bucket_ms, data FROM chunks WHERE device_id = ? AND metric_id = ? AND t0 >= ? AND t0 < ? ORDER BY t0")
      .all(device, metric, Math.floor(from / chunkMs) * chunkMs - chunkMs, to) as { t0: number; bucket_ms: number; data: Buffer }[];
    const chunks = new Map<number, { c: Open; bucket: number }>(rows.map((r) => [r.t0, { c: { ...decode(r.data), t0: r.t0 }, bucket: r.bucket_ms }]));
    const pending = [...this.queue.filter((x) => x.device === device && x.metric === metric).map((x) => x.c), this.open.get(`${device}\0${metric}`)];
    for (const c of pending) {
      if (!c || c.t0 + chunkMs <= from || c.t0 >= to) continue;
      const old = chunks.get(c.t0);
      // same chunk, same width: merge; a stored chunk of another width keeps its own entry
      if (old && old.bucket === bucketMs) chunks.set(c.t0, { c: merge(old.c, c), bucket: bucketMs });
      else if (old) chunks.set(c.t0 + 0.5, { c, bucket: bucketMs });
      else chunks.set(c.t0, { c, bucket: bucketMs });
    }
    const step = Math.max(bucketMs, Math.ceil((to - from) / Math.max(1, maxPoints) / bucketMs) * bucketMs);
    let cur: { t: number; min: number; max: number; sum: number; n: number } | null = null;
    const emit = () => {
      if (!cur) return;
      out.t.push(cur.t);
      out.min.push(cur.min);
      out.max.push(cur.max);
      out.mean.push(cur.sum / cur.n);
    };
    for (const key of [...chunks.keys()].sort((a, b) => a - b)) {
      const { c, bucket } = chunks.get(key)!;
      for (let i = 0; i < c.cnt.length; i++) {
        const n = c.cnt[i]!;
        const t = c.t0 + i * bucket;
        if (!n || t < from || t >= to) continue;
        const k = Math.floor(t / step) * step;
        if (!cur || cur.t !== k) {
          emit();
          cur = { t: k, min: c.min[i]!, max: c.max[i]!, sum: c.sum[i]!, n };
        } else {
          cur.min = Math.min(cur.min, c.min[i]!);
          cur.max = Math.max(cur.max, c.max[i]!);
          cur.sum += c.sum[i]!;
          cur.n += n;
        }
      }
    }
    emit();
    return out;
  }

  /** Oldest archived time for a device (ms), or null. */
  oldest(device: string): number | null {
    if (!this.db) return null;
    const r = this.db.prepare("SELECT MIN(t0) AS t FROM chunks WHERE device_id = ?").get(device) as { t: number | null };
    const mem = [...this.open.entries()].filter(([k]) => k.startsWith(`${device}\0`)).map(([, c]) => c.t0);
    const all = [r.t, ...mem].filter((x): x is number => x !== null);
    return all.length ? Math.min(...all) : null;
  }

  forgetDevice(device: string): void {
    for (const k of [...this.open.keys()]) if (k.startsWith(`${device}\0`)) this.open.delete(k);
    this.queue = this.queue.filter((x) => x.device !== device);
    this.db?.prepare("DELETE FROM chunks WHERE device_id = ?").run(device);
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.flush(true);
    this.db?.close();
    this.db = null;
  }
}

// Blob layout per bucket: min f32, max f32, mean f32, count u16 (14 bytes, ~12 MB per metric per
// day at 100 ms buckets).
const REC = 14;
function encode(c: Open): Buffer {
  const n = c.cnt.length;
  const b = Buffer.alloc(n * REC);
  for (let i = 0; i < n; i++) {
    const o = i * REC;
    const k = Math.min(c.cnt[i]!, 0xffff);
    b.writeFloatLE(k ? c.min[i]! : 0, o);
    b.writeFloatLE(k ? c.max[i]! : 0, o + 4);
    b.writeFloatLE(k ? c.sum[i]! / c.cnt[i]! : 0, o + 8);
    b.writeUInt16LE(k, o + 12);
  }
  return b;
}
function decode(b: Buffer): Open {
  const n = b.length / REC;
  const c: Open = { t0: 0, min: new Float64Array(n), max: new Float64Array(n), sum: new Float64Array(n), cnt: new Uint32Array(n), touched: 0 };
  for (let i = 0; i < n; i++) {
    const o = i * REC;
    const k = b.readUInt16LE(o + 12);
    c.cnt[i] = k;
    c.min[i] = k ? b.readFloatLE(o) : Infinity;
    c.max[i] = k ? b.readFloatLE(o + 4) : -Infinity;
    c.sum[i] = k ? b.readFloatLE(o + 8) * k : 0;
  }
  return c;
}
/** Same data at another bucket width: each old bucket goes into the new bucket holding its start. */
function rebucket(a: Open, fromMs: number, toMs: number): Open {
  if (fromMs === toMs) return a;
  const n = Math.ceil((a.cnt.length * fromMs) / toMs);
  const c: Open = { t0: a.t0, min: new Float64Array(n).fill(Infinity), max: new Float64Array(n).fill(-Infinity), sum: new Float64Array(n), cnt: new Uint32Array(n), touched: a.touched };
  for (let i = 0; i < a.cnt.length; i++) {
    if (!a.cnt[i]) continue;
    const j = Math.floor((i * fromMs) / toMs);
    c.min[j] = Math.min(c.min[j]!, a.min[i]!);
    c.max[j] = Math.max(c.max[j]!, a.max[i]!);
    c.sum[j] = c.sum[j]! + a.sum[i]!;
    c.cnt[j] = c.cnt[j]! + a.cnt[i]!;
  }
  return c;
}
function merge(a: Open, b: Open): Open {
  // keep every bucket of both (a shorter chunk must not cut the longer one off)
  const n = Math.max(a.cnt.length, b.cnt.length);
  const c: Open = { t0: b.t0, min: new Float64Array(n), max: new Float64Array(n), sum: new Float64Array(n), cnt: new Uint32Array(n), touched: b.touched };
  for (let i = 0; i < n; i++) {
    c.min[i] = Math.min(a.min[i] ?? Infinity, b.min[i] ?? Infinity);
    c.max[i] = Math.max(a.max[i] ?? -Infinity, b.max[i] ?? -Infinity);
    c.sum[i] = (a.sum[i] ?? 0) + (b.sum[i] ?? 0);
    c.cnt[i] = (a.cnt[i] ?? 0) + (b.cnt[i] ?? 0);
  }
  return c;
}

