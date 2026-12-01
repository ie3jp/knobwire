/**
 * Mock Knobwire device. Behaves like the planned Arduino SDK:
 *  - sampling runs on its own timer and never waits for the network
 *  - samples go to a bounded per-metric buffer; overflow drops the oldest and is reported
 *  - telemetry is batched; batches carry seq numbers and device-monotonic µs timestamps
 *  - reconnects with exponential backoff + jitter
 * It also supports fault injection for integration tests.
 */
import { EventEmitter } from "node:events";
import { WebSocket } from "ws";
import {
  PROTOCOL_VERSION,
  parseHubMessage,
  validateValue,
  type DeviceSchema,
  type ErrorCode,
  type RequestMsg,
  type Scalar,
} from "@knobwire/protocol";
import { authMac, randomHex, schemaHash } from "@knobwire/protocol/crypto";

export interface MockFaults {
  /** Skip sending every Nth batch (seq still advances) to simulate packet loss. */
  dropBatchEvery?: number;
  /** Delay every RPC response by this many ms. */
  responseDelayMs?: number;
  /** Use a wrong secret for the auth MAC. */
  badSecret?: boolean;
  /** Do not answer RPCs at all. */
  ignoreRequests?: boolean;
  /** Run these methods but never send the response (a response lost on the way back). */
  dropResponsesFor?: string[];
  /** Refuse param.set for these param ids (as a device would for a value it cannot take now). */
  rejectParams?: string[];
}

export interface MockDeviceOptions {
  url: string;
  deviceId: string;
  secret: string;
  fw?: string;
  /** Board name reported in hello (default "mock"). */
  board?: string;
  /** Number of generic `ch.N` metrics (default 3). */
  channels?: number;
  sampleHz?: number;
  batchMs?: number;
  /** Per-metric buffer capacity in samples (default 2000). */
  bufferSamples?: number;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  faults?: MockFaults;
  /** Extra actions: id -> handler. Throw MockActionError to fail. */
  actions?: Record<string, (args: Record<string, unknown>) => unknown | Promise<unknown>>;
  /** Replace the built-in schema (used to simulate a specific product, e.g. in demos). */
  schema?: DeviceSchema;
  /**
   * Custom signal model, called once per sample tick with the device time and current param values.
   * Return a value per metric id; metrics left out are not sampled this tick (lets a metric run slower).
   */
  sampler?: (tSec: number, values: Readonly<Record<string, Scalar>>) => Record<string, number>;
}

export class MockActionError extends Error {
  constructor(readonly code: ErrorCode, message?: string) {
    super(message ?? code);
  }
}

