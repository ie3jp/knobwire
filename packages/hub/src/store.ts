/**
 * Persistent state (SQLite): registered devices and their secrets, API tokens,
 * last-known schemas, param change history and the audit log.
 * Live telemetry is NOT stored here (see telemetry.ts).
 */
import Database from "better-sqlite3";
import { chmodSync, closeSync, existsSync, openSync } from "node:fs";
import type { DeviceSchema, Scalar } from "@knobwire/protocol";
import type { ChangeEffect } from "./effects.js";
import { randomHex, sha256Hex } from "@knobwire/protocol/crypto";

export type Scope = "read" | "write" | "execute" | "admin";
export const ALL_SCOPES: readonly Scope[] = ["read", "write", "execute", "admin"];

export interface DeviceRecord {
  id: string;
  name: string | null;
  created_at: number;
  last_seen: number | null;
  fw: string | null;
  schema_hash: string | null;
  schema: DeviceSchema | null;
}

export interface TokenRecord {
  id: string;
  name: string;
  scopes: Scope[];
}

export interface HistoryEntry {
  id: number;
  ts: number;
  device_id: string;
  param_id: string;
  op: "set" | "persist" | "revert";
  prev: Scalar | null;
  next: Scalar | null;
  actor: string;
  via: string;
  ok: boolean;
  error: string | null;
  /** Hub-side before/after comparison (applied changes only; null otherwise). */
  effect: ChangeEffect | null;
}

export interface AuditEntry {
  id: number;
  ts: number;
  actor: string;
  via: string;
  device_id: string | null;
  op: string;
  args: unknown;
  ok: boolean;
  result: unknown;
}

const MIGRATIONS: (string | ((db: Database.Database) => void))[] = [
  `CREATE TABLE devices (
     id TEXT PRIMARY KEY, name TEXT, secret TEXT NOT NULL, created_at INTEGER NOT NULL,
     last_seen INTEGER, fw TEXT, schema_hash TEXT, schema_json TEXT);
   CREATE TABLE tokens (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL,
     created_at INTEGER NOT NULL);
   CREATE TABLE param_history (
     id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, device_id TEXT NOT NULL,
     param_id TEXT NOT NULL, op TEXT NOT NULL, prev TEXT, next TEXT, actor TEXT NOT NULL,
     via TEXT NOT NULL, ok INTEGER NOT NULL, error TEXT);
   CREATE INDEX param_history_dev ON param_history(device_id, ts);
   CREATE TABLE audit (
     id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, actor TEXT NOT NULL,
     via TEXT NOT NULL, device_id TEXT, op TEXT NOT NULL, args TEXT, ok INTEGER NOT NULL,
     result TEXT);`,
  `CREATE TABLE captures (
     id TEXT PRIMARY KEY, device_id TEXT NOT NULL, label TEXT, status TEXT NOT NULL,
     started_at INTEGER NOT NULL, stopped_at INTEGER, duration_ms INTEGER, fw TEXT,
     schema_hash TEXT, params TEXT NOT NULL, metrics TEXT NOT NULL, meta TEXT NOT NULL,
     created_by TEXT NOT NULL);
   CREATE INDEX captures_dev ON captures(device_id, started_at);
   CREATE TABLE capture_series (
     capture_id TEXT NOT NULL REFERENCES captures(id) ON DELETE CASCADE, metric_id TEXT NOT NULL,
     n INTEGER NOT NULL, t_dev_us BLOB NOT NULL, v BLOB NOT NULL, boots TEXT NOT NULL,
     PRIMARY KEY (capture_id, metric_id));`,
  `CREATE TABLE login_codes (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);`,
  // before/after comparison computed by the Hub for each applied change (effects.ts)
  `ALTER TABLE param_history ADD COLUMN effect TEXT;`,
  // display names set on the Hub; they win over the name the device declares (labels.ts)
  `CREATE TABLE labels (
     device_id TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL,
     PRIMARY KEY (device_id, kind, key));`,
  // An earlier labels draft shipped migration 5 with other columns (device_id, kind, item_id, label,
  // updated_at; kinds plural). Convert such a table to the shape above and keep its rows; a table
  // already in the right shape is left alone (it used to be dropped, losing its labels: review
  // 2026-11-28 #16).
  (db: Database.Database) => {
    const cols = (db.prepare("PRAGMA table_info(labels)").all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes("item_id")) return;
    db.exec(`ALTER TABLE labels RENAME TO labels_draft;
      CREATE TABLE labels (
        device_id TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL,
        PRIMARY KEY (device_id, kind, key));
      INSERT OR REPLACE INTO labels (device_id, kind, key, name)
        SELECT device_id, CASE kind WHEN 'params' THEN 'param' WHEN 'metrics' THEN 'metric' WHEN 'actions' THEN 'action' ELSE kind END, item_id, label
        FROM labels_draft;
      DROP TABLE labels_draft;`);
  },
];

