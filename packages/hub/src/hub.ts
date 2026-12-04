/**
 * Hub core: the only place with business logic. REST API, Dashboard, CLI and MCP
 * all go through these methods (never directly to devices).
 */
import { validateValue, type ActionDef, type ParamDef, type Scalar } from "@knobwire/protocol";
import { randomHex } from "@knobwire/protocol/crypto";
import { DeviceServer, RpcError, type DeviceServerOptions, type DeviceSession } from "./device-server.js";
import { Store, type LabelKind } from "./store.js";
import { CaptureError, CaptureManager } from "./captures.js";
import { TelemetryArchive, type ArchiveOptions } from "./archive.js";
import { LongLogError, LongLogManager, type LongLogOptions } from "./longlog.js";
import { DEFAULT_EFFECT_WINDOWS, EffectTracker, type EffectWindows } from "./effects.js";

export interface Actor {
  /** Token id or "system". */
  id: string;
  name: string;
  /** Interface the request came through: api, dashboard, cli, mcp. */
  via: string;
  /** The token has the admin scope. */
  admin?: boolean;
}

/**
 * A person using the Dashboard with an admin token. Commands (reboot, actions marked `confirm`)
 * from them run at once after the Dashboard's own confirmation: they are the one who would
 * approve. Requests from agents, the CLI and other API clients still wait for an approval.
 */
export const adminAtDashboard = (a: Actor): boolean => a.admin === true && a.via === "dashboard";

export class HubError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 429 | 502 | 503 | 504 | 507,
    readonly code: string,
    message?: string,
    readonly details?: unknown,
  ) {
    super(message ?? code);
  }
}

/** Outcome of one param in a set request ("sent vs applied"). */
export interface ParamSetResult {
  /**
   * applied: the device confirmed. sent: no answer (timeout), outcome unknown. rejected: the device refused.
   * not_sent: an earlier param failed. rolled_back: applied, then set back because another param of the set failed.
   * rollback_failed: applied, but putting it back failed; `value` is what a read-back found (null if unknown).
   */
  status: "applied" | "sent" | "rejected" | "not_sent" | "rolled_back" | "rollback_failed";
  requested: Scalar;
  prev?: Scalar | null;
  /** Value the device reports (after a timeout: read back with param.get, null if that failed too). */
  value?: Scalar | null;
  verified_after_timeout?: boolean;
  error?: { code: string; message: string };
}

/** Equal as the device stores it: f32 values compare after rounding to f32, everything else exactly
 * (a relative tolerance let i32 values a few units apart count as equal; Codex review 2026-12-01). */
const MAX_PENDING_APPROVALS_PER_DEVICE = 20;
const MAX_FINISHED_APPROVALS = 200;
const FINISHED_APPROVAL_KEEP_MS = 24 * 3600_000;

export const sameValue = (a: Scalar, b: unknown, type?: string) =>
  typeof a === "number" && typeof b === "number" ? (type === "f32" ? Math.fround(a) === Math.fround(b) : a === b) : a === b;

export interface Approval {
  id: string;
  created_at: number;
  requested_by: Actor;
  device_id: string;
  kind: "param.set" | "param.revert" | "action.invoke" | "device.reboot";
  target: string;
  args: Record<string, unknown>;
  /** "executing": approved, the device call is running (a second approve or a reject gets 409). */
  status: "pending" | "executing" | "approved" | "rejected" | "expired" | "failed";
  result?: unknown;
  /** Set when status is "failed": the approved operation could not be executed. */
  error?: { code: string; message: string };
  decided_by?: string;
  /** param.set: the values the request was based on; approving fails with 409 if they changed. */
  expect?: Record<string, Scalar>;
}

export interface HubOptions {
  dbPath: string;
  device: Partial<DeviceServerOptions>;
  defaultRpcTimeoutMs: number;
  approvalTtlMs: number;
  /** Windows of the Hub's before/after comparison of each change. */
  effectWindows: EffectWindows;
  /** Reduced telemetry kept on disk (default: next to the DB, 24 h). retentionMs 0 turns it off. */
  archive: Partial<ArchiveOptions>;
  /** Long logs (raw samples on disk until deleted), in `*-logs.db` next to the DB. */
  longlog: Partial<LongLogOptions>;
}

const DEFAULT_DEVICE_OPTS: DeviceServerOptions = {
  host: "0.0.0.0",
  port: 7300,
  path: "/device/v1",
  handshakeTimeoutMs: 5000,
  heartbeatMs: 15000,
  maxMsgBytes: 256 * 1024,
  telemetryCapacity: 20000,
  logCapacity: 1000,
  maxSendBufferBytes: 1024 * 1024,
};

function mapRpcError(e: unknown): HubError {
  if (e instanceof RpcError) {
    switch (e.code) {
      case "timeout":
        return new HubError(504, "device_timeout", e.message);
      case "disconnected":
      case "not_connected":
        return new HubError(503, "device_offline", e.message);
      case "backpressure":
        return new HubError(503, "device_busy", e.message);
      default:
        return new HubError(502, `device_${e.code}`, e.message);
    }
  }
  return new HubError(502, "device_error", String(e));
}