export function defaultSchema(channels: number): DeviceSchema {
  return {
    params: [
      { id: "gain", name: "Gain", type: "f32", default: 1, min: 0, max: 10, step: 0.01, persist: true, group: "signal" },
      { id: "offset", name: "Offset", type: "f32", default: 0, min: -100, max: 100, persist: true, group: "signal" },
      { id: "freq_hz", name: "Frequency", type: "f32", unit: "Hz", default: 1, min: 0.01, max: 50, persist: true, group: "signal" },
      { id: "mode", type: "enum", default: "sine", options: ["sine", "square", "noise"], persist: true, group: "signal" },
      { id: "enabled", type: "bool", default: true, group: "signal" },
      { id: "fw.build", type: "string", default: "mock", readonly: true, group: "system" },
      {
        id: "motor.limit", name: "Motor limit", type: "f32", unit: "%", default: 20, min: 0, max: 100, group: "safety",
        persist: true,
        safety: { confirm: true, max_step: 10, note: "example of a safety-relevant param" },
      },
    ],
    metrics: [
      ...Array.from({ length: channels }, (_, i) => ({ id: `ch.${i}`, type: "f32" as const, unit: "V", group: "signal" })),
      { id: "system.uptime", type: "f32" as const, unit: "s", group: "system", rate_hz: 1 },
    ],
    actions: [
      { id: "ping", desc: "Returns pong" },
      { id: "fail", desc: "Always fails with precondition_failed", preconditions: "never satisfied" },
      { id: "sleep", desc: "Waits ms then returns", args: [{ id: "ms", type: "i32", default: 100, min: 0, max: 60000 }], timeout_ms: 70000 },
      { id: "calibrate", desc: "Pretend calibration", confirm: true },
    ],
    states: [{ id: "running", type: "bool" }],
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class MockDevice extends EventEmitter {
  readonly schema: DeviceSchema;
  readonly hash: string;
  bootId = randomHex(4);
  private bootStart = performance.now();
  private ws: WebSocket | null = null;
  private ready = false;
  private stopped = true;
  private attempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private sampleTimer: NodeJS.Timeout | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private produced = 0; // samples produced per metric since boot
  private seq = 0;
  private pendingDrop = 0;
  private buffers: { dt: number[]; v: number[] }[];
  values: Record<string, Scalar> = {};
  /** Simulated NVS: survives reconnects and reboots. */
  persisted: Record<string, Scalar> = {};
  readonly counters = { batchesSent: 0, batchesSkipped: 0, samplesSent: 0, samplesDropped: 0, connects: 0, authRejected: 0 };
  readonly opts: Required<Omit<MockDeviceOptions, "faults" | "actions" | "fw" | "board" | "schema" | "sampler">> &
    Pick<MockDeviceOptions, "faults" | "actions" | "fw" | "board" | "schema" | "sampler">;

  constructor(opts: MockDeviceOptions) {
    super();
    this.opts = {
      channels: 3,
      sampleHz: 100,
      batchMs: 50,
      bufferSamples: 2000,
      reconnectMinMs: 200,
      reconnectMaxMs: 5000,
      ...opts,
    };
    this.schema = this.opts.schema ?? defaultSchema(this.opts.channels);
    this.hash = schemaHash(this.schema);
    this.buffers = this.schema.metrics.map(() => ({ dt: [], v: [] }));
    this.resetValues();
  }

  get faults(): MockFaults {
    return (this.opts.faults ??= {});
  }
  get connected(): boolean {
    return this.ready;
  }
  /** Device monotonic time in µs since (simulated) boot. */
  nowUs(): number {
    return Math.floor((performance.now() - this.bootStart) * 1000);
  }
  get samplesProduced(): number {
    return this.produced;
  }

  private resetValues(): void {
    for (const p of this.schema.params) this.values[p.id] = this.persisted[p.id] ?? p.default;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.startSampling();
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.sampleTimer) clearInterval(this.sampleTimer);
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.sampleTimer = this.flushTimer = this.reconnectTimer = null;
    const ws = this.ws;
    this.ws = null;
    this.ready = false;
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((r) => {
        ws.once("close", () => r());
        ws.close();
        setTimeout(() => {
          ws.terminate();
          r();
        }, 500);
      });
    }
  }

  // --- sampling (independent of the network) -------------------------------

  private startSampling(): void {
    this.sampleTimer = setInterval(() => this.sampleTick(), 5);
    this.flushTimer = setInterval(() => this.flush(), this.opts.batchMs);
  }

  private signal(ch: number, tSec: number): number {
    if (this.values.enabled === false) return 0;
    const gain = Number(this.values.gain);
    const off = Number(this.values.offset);
    const f = Number(this.values.freq_hz);
    const phase = 2 * Math.PI * f * tSec + ch;
    switch (this.values.mode) {
      case "square":
        return off + gain * (Math.sin(phase) >= 0 ? 1 : -1);
      case "noise":
        return off + gain * (Math.random() * 2 - 1);
      default:
        return off + gain * Math.sin(phase);
    }
  }

  private sampleTick(): void {
    const due = Math.floor((this.nowUs() / 1e6) * this.opts.sampleHz);
    const cap = this.opts.bufferSamples;
    while (this.produced < due) {
      const tUs = Math.round((this.produced / this.opts.sampleHz) * 1e6);
      const tSec = tUs / 1e6;
      this.produced++;
      const custom = this.opts.sampler?.(tSec, this.values);
      this.schema.metrics.forEach((m, i) => {
        if (custom) {
          const v = custom[m.id];
          if (v !== undefined) this.push(i, tUs, v, cap);
          return;
        }
        // system.uptime is sampled at 1 Hz
        if (m.id === "system.uptime" && this.produced % Math.max(1, Math.round(this.opts.sampleHz)) !== 0) return;
        const v = m.id === "system.uptime" ? tSec : this.signal(i, tSec);
        this.push(i, tUs, v, cap);
      });
    }
  }

  private push(i: number, tUs: number, v: number, cap: number): void {
    const b = this.buffers[i]!;
    if (b.v.length >= cap) {
      b.dt.shift();
      b.v.shift();
      this.pendingDrop++;
      this.counters.samplesDropped++;
    }
    b.dt.push(tUs);
    b.v.push(v);
  }

  private flush(): void {
    if (!this.ready || !this.ws) return; // keep buffering (bounded) while offline
    // Backpressure: don't queue more if the socket is not draining.
    if (this.ws.bufferedAmount > 256 * 1024) return;
    let t0 = Infinity;
    for (const b of this.buffers) if (b.dt.length && b.dt[0]! < t0) t0 = b.dt[0]!;
    if (t0 === Infinity) return;
    const s: [number, number[], number[]][] = [];
    let n = 0;
    this.buffers.forEach((b, i) => {
      if (!b.v.length) return;
      s.push([i, b.dt.map((t) => t - t0), b.v]);
      n += b.v.length;
      this.buffers[i] = { dt: [], v: [] };
    });
    const seq = this.seq++;
    const drop = this.pendingDrop;
    this.pendingDrop = 0;
    const every = this.faults.dropBatchEvery;
    if (every && (seq + 1) % every === 0) {
      this.counters.batchesSkipped++;
      return; // simulated loss: seq consumed, nothing sent
    }
    this.send({ t: "tm", seq, boot: this.bootId, t0, s, drop });
    this.counters.batchesSent++;
    this.counters.samplesSent += n;
  }

  // --- connection ------------------------------------------------------------

  /** Test helper: send a raw protocol message as this device (e.g. a pv for a change made on the device). */
  sendRaw(obj: unknown): void {
    this.send(obj);
  }

  private send(obj: unknown): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }

  private connect(): void {
    if (this.stopped) return;
    const ws = new WebSocket(this.opts.url);
    this.ws = ws;
    ws.on("open", () => {
      this.send({
        t: "hello", proto: [PROTOCOL_VERSION], device_id: this.opts.deviceId, boot_id: this.bootId,
        fw: this.opts.fw ?? "mock-0.1.0", sdk: "knobwire-mock/0.1.0", board: this.opts.board ?? "mock", caps: { persist: true, reboot: true },
      });
    });
    ws.on("message", (data) => void this.onMessage(ws, data.toString()));
    ws.on("close", (code) => {
      if (this.ws === ws) {
        this.ws = null;
        if (this.ready) this.emit("disconnected", code);
        this.ready = false;
        if (code === 4003) {
          this.counters.authRejected++;
          this.emit("auth_failed");
        }
        this.scheduleReconnect();
      }
    });
    ws.on("error", () => {
      /* close follows */
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const base = Math.min(this.opts.reconnectMaxMs, this.opts.reconnectMinMs * 2 ** this.attempt);
    const delay = base / 2 + Math.random() * (base / 2);
    this.attempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private async onMessage(ws: WebSocket, raw: string): Promise<void> {
    const p = parseHubMessage(raw);
    if (!p.ok) return;
    const msg = p.msg;
    if (msg.t === "challenge") {
      const secret = this.faults.badSecret ? "00".repeat(32) : this.opts.secret;
      this.send({ t: "auth", mac: authMac(secret, msg.nonce, this.opts.deviceId, this.bootId) });
    } else if (msg.t === "welcome") {
      if (msg.known_schema_hash !== this.hash) this.send({ t: "schema", hash: this.hash, schema: this.schema });
      this.send({ t: "pv", v: this.values });
      this.send({ t: "state", ts: this.nowUs(), v: { running: true } });
      this.ready = true;
      this.attempt = 0;
      this.counters.connects++;
      this.emit("connected");
    } else if (msg.t === "req") {
      if (this.faults.ignoreRequests) return;
      if (this.faults.responseDelayMs) await sleep(this.faults.responseDelayMs);
      if (ws !== this.ws) return;
      await this.handleRequest(msg);
    }
  }

  private reply(id: number, r: unknown): void {
    if (this.dropNext) return void (this.dropNext = false);
    this.send({ t: "res", id, ok: true, r });
  }
  private replyErr(id: number, code: ErrorCode, msg?: string): void {
    this.send({ t: "res", id, ok: false, e: { code, msg } });
  }

  private dropNext = false;
  private async handleRequest(req: RequestMsg): Promise<void> {
    this.dropNext = !!this.faults.dropResponsesFor?.includes(req.m);
    const a = req.a;
    const pid = typeof a.id === "string" ? a.id : "";
    const pdef = this.schema.params.find((p) => p.id === pid);
    switch (req.m) {
      case "param.get":
        return pdef ? this.reply(req.id, { v: this.values[pid] }) : this.replyErr(req.id, "unknown_id", pid);
      case "param.set": {
        if (!pdef) return this.replyErr(req.id, "unknown_id", pid);
        if (pdef.readonly) return this.replyErr(req.id, "read_only", pid);
        // Device-side validation is authoritative, regardless of what the Hub checked.
        const err = validateValue(pdef, a.v);
        if (err) return this.replyErr(req.id, err.code, err.msg);
        if (this.faults.rejectParams?.includes(pid)) return this.replyErr(req.id, "out_of_range", `${pid}: refused by device`);
        const prev = this.values[pid];
        this.values[pid] = a.v as Scalar;
        return this.reply(req.id, { v: this.values[pid], prev });
      }
      case "param.persist":
        if (!pdef?.persist) return this.replyErr(req.id, pdef ? "unsupported" : "unknown_id", pid);
        this.persisted[pid] = this.values[pid]!;
        return this.reply(req.id, { v: this.persisted[pid] });
      case "param.revert":
        if (!pdef?.persist) return this.replyErr(req.id, pdef ? "unsupported" : "unknown_id", pid);
        this.values[pid] = this.persisted[pid] ?? pdef.default;
        return this.reply(req.id, { v: this.values[pid] });
      case "action.invoke": {
        const args = (a.args ?? {}) as Record<string, unknown>;
        try {
          const custom = this.opts.actions?.[pid];
          if (custom) return this.reply(req.id, await custom(args));
          if (pid === "ping") return this.reply(req.id, { pong: true, t: this.nowUs() });
          if (pid === "fail") throw new MockActionError("precondition_failed", "never satisfied");
          if (pid === "sleep") {
            await sleep(Number(args.ms ?? 0));
            return this.reply(req.id, { slept: args.ms });
          }
          if (pid === "calibrate") return this.reply(req.id, { calibrated: true });
          return this.replyErr(req.id, "unknown_id", pid);
        } catch (e) {
          if (e instanceof MockActionError) return this.replyErr(req.id, e.code, e.message);
          return this.replyErr(req.id, "internal", String(e));
        }
      }
      case "device.reboot":
        this.reply(req.id, { rebooting: true });
        setTimeout(() => void this.simulateReboot(), 20);
        return;
      case "telemetry.config":
        return this.replyErr(req.id, "unsupported");
    }
  }

  /** New boot id, time base restarts, RAM params reset to persisted values. */
  async simulateReboot(): Promise<void> {
    this.ready = false;
    const ws = this.ws;
    this.ws = null;
    ws?.terminate();
    this.bootId = randomHex(4);
    this.bootStart = performance.now();
    this.produced = 0;
    this.seq = 0;
    this.pendingDrop = 0;
    this.buffers = this.schema.metrics.map(() => ({ dt: [], v: [] }));
    this.resetValues();
    this.attempt = 0;
    this.emit("rebooted");
    if (!this.stopped) this.connect();
  }

  /** Close the socket abruptly without stopping (simulates Wi-Fi loss). */
  dropConnection(): void {
    this.ws?.terminate();
  }
}