export type LabelKind = "param" | "metric" | "action" | "state";

export interface CaptureRecord {
  id: string;
  device_id: string;
  label: string | null;
  status: "recording" | "done" | "truncated";
  started_at: number;
  stopped_at: number | null;
  duration_ms: number | null;
  fw: string | null;
  schema_hash: string | null;
  /** Param values at capture start (reproducibility). */
  params: Record<string, Scalar>;
  metrics: string[];
  /** Sampling conditions and loss counters observed during the capture. */
  meta: Record<string, unknown>;
  created_by: string;
}

export interface StoredSeries {
  metric_id: string;
  t_dev_us: Float64Array;
  v: Float64Array;
  /** Boot segments: sample index where each boot starts. */
  boots: { from: number; boot: string }[];
}

const j = (v: unknown): string | null => (v === undefined ? null : JSON.stringify(v));
const pj = <T>(s: string | null): T | null => (s === null ? null : (JSON.parse(s) as T));

/**
 * Opens a SQLite file readable by its owner only (0600), with its -wal/-shm files too. Every Hub
 * DB uses this: telemetry and long logs hold measurements and parameter snapshots that other
 * users of the computer should not read either (Codex review 2026-12-01).
 */
export function openPrivateDb(path: string): Database.Database {
  if (path === ":memory:") return new Database(path);
  const files = [path, `${path}-wal`, `${path}-shm`];
  if (!existsSync(path)) closeSync(openSync(path, "a", 0o600));
  const tighten = () => {
    for (const f of files)
      try {
        if (existsSync(f)) chmodSync(f, 0o600);
      } catch {
        /* not fatal (e.g. a filesystem without permissions) */
      }
  };
  tighten();
  const db = new Database(path);
  db.pragma("journal_mode = WAL"); // creates -wal/-shm with the process umask: tighten them as well
  tighten();
  return db;
}

export class Store {
  readonly db: Database.Database;