export class Hub {
  readonly store: Store;
  readonly devices: DeviceServer;
  readonly captures: CaptureManager;
  readonly effects: EffectTracker;
  readonly archive: TelemetryArchive;
  readonly longlogs: LongLogManager;
  private approvals = new Map<string, Approval>();
  /** Listeners told when an API token is revoked (live WebSocket sessions close theirs). */
  readonly onTokenRevoked = new Set<(tokenId: string) => void>();
  readonly opts: HubOptions;

  private readonly authFailures = new Map<string, { at: number; n: number }>();

  constructor(opts: Partial<HubOptions> & { dbPath: string }) {
    this.opts = {
      defaultRpcTimeoutMs: 3000,
      approvalTtlMs: 10 * 60_000,
      device: {},
      effectWindows: DEFAULT_EFFECT_WINDOWS,
      archive: {},
      longlog: {},
      ...opts,
    };
    const dbp = this.opts.dbPath;
    this.archive = new TelemetryArchive({
      path: dbp === ":memory:" ? ":memory:" : dbp.replace(/(\.db)?$/, "-telemetry.db"),
      ...this.opts.archive,
    });
    this.longlogs = new LongLogManager({
      path: dbp === ":memory:" ? ":memory:" : dbp.replace(/(\.db)?$/, "-logs.db"),
      ...this.opts.longlog,
    });
    this.store = new Store(this.opts.dbPath);
    this.captures = new CaptureManager(this.store);
    this.effects = new EffectTracker((hid, e) => this.store.setEffect(hid, e), this.opts.effectWindows);
    this.devices = new DeviceServer(this.store, { ...DEFAULT_DEVICE_OPTS, ...this.opts.device }, {
      onOnline: (s) => {
        this.archive.attach(s.id, s.telemetry);
        this.longlogs.attachDevice(s.id, s.telemetry);
        this.store.addAudit({ actor: "system", via: "device", device_id: s.id, op: "device.online", args: { fw: s.hello.fw, boot: s.hello.boot_id }, ok: true, result: null });
      },
      onOffline: (s, reason) =>
        this.store.addAudit({ actor: "system", via: "device", device_id: s.id, op: "device.offline", args: { reason }, ok: true, result: null }),
      onParamsChanged: (s, params) => {
        for (const pid of params) this.captures.noteParamChange(s.id, pid);
        this.effects.noteDisturbance(s.id);
      },
      onAuthFailed: (id, reason) => {
        // Unauthenticated clients can fail as often as they like: write at most one audit row per
        // device id and minute, with the count, so the DB cannot be filled (Codex review 2026-12-01).
        const now = Date.now();
        const key = id ?? "";
        const f = this.authFailures.get(key) ?? { at: 0, n: 0 };
        f.n++;
        if (now - f.at >= 60_000) {
          try {
            this.store.addAudit({ actor: "system", via: "device", device_id: id, op: "device.auth_failed", args: { reason, count: f.n }, ok: false, result: null });
          } catch {
            /* a full disk must not take the device server down */
          }
          f.at = now;
          f.n = 0;
        }
        this.authFailures.set(key, f);
        if (this.authFailures.size > 1000) this.authFailures.clear();
      },
    });
  }

  async start(): Promise<{ devicePort: number }> {
    return { devicePort: await this.devices.listen() };
  }

  async stop(): Promise<void> {
    this.captures.stopAll();
    this.effects.flush();
    await this.devices.close();
    this.archive.close();
    this.longlogs.close();
    this.store.close();
  }

  // --- queries -------------------------------------------------------------

  listDevices() {
    return this.store.listDevices().map((d) => {
      const s = this.devices.sessions.get(d.id);
      return {
        id: d.id,
        name: d.name,
        online: !!s,
        fw: s?.hello.fw ?? d.fw,
        board: s?.hello.board ?? null,
        boot_id: s?.hello.boot_id ?? null,
        connected_at: s?.connectedAt ?? null,
        last_seen: s ? s.lastMessageAt : d.last_seen,
        schema_hash: d.schema_hash,
      };
    });
  }

  getDevice(id: string) {
    const d = this.listDevices().find((x) => x.id === id);
    if (!d) throw new HubError(404, "unknown_device");
    const s = this.devices.sessions.get(id);
    return {
      ...d,
      sdk: s?.hello.sdk ?? null,
      caps: s?.hello.caps ?? null,
      session_id: s?.sessionId ?? null,
      states: s?.states ?? {},
      telemetry: this.devices.telemetryOf(id)?.stats ?? null,
    };
  }

  getSchema(id: string) {
    const rec = this.store.getDevice(id);
    if (!rec) throw new HubError(404, "unknown_device");
    const s = this.devices.sessions.get(id);
    const schema = s?.schema ?? rec.schema;
    if (!schema) throw new HubError(404, "no_schema", "device has not registered a schema yet");
    // Hub-side labels win over the device's names; the device's own name stays in device_name
    const L = this.store.labels(id);
    const named = <T extends { id: string; name?: string }>(list: T[], kind: LabelKind) =>
      list.map((x) => (L[kind][x.id] !== undefined ? { ...x, name: L[kind][x.id], device_name: x.name ?? null } : x));
    return {
      hash: s?.schemaHash ?? rec.schema_hash,
      schema: {
        ...schema,
        params: named(schema.params, "param"),
        metrics: named(schema.metrics, "metric"),
        actions: named(schema.actions, "action"),
        states: named(schema.states, "state"),
      },
      labels: L,
    };
  }

  /** Set the display name of one param/metric/action/state on the Hub (null or "" = back to the device's name). */
  setLabel(id: string, kind: LabelKind, key: string, name: string | null, actor: Actor) {
    if (!this.store.getDevice(id)) throw new HubError(404, "unknown_device");
    const v = name?.trim() ? name.trim() : null;
    this.store.setLabel(id, kind, key, v);
    this.store.addAudit({ actor: actor.name, via: actor.via, device_id: id, op: "label.set", args: { kind, key, name: v }, ok: true, result: null });
    return { kind, key, name: v };
  }

  getParams(id: string) {
    const { schema } = this.getSchema(id);
    const s = this.devices.sessions.get(id);
    return schema.params.map((p) => ({ ...p, value: s?.params[p.id] ?? null }));
  }

  getMetrics(id: string, ids: string[] | undefined, limit: number) {
    const tel = this.devices.telemetryOf(id);
    if (!this.store.getDevice(id)) throw new HubError(404, "unknown_device");
    if (!tel) return { stats: null, series: {} };
    const { schema } = this.getSchema(id);
    const wanted = ids?.length ? ids : schema.metrics.map((m) => m.id);
    const series: Record<string, { t_dev_us: number; t_hub_ms: number; boot: string; v: number }[]> = {};
    for (const m of wanted) {
      const data = tel.get(m, limit);
      if (data === null) throw new HubError(404, "unknown_metric", m);
      series[m] = data;
    }
    return { stats: tel.stats, series };
  }

  /** Archived (reduced) telemetry between two Hub times (ms). */
  getArchive(id: string, ids: string[] | undefined, from: number, to: number, maxPoints: number) {
    if (!this.store.getDevice(id)) throw new HubError(404, "unknown_device");
    if (!this.archive.enabled) throw new HubError(409, "archive_disabled");
    const { schema } = this.getSchema(id);
    const all = schema.metrics.map((m) => m.id);
    const wanted = ids?.length ? ids : all;
    const unknown = wanted.filter((m) => !all.includes(m));
    if (unknown.length) throw new HubError(404, "unknown_metric", unknown.join(", "));
    return {
      bucket_ms: this.archive.opts.bucketMs,
      retention_ms: this.archive.opts.retentionMs,
      oldest_ms: this.archive.oldest(id),
      series: Object.fromEntries(wanted.map((m) => [m, this.archive.query(id, m, from, to, maxPoints)])),
    };
  }

  getLogs(id: string, limit: number) {
    if (!this.store.getDevice(id)) throw new HubError(404, "unknown_device");
    return {
      logs: this.devices.logsOf(id)?.last(limit) ?? [],
      events: this.devices.eventsOf(id)?.last(limit) ?? [],
    };
  }

  // --- control -------------------------------------------------------------

  private session(id: string): DeviceSession {
    if (!this.store.getDevice(id)) throw new HubError(404, "unknown_device");
    const s = this.devices.sessions.get(id);
    if (!s) throw new HubError(503, "device_offline");
    return s;
  }

  private paramDef(s: DeviceSession, pid: string): ParamDef {
    const def = s.schema?.params.find((p) => p.id === pid);
    if (!def) throw new HubError(404, "unknown_param", pid);
    return def;
  }

  /**
   * Set one or more params. All values are validated before any is sent.
   * Params with `safety.confirm` are not applied; an approval is created instead.
   */
  setParams(
    id: string,
    values: Record<string, unknown>,
    actor: Actor,
    opts: { approved?: boolean; expect?: Record<string, Scalar> } = {},
  ): Promise<{ applied: Record<string, { prev: Scalar | null; value: unknown }>; results: Record<string, ParamSetResult>; approval?: Approval }> {
    return this.serial(id, () => this.setParamsNow(id, values, actor, opts));
  }