  constructor(path: string) {
    // The DB holds device secrets: create it owner-only (docs/security.md).
    this.db = openPrivateDb(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.migrate();
  }

  private migrate(): void {
    const v = this.db.pragma("user_version", { simple: true }) as number;
    for (let i = v; i < MIGRATIONS.length; i++) {
      this.db.transaction(() => {
        const m = MIGRATIONS[i]!;
        if (typeof m === "string") this.db.exec(m);
        else m(this.db);
        this.db.pragma(`user_version = ${i + 1}`);
      })();
    }
  }

  close(): void {
    this.db.close();
  }

  // --- devices -------------------------------------------------------------

  /** Registers a device and returns its newly generated secret (hex, 32 bytes). */
  addDevice(id: string, name?: string): string {
    const secret = randomHex(32);
    this.db
      .prepare("INSERT INTO devices (id, name, secret, created_at) VALUES (?, ?, ?, ?)")
      .run(id, name ?? null, secret, Date.now());
    return secret;
  }

  /** Registers a device with a caller-provided secret (used by tests and provisioning). */
  addDeviceWithSecret(id: string, secretHex: string, name?: string): void {
    this.db
      .prepare("INSERT INTO devices (id, name, secret, created_at) VALUES (?, ?, ?, ?)")
      .run(id, name ?? null, secretHex, Date.now());
  }

  /** Hub-side display names of one device: kind -> key -> name. */
  labels(device: string): Record<LabelKind, Record<string, string>> {
    const out: Record<LabelKind, Record<string, string>> = { param: {}, metric: {}, action: {}, state: {} };
    for (const r of this.db.prepare("SELECT kind, key, name FROM labels WHERE device_id = ?").all(device) as { kind: LabelKind; key: string; name: string }[])
      if (out[r.kind]) out[r.kind][r.key] = r.name;
    return out;
  }

  /** Set (or with null, remove) one Hub-side display name. */
  setLabel(device: string, kind: LabelKind, key: string, name: string | null): void {
    if (name === null) this.db.prepare("DELETE FROM labels WHERE device_id = ? AND kind = ? AND key = ?").run(device, kind, key);
    else this.db.prepare("INSERT OR REPLACE INTO labels (device_id, kind, key, name) VALUES (?, ?, ?, ?)").run(device, kind, key, name);
  }

  removeDevice(id: string): boolean {
    this.db.prepare("DELETE FROM labels WHERE device_id = ?").run(id);
    return this.db.prepare("DELETE FROM devices WHERE id = ?").run(id).changes > 0;
  }

  deviceSecret(id: string): string | null {
    const row = this.db.prepare("SELECT secret FROM devices WHERE id = ?").get(id) as
      | { secret: string }
      | undefined;
    return row?.secret ?? null;
  }

  getDevice(id: string): DeviceRecord | null {
    const row = this.db
      .prepare(
        "SELECT id, name, created_at, last_seen, fw, schema_hash, schema_json FROM devices WHERE id = ?",
      )
      .get(id) as (Omit<DeviceRecord, "schema"> & { schema_json: string | null }) | undefined;
    if (!row) return null;
    const { schema_json, ...rest } = row;
    return { ...rest, schema: pj<DeviceSchema>(schema_json) };
  }

  listDevices(): DeviceRecord[] {
    const ids = this.db.prepare("SELECT id FROM devices ORDER BY id").all() as { id: string }[];
    return ids.map((r) => this.getDevice(r.id)!);
  }

  touchDevice(id: string, fw: string): void {
    this.db.prepare("UPDATE devices SET last_seen = ?, fw = ? WHERE id = ?").run(Date.now(), fw, id);
  }

  saveSchema(id: string, hash: string, schema: DeviceSchema): void {
    this.db
      .prepare("UPDATE devices SET schema_hash = ?, schema_json = ? WHERE id = ?")
      .run(hash, JSON.stringify(schema), id);
  }

  // --- tokens ----------------------------------------------------------------

  /** Creates an API token and returns it in plain text (only time it is visible). */
  createToken(name: string, scopes: Scope[]): { id: string; token: string } {
    const id = randomHex(6);
    const token = `plt_${randomHex(24)}`;
    this.db
      .prepare("INSERT INTO tokens (id, name, hash, scopes, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, name, sha256Hex(token), scopes.join(","), Date.now());
    return { id, token };
  }

  verifyToken(token: string): TokenRecord | null {
    const row = this.db
      .prepare("SELECT id, name, scopes FROM tokens WHERE hash = ?")
      .get(sha256Hex(token)) as { id: string; name: string; scopes: string } | undefined;
    if (!row) return null;
    return { id: row.id, name: row.name, scopes: row.scopes.split(",") as Scope[] };
  }

  listTokens(): TokenRecord[] {
    return (
      this.db.prepare("SELECT id, name, scopes FROM tokens ORDER BY created_at").all() as {
        id: string;
        name: string;
        scopes: string;
      }[]
    ).map((r) => ({ id: r.id, name: r.name, scopes: r.scopes.split(",") as Scope[] }));
  }

  /**
   * One-time browser login code (`knobwire-hub login`). Only its hash is stored; it expires after
   * `ttlMs` and is deleted on first use. Lets a running Hub accept a new browser without a restart.
   */
  createLoginCode(ttlMs = 10 * 60_000): string {
    const code = randomHex(16);
    this.db.prepare("DELETE FROM login_codes WHERE expires_at < ?").run(Date.now());
    this.db.prepare("INSERT INTO login_codes (hash, expires_at) VALUES (?, ?)").run(sha256Hex(code), Date.now() + ttlMs);
    return code;
  }

  /** True once per valid, unexpired code. */
  consumeLoginCode(code: string): boolean {
    const row = this.db.prepare("DELETE FROM login_codes WHERE hash = ? RETURNING expires_at").get(sha256Hex(code)) as
      | { expires_at: number }
      | undefined;
    return !!row && row.expires_at >= Date.now();
  }

  revokeToken(id: string): boolean {
    return this.db.prepare("DELETE FROM tokens WHERE id = ?").run(id).changes > 0;
  }

  // --- history & audit -------------------------------------------------------

  /** Returns the new entry's id. */
  addHistory(e: Omit<HistoryEntry, "id" | "ts" | "effect">, ts = Date.now()): number {
    const r = this.db
      .prepare(
        `INSERT INTO param_history (ts, device_id, param_id, op, prev, next, actor, via, ok, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(ts, e.device_id, e.param_id, e.op, j(e.prev), j(e.next), e.actor, e.via, e.ok ? 1 : 0, e.error);
    return Number(r.lastInsertRowid);
  }

  setEffect(historyId: number, effect: ChangeEffect): void {
    this.db.prepare("UPDATE param_history SET effect = ? WHERE id = ?").run(j(effect), historyId);
  }

  history(deviceId?: string, limit = 200): HistoryEntry[] {
    const rows = (
      deviceId
        ? this.db
            .prepare("SELECT * FROM param_history WHERE device_id = ? ORDER BY id DESC LIMIT ?")
            .all(deviceId, limit)
        : this.db.prepare("SELECT * FROM param_history ORDER BY id DESC LIMIT ?").all(limit)
    ) as (Omit<HistoryEntry, "prev" | "next" | "ok" | "effect"> & { prev: string | null; next: string | null; ok: number; effect: string | null })[];
    return rows.map((r) => ({ ...r, prev: pj<Scalar>(r.prev), next: pj<Scalar>(r.next), ok: r.ok === 1, effect: pj<ChangeEffect>(r.effect) }));
  }

  addAudit(e: Omit<AuditEntry, "id" | "ts">): void {
    this.db
      .prepare(
        "INSERT INTO audit (ts, actor, via, device_id, op, args, ok, result) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(Date.now(), e.actor, e.via, e.device_id, e.op, j(e.args), e.ok ? 1 : 0, j(e.result));
  }

  // --- captures ---------------------------------------------------------------

  insertCapture(c: CaptureRecord): void {
    this.db
      .prepare(
        `INSERT INTO captures (id, device_id, label, status, started_at, stopped_at, duration_ms, fw, schema_hash, params, metrics, meta, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(c.id, c.device_id, c.label, c.status, c.started_at, c.stopped_at, c.duration_ms, c.fw, c.schema_hash, j(c.params), j(c.metrics), j(c.meta), c.created_by);
  }

  finishCapture(c: CaptureRecord, series: StoredSeries[]): void {
    this.db.transaction(() => {
      this.db
        .prepare("UPDATE captures SET status = ?, stopped_at = ?, meta = ? WHERE id = ?")
        .run(c.status, c.stopped_at, j(c.meta), c.id);
      const ins = this.db.prepare("INSERT INTO capture_series (capture_id, metric_id, n, t_dev_us, v, boots) VALUES (?, ?, ?, ?, ?, ?)");
      for (const s of series)
        ins.run(c.id, s.metric_id, s.v.length, Buffer.from(s.t_dev_us.buffer, s.t_dev_us.byteOffset, s.t_dev_us.byteLength), Buffer.from(s.v.buffer, s.v.byteOffset, s.v.byteLength), j(s.boots));
    })();
  }

  private rowToCapture(r: Record<string, unknown>): CaptureRecord {
    return {
      ...(r as unknown as CaptureRecord),
      params: JSON.parse(r.params as string) as Record<string, Scalar>,
      metrics: JSON.parse(r.metrics as string) as string[],
      meta: JSON.parse(r.meta as string) as Record<string, unknown>,
    };
  }

  getCapture(id: string): CaptureRecord | null {
    const r = this.db.prepare("SELECT * FROM captures WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return r ? this.rowToCapture(r) : null;
  }

  listCaptures(deviceId?: string, limit = 100): CaptureRecord[] {
    const rows = (deviceId
      ? this.db.prepare("SELECT * FROM captures WHERE device_id = ? ORDER BY started_at DESC LIMIT ?").all(deviceId, limit)
      : this.db.prepare("SELECT * FROM captures ORDER BY started_at DESC LIMIT ?").all(limit)) as Record<string, unknown>[];
    return rows.map((r) => this.rowToCapture(r));
  }

  captureSeries(id: string, metricIds?: string[]): StoredSeries[] {
    const rows = this.db.prepare("SELECT metric_id, t_dev_us, v, boots FROM capture_series WHERE capture_id = ? ORDER BY metric_id").all(id) as {
      metric_id: string; t_dev_us: Buffer; v: Buffer; boots: string;
    }[];
    const f64 = (b: Buffer) => new Float64Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    return rows
      .filter((r) => !metricIds?.length || metricIds.includes(r.metric_id))
      .map((r) => ({ metric_id: r.metric_id, t_dev_us: f64(r.t_dev_us), v: f64(r.v), boots: JSON.parse(r.boots) as StoredSeries["boots"] }));
  }

  /** Marks captures left in "recording" by a crashed Hub as truncated. */
  recoverCaptures(): number {
    return this.db.prepare("UPDATE captures SET status = 'truncated', stopped_at = COALESCE(stopped_at, started_at) WHERE status = 'recording'").run().changes;
  }

  audit(limit = 200): AuditEntry[] {
    const rows = this.db.prepare("SELECT * FROM audit ORDER BY id DESC LIMIT ?").all(limit) as (Omit<
      AuditEntry,
      "args" | "result" | "ok"
    > & { args: string | null; result: string | null; ok: number })[];
    return rows.map((r) => ({ ...r, args: pj(r.args), result: pj(r.result), ok: r.ok === 1 }));
  }
}