  /**
   * Param changes of one device run one at a time (sets, their roll-backs, revert): otherwise a
   * set that fails part-way could put back a value another client set successfully in between
   * (review 2026-11-28 #3). Per device, so different devices do not wait for each other.
   */
  private paramLocks = new Map<string, Promise<void>>();
  private serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const before = this.paramLocks.get(id) ?? Promise.resolve();
    const run = before.then(() => fn());
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.paramLocks.set(id, tail);
    void tail.then(() => {
      if (this.paramLocks.get(id) === tail) this.paramLocks.delete(id);
    });
    return run;
  }

  private async setParamsNow(
    id: string,
    values: Record<string, unknown>,
    actor: Actor,
    opts: { approved?: boolean; expect?: Record<string, Scalar> },
  ): Promise<{ applied: Record<string, { prev: Scalar | null; value: unknown }>; results: Record<string, ParamSetResult>; approval?: Approval }> {
    const s = this.session(id);
    const entries = Object.entries(values);
    if (entries.length === 0) throw new HubError(400, "invalid_args", "no values");
    const defs = entries.map(([pid, v]) => {
      const def = this.paramDef(s, pid);
      if (def.readonly) throw new HubError(400, "read_only", pid);
      const err = validateValue(def, v);
      if (err) throw new HubError(400, err.code, `${pid}: ${err.msg}`);
      if (def.safety?.max_step !== undefined && typeof v === "number") {
        const cur = s.params[pid];
        if (typeof cur === "number" && Math.abs(v - cur) > def.safety.max_step)
          throw new HubError(400, "out_of_range", `${pid}: change exceeds max_step ${def.safety.max_step}`);
      }
      return def;
    });
    // Edited from a value that is no longer current: refuse before anything is sent, so a stale
    // draft does not overwrite someone else's change (review 2026-11-28 #15).
    if (opts.expect) {
      const stale: Record<string, { expected: Scalar; current: Scalar | null }> = {};
      for (const [pid, ex] of Object.entries(opts.expect)) {
        if (!(pid in values)) continue;
        const cur = s.params[pid] ?? null;
        if (cur === null || !sameValue(cur, ex, this.paramDef(s, pid).type)) stale[pid] = { expected: ex, current: cur };
      }
      if (Object.keys(stale).length) throw new HubError(409, "param_conflict", `changed since edited: ${Object.keys(stale).join(", ")}`, { stale });
    }
    if (!opts.approved && defs.some((d) => d.safety?.confirm)) {
      // Keep what the request was based on, so approving it later cannot overwrite a change made
      // while it waited (Codex review 2026-12-01).
      const basis = opts.expect ?? Object.fromEntries(entries.map(([pid]) => [pid, s.params[pid] ?? null]).filter(([, v]) => v !== null));
      return { applied: {}, results: {}, approval: this.createApproval(actor, id, "param.set", "params", values, basis as Record<string, Scalar>) };
    }

    // `applied` lists only what the device confirmed. `results` says, for every requested param,
    // whether it was applied, sent without confirmation (timeout: the device may or may not have
    // applied it), rejected by the device, or not sent because an earlier param failed.
    // A set is one step: every entry gets the same timestamp and they share one before/after
    // comparison. If any param fails, the ones already applied are set back (best effort).
    const applied: Record<string, { prev: Scalar | null; value: unknown }> = {};
    const results: Record<string, ParamSetResult> = {};
    const ts = Date.now();
    const hids: number[] = [];
    const done = (pid: string, hid: number) => (hids.push(hid), this.captures.noteParamChange(s.id, pid));
    for (const [pid] of entries) results[pid] = { status: "not_sent", requested: values[pid] as Scalar };
    for (const [pid, v] of entries) {
      let prev = s.params[pid] ?? null;
      try {
        const r = (await s.call("param.set", { id: pid, v }, this.opts.defaultRpcTimeoutMs)) as { v?: Scalar; prev?: Scalar } | undefined;
        const value = r?.v ?? (v as Scalar);
        if (r?.prev !== undefined) prev = r.prev; // what the device actually had (local changes included)
        s.params[pid] = value;
        applied[pid] = { prev, value };
        results[pid] = { status: "applied", requested: v as Scalar, prev, value };
        done(pid, this.store.addHistory({ device_id: id, param_id: pid, op: "set", prev, next: value, actor: actor.name, via: actor.via, ok: true, error: null }, ts));
      } catch (e) {
        const he = mapRpcError(e);
        if (he.code === "device_timeout") {
          // The request reached the device but no answer came back. Ask for the current value so
          // the Hub does not keep showing a stale one (the SDK also re-sends it in its next pv).
          const value = await this.readParam(s, pid);
          if (value !== undefined) s.params[pid] = value;
          if (value !== undefined && sameValue(value, v as Scalar, this.paramDef(s, pid).type)) {
            applied[pid] = { prev, value };
            results[pid] = { status: "applied", requested: v as Scalar, prev, value, verified_after_timeout: true };
            done(pid, this.store.addHistory({ device_id: id, param_id: pid, op: "set", prev, next: value, actor: actor.name, via: actor.via, ok: true, error: null }, ts));
            continue;
          }
          results[pid] = { status: "sent", requested: v as Scalar, prev, value: value ?? null, error: { code: he.code, message: he.message } };
        } else {
          results[pid] = { status: "rejected", requested: v as Scalar, prev, error: { code: he.code, message: he.message } };
        }
        this.store.addHistory({ device_id: id, param_id: pid, op: "set", prev, next: v as Scalar, actor: actor.name, via: actor.via, ok: false, error: he.code }, ts);
        const touched = Object.keys(applied);
        await this.undoPartial(s, applied, results, actor);
        // params were changed and (maybe) put back: the signal moved even though the set failed
        if (touched.length) {
          for (const pid of touched) this.captures.noteParamChange(s.id, pid);
          this.effects.noteDisturbance(s.id);
        }
        this.store.addAudit({ actor: actor.name, via: actor.via, device_id: id, op: "param.set", args: values, ok: false, result: results });
        throw new HubError(he.status, he.code, he.message, { applied, results });
      }
    }
    if (hids.length) this.effects.noteChange(hids, s.id, s.telemetry, s.schema?.metrics.map((m) => m.id) ?? [], Date.now(), ts);
    this.store.addAudit({ actor: actor.name, via: actor.via, device_id: id, op: "param.set", args: values, ok: true, result: applied });
    return { applied, results };
  }

  /** A set failed part-way: put back the params it had already changed, newest first. */
  private async undoPartial(
    s: DeviceSession,
    applied: Record<string, { prev: Scalar | null; value: unknown }>,
    results: Record<string, ParamSetResult>,
    actor: Actor,
  ): Promise<void> {
    const ts = Date.now();
    for (const [pid, a] of Object.entries(applied).reverse()) {
      if (a.prev === null) continue;
      try {
        const r = (await s.call("param.set", { id: pid, v: a.prev }, this.opts.defaultRpcTimeoutMs)) as { v?: Scalar } | undefined;
        const value = r?.v ?? a.prev;
        s.params[pid] = value;
        this.store.addHistory({ device_id: s.id, param_id: pid, op: "set", prev: a.value as Scalar, next: value, actor: actor.name, via: `${actor.via}:undo-partial`, ok: true, error: null }, ts);
        results[pid] = { ...results[pid]!, status: "rolled_back", value };
        delete applied[pid];
      } catch (e) {
        // Could not confirm the put-back (review 2026-11-28 #4). The request may still have taken
        // effect, so read the value back instead of assuming it stayed applied.
        const he = mapRpcError(e);
        const now = he.code === "device_timeout" ? await this.readParam(s, pid) : undefined;
        if (now !== undefined) s.params[pid] = now;
        if (now !== undefined && sameValue(now, a.prev, s.schema?.params.find((d) => d.id === pid)?.type)) {
          this.store.addHistory({ device_id: s.id, param_id: pid, op: "set", prev: a.value as Scalar, next: now, actor: actor.name, via: `${actor.via}:undo-partial`, ok: true, error: null }, ts);
          results[pid] = { ...results[pid]!, status: "rolled_back", value: now, verified_after_timeout: true };
          delete applied[pid];
        } else {
          this.store.addHistory({ device_id: s.id, param_id: pid, op: "set", prev: a.value as Scalar, next: a.prev, actor: actor.name, via: `${actor.via}:undo-partial`, ok: false, error: he.code }, ts);
          results[pid] = { ...results[pid]!, status: "rollback_failed", value: now ?? null, error: { code: he.code, message: he.message } };
        }
      }
    }
  }

  /** A change took effect on the device: tell captures and start the before/after comparison. */
  private noteApplied(s: DeviceSession, pid: string, historyId: number): void {
    this.captures.noteParamChange(s.id, pid);
    this.effects.noteChange(historyId, s.id, s.telemetry, s.schema?.metrics.map((m) => m.id) ?? []);
  }

  /** History with each pending comparison filled in from memory. */
  history(id: string, limit: number) {
    // "pending" in the DB but not in memory: the Hub stopped before the after-window was taken,
    // so it will never finish; report it as unavailable instead of measuring forever (#7)
    return this.store
      .history(id, limit)
      .map((h) => (h.effect?.status === "pending" ? { ...h, effect: this.effects.pendingOf(h.id) ?? { ...h.effect, status: "unavailable" as const } } : h));
  }

  /** Best-effort read of one param from the device (short timeout); undefined if it fails. */
  private async readParam(s: DeviceSession, pid: string): Promise<Scalar | undefined> {
    try {
      const r = (await s.call("param.get", { id: pid }, Math.min(1000, this.opts.defaultRpcTimeoutMs))) as { v?: Scalar } | undefined;
      return r?.v;
    } catch {
      return undefined;
    }
  }

  /** persist: write current RAM value to device storage. revert: restore persisted value. */
  persistOrRevert(id: string, pid: string, op: "persist" | "revert", actor: Actor, opts: { approved?: boolean; expect?: Scalar } = {}) {
    return this.serial(id, () => this.persistOrRevertNow(id, pid, op, actor, opts));
  }

  private async persistOrRevertNow(id: string, pid: string, op: "persist" | "revert", actor: Actor, opts: { approved?: boolean; expect?: Scalar }) {
    const s = this.session(id);
    const def = this.paramDef(s, pid);
    if (!def.persist) throw new HubError(400, "unsupported", `${pid} is not persistable`);
    // A read-only param must not change through a revert either (Codex review 2026-12-01).
    if (op === "revert" && def.readonly) throw new HubError(400, "read_only", pid);
    // Save exactly what the caller saw: someone else may have changed it since (Codex review 2026-12-01).
    if (opts.expect !== undefined) {
      const cur = s.params[pid] ?? null;
      if (cur === null || !sameValue(cur, opts.expect, def.type))
        throw new HubError(409, "param_conflict", `changed since edited: ${pid}`, { stale: { [pid]: { expected: opts.expect, current: cur } } });
    }
    // A revert changes the live value, so a safety-critical param needs the same approval as a set.
    if (op === "revert" && def.safety?.confirm && !opts.approved) {
      return { id: pid, prev: s.params[pid] ?? null, value: null, approval: this.createApproval(actor, id, "param.revert", pid, {}) };
    }
    const prev = s.params[pid] ?? null;
    try {
      const r = (await s.call(op === "persist" ? "param.persist" : "param.revert", { id: pid }, this.opts.defaultRpcTimeoutMs)) as { v?: Scalar } | undefined;
      const value = r?.v ?? prev;
      if (value !== null) s.params[pid] = value;
      const hid = this.store.addHistory({ device_id: id, param_id: pid, op, prev, next: value, actor: actor.name, via: actor.via, ok: true, error: null });
      if (op === "revert" && !sameValue(value as Scalar, prev, def.type)) this.noteApplied(s, pid, hid);
      this.store.addAudit({ actor: actor.name, via: actor.via, device_id: id, op: `param.${op}`, args: { id: pid }, ok: true, result: { value } });
      return { id: pid, prev, value };
    } catch (e) {
      const he = mapRpcError(e);
      this.store.addHistory({ device_id: id, param_id: pid, op, prev, next: null, actor: actor.name, via: actor.via, ok: false, error: he.code });
      throw he;
    }
  }

  /** Restore a param to the value it had before a given history entry. */
  async rollback(id: string, historyId: number, actor: Actor) {
    const h = this.store.history(id, 10_000).find((x) => x.id === historyId);
    if (!h) throw new HubError(404, "unknown_history_entry");
    if (h.prev === null) throw new HubError(409, "no_previous_value");
    return this.setParams(id, { [h.param_id]: h.prev }, { ...actor, via: `${actor.via}:rollback` });
  }

  async invokeAction(id: string, aid: string, args: Record<string, unknown>, actor: Actor, opts: { approved?: boolean } = {}) {
    const s = this.session(id);
    const def: ActionDef | undefined = s.schema?.actions.find((a) => a.id === aid);
    if (!def) throw new HubError(404, "unknown_action", aid);
    for (const argDef of def.args ?? []) {
      const v = args[argDef.id] ?? argDef.default;
      const err = validateValue(argDef, v);
      if (err) throw new HubError(400, err.code, `${argDef.id}: ${err.msg}`);
      args[argDef.id] = v;
    }
    const unknown = Object.keys(args).filter((k) => !(def.args ?? []).some((a) => a.id === k));
    if (unknown.length) throw new HubError(400, "invalid_args", `unknown args: ${unknown.join(", ")}`);
    if (def.confirm && !opts.approved && !adminAtDashboard(actor)) {
      return { approval: this.createApproval(actor, id, "action.invoke", aid, args) };
    }
    try {
      const result = await s.call("action.invoke", { id: aid, args }, def.timeout_ms ?? this.opts.defaultRpcTimeoutMs);
      this.store.addAudit({ actor: actor.name, via: actor.via, device_id: id, op: "action.invoke", args: { id: aid, args }, ok: true, result });
      return { result };
    } catch (e) {
      const he = mapRpcError(e);
      this.store.addAudit({ actor: actor.name, via: actor.via, device_id: id, op: "action.invoke", args: { id: aid, args }, ok: false, result: he.code });
      throw he;
    }
  }

  /** Reboot waits for an approval, except from an admin in the Dashboard (see adminAtDashboard). */
  async reboot(id: string, actor: Actor, opts: { approved?: boolean } = {}) {
    const s = this.session(id);
    if (!s.hello.caps?.reboot) throw new HubError(400, "unsupported", "device does not support reboot");
    if (!opts.approved && !adminAtDashboard(actor)) return { approval: this.createApproval(actor, id, "device.reboot", "reboot", {}) };
    try {
      await s.call("device.reboot", {}, this.opts.defaultRpcTimeoutMs);
      this.store.addAudit({ actor: actor.name, via: actor.via, device_id: id, op: "device.reboot", args: {}, ok: true, result: null });
      return { result: "rebooting" };
    } catch (e) {
      throw mapRpcError(e);
    }
  }

  revokeLiveSessions(tokenId: string): void {
    for (const f of this.onTokenRevoked) f(tokenId);
  }

  /** Unregister a device: stop its captures, close its connection, drop its secret. */
  removeDevice(id: string, actor: Actor): void {
    if (!this.store.getDevice(id)) throw new HubError(404, "unknown_device");
    this.captures.stopDevice(id);
    this.effects.forgetDevice(id);
    this.archive.forgetDevice(id);
    this.longlogs.forgetDevice(id);
    this.devices.forget(id);
    for (const a of this.approvals.values()) if (a.device_id === id && a.status === "pending") a.status = "rejected";
    this.store.removeDevice(id);
    this.store.addAudit({ actor: actor.name, via: actor.via, device_id: id, op: "admin.device_remove", args: { id }, ok: true, result: null });
  }

  // --- captures --------------------------------------------------------------

  private cap<T>(fn: () => T): T {
    try {
      return fn();
    } catch (e) {
      if (e instanceof CaptureError) {
        const status = e.code === "unknown_capture" || e.code === "unknown_metric" ? 404 : 409;
        throw new HubError(status, e.code, e.message);
      }
      throw e;
    }
  }

  startCapture(id: string, o: { metrics?: string[]; duration_ms?: number; label?: string }, actor: Actor) {
    const s = this.session(id);
    const schema = s.schema;
    if (!schema) throw new HubError(409, "no_schema");
    const all = schema.metrics.map((m) => m.id);
    const metrics = o.metrics?.length ? o.metrics : all;
    const unknown = metrics.filter((m) => !all.includes(m));
    if (unknown.length) throw new HubError(404, "unknown_metric", unknown.join(", "));
    const rec = this.cap(() => this.captures.start({
      deviceId: id,
      tel: s.telemetry,
      metrics,
      params: { ...s.params },
      fw: s.hello.fw,
      schemaHash: s.schemaHash,
      sampleRates: Object.fromEntries(schema.metrics.filter((m) => metrics.includes(m.id)).map((m) => [m.id, m.rate_hz])),
      durationMs: o.duration_ms,
      label: o.label,
      actor: `${actor.name} (${actor.via})`,
    }));
    this.store.addAudit({ actor: actor.name, via: actor.via, device_id: id, op: "capture.start", args: { capture: rec.id, ...o }, ok: true, result: null });
    return rec;
  }

  stopCapture(cid: string, actor: Actor) {
    const rec = this.cap(() => this.captures.stop(cid));
    this.store.addAudit({ actor: actor.name, via: actor.via, device_id: rec.device_id, op: "capture.stop", args: { capture: cid }, ok: true, result: null });
    return rec;
  }

  // --- long logs ---------------------------------------------------------------

  private ll<T>(f: () => T): T {
    try {
      return f();
    } catch (e) {
      if (e instanceof LongLogError) throw new HubError(e.status, e.code, e.message);
      throw e;
    }
  }

  startLongLog(id: string, o: { metrics?: string[]; duration_ms?: number; label?: string }, actor: Actor) {
    const s = this.session(id);
    const schema = s.schema;
    if (!schema) throw new HubError(409, "no_schema");
    const all = schema.metrics.map((m) => m.id);
    const metrics = o.metrics?.length ? o.metrics : all;
    const unknown = metrics.filter((m) => !all.includes(m));
    if (unknown.length) throw new HubError(404, "unknown_metric", unknown.join(", "));
    const rec = this.ll(() =>
      this.longlogs.start({
        deviceId: id,
        tel: s.telemetry,
        metrics,
        durationMs: o.duration_ms,
        label: o.label,
        fw: s.hello.fw,
        schemaHash: s.schemaHash,
        params: { ...s.params }, // the values at the start; s.params keeps changing (review 2026-11-28 #8)
        rates: Object.fromEntries(schema.metrics.filter((m) => metrics.includes(m.id)).map((m) => [m.id, m.rate_hz ?? null])),
        actor: `${actor.name} (${actor.via})`,
      }),
    );
    this.store.addAudit({ actor: actor.name, via: actor.via, device_id: id, op: "longlog.start", args: { log: rec.id, ...o }, ok: true, result: null });
    return rec;
  }

  stopLongLog(lid: string, actor: Actor) {
    const rec = this.ll(() => this.longlogs.stop(lid));
    this.store.addAudit({ actor: actor.name, via: actor.via, device_id: rec.device_id, op: "longlog.stop", args: { log: lid }, ok: true, result: null });
    return rec;
  }

  deleteLongLog(lid: string, actor: Actor) {
    const rec = this.ll(() => this.longlogs.get(lid));
    this.ll(() => this.longlogs.delete(lid));
    this.store.addAudit({ actor: actor.name, via: actor.via, device_id: rec.device_id, op: "longlog.delete", args: { log: lid }, ok: true, result: null });
  }

  getLongLog(lid: string) {
    return this.ll(() => this.longlogs.get(lid));
  }

  /** A long log plus how many samples each metric has (0 = it never sent any, e.g. a stream that was off). */
  getLongLogDetail(lid: string) {
    return this.ll(() => ({ ...this.longlogs.get(lid), counts: this.longlogs.counts(lid) }));
  }

  listLongLogs(device?: string) {
    return { logs: this.longlogs.list(device), used_bytes: this.longlogs.usedBytes, max_bytes: this.longlogs.opts.maxBytes };
  }

  longLogSeries(lid: string, metrics: string[] | undefined, from: number | undefined, to: number | undefined, maxPoints: number) {
    // flush first, so the default range covers what was buffered (Codex review 2026-12-01)
    this.ll(() => this.longlogs.flushLog(lid));
    const rec = this.getLongLog(lid);
    const f = from ?? rec.first_t ?? rec.started_at;
    const t = to ?? (rec.last_t ?? rec.started_at) + 1;
    const want = metrics?.length ? metrics.filter((m) => rec.metrics.includes(m)) : rec.metrics;
    return { from: f, to: t, series: Object.fromEntries(want.map((m) => [m, this.longlogs.series(lid, m, f, t, maxPoints)])) };
  }

  longLogCsv(lid: string, metrics: string[] | undefined) {
    this.getLongLog(lid);
    return this.longlogs.csv(lid, metrics);
  }

  getCapture(cid: string) {
    return this.cap(() => this.captures.get(cid));
  }
  captureSeries(cid: string, metrics: string[] | undefined, maxPoints: number) {
    return this.cap(() => this.captures.series(cid, metrics, maxPoints));
  }
  analyzeCapture(cid: string, metrics?: string[]) {
    return this.cap(() => this.captures.analyze(cid, metrics));
  }
  compareCaptures(a: string, b: string, metrics?: string[]) {
    return this.cap(() => this.captures.compare(a, b, metrics));
  }
  captureCsv(cid: string, metrics?: string[]) {
    return this.cap(() => this.captures.csv(cid, metrics));
  }

  // --- approvals -------------------------------------------------------------

  private createApproval(actor: Actor, deviceId: string, kind: Approval["kind"], target: string, args: Record<string, unknown>, expect?: Record<string, Scalar>): Approval {
    const waiting = this.listApprovals().filter((x) => x.status === "pending" && x.device_id === deviceId).length;
    if (waiting >= MAX_PENDING_APPROVALS_PER_DEVICE)
      throw new HubError(429, "too_many_approvals", `${waiting} requests for this device are already waiting; approve or reject them first`);
    const a: Approval = { id: randomHex(8), created_at: Date.now(), requested_by: actor, device_id: deviceId, kind, target, args, status: "pending", ...(expect && Object.keys(expect).length ? { expect } : {}) };
    this.approvals.set(a.id, a);
    this.store.addAudit({ actor: actor.name, via: actor.via, device_id: deviceId, op: "approval.requested", args: { id: a.id, kind, target, args }, ok: true, result: null });
    return a;
  }

  listApprovals(): Approval[] {
    const now = Date.now();
    for (const a of this.approvals.values())
      if (a.status === "pending" && now - a.created_at > this.opts.approvalTtlMs) a.status = "expired";
    // Finished requests are kept for a while to be looked at, then forgotten (the audit log keeps
    // them), so repeated requests cannot grow memory without bound (Codex review 2026-12-01).
    const done = [...this.approvals.values()].filter((a) => a.status !== "pending" && a.status !== "executing").sort((x, y) => y.created_at - x.created_at);
    for (const [i, a] of done.entries()) if (i >= MAX_FINISHED_APPROVALS || now - a.created_at > FINISHED_APPROVAL_KEEP_MS) this.approvals.delete(a.id);
    return [...this.approvals.values()].sort((x, y) => y.created_at - x.created_at);
  }

  async decideApproval(approvalId: string, decision: "approve" | "reject", actor: Actor) {
    this.listApprovals(); // refresh expiry
    const a = this.approvals.get(approvalId);
    if (!a) throw new HubError(404, "unknown_approval");
    if (a.status !== "pending") throw new HubError(409, `approval_${a.status}`);
    // Only admin tokens reach this point (the route requires the admin scope). An admin may approve
    // its own request: that is the explicit second step a human takes. AI agents must not hold an
    // admin token at all (the MCP server refuses one; see docs/security.md).
    this.store.addAudit({ actor: actor.name, via: actor.via, device_id: a.device_id, op: `approval.${decision}`, args: { id: a.id }, ok: true, result: null });
    if (decision === "reject") {
      a.status = "rejected";
      return a;
    }
    a.decided_by = actor.name;
    // Claim it before the first await: a second approve (or a reject) arriving while the device
    // call runs must not run the action again (review 2026-11-28 #1).
    a.status = "executing";
    const onBehalf: Actor = { ...a.requested_by, name: `${a.requested_by.name} (approved by ${actor.name})` };
    try {
      if (a.kind === "param.set") a.result = await this.setParams(a.device_id, a.args, onBehalf, { approved: true, ...(a.expect ? { expect: a.expect } : {}) });
      else if (a.kind === "param.revert") a.result = await this.persistOrRevert(a.device_id, a.target, "revert", onBehalf, { approved: true });
      else if (a.kind === "action.invoke") a.result = await this.invokeAction(a.device_id, a.target, a.args, onBehalf, { approved: true });
      else a.result = await this.reboot(a.device_id, onBehalf, { approved: true });
      a.status = "approved";
    } catch (e) {
      // Executing failed (device offline, timeout, device-side error): nothing ran, or the
      // device refused. The approval is closed as "failed" so it never looks applied.
      a.status = "failed";
      a.error = e instanceof HubError ? { code: e.code, message: e.message } : { code: "internal", message: String(e) };
      this.store.addAudit({ actor: actor.name, via: actor.via, device_id: a.device_id, op: "approval.failed", args: { id: a.id }, ok: false, result: a.error });
      throw e;
    }
    return a;
  }
}
