/**
 * Device-facing WebSocket endpoint: handshake, authentication, heartbeat,
 * telemetry ingest and RPC to devices.
 */
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import {
  CloseCode,
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOLS,
  parseDeviceMessage,
  type DeviceMessage,
  type DeviceSchema,
  type ErrorCode,
  type EventMsg,
  type HelloMsg,
  type LogMsg,
  type RpcMethod,
  type Scalar,
} from "@knobwire/protocol";
import { authMac, randomHex, verifyMac } from "@knobwire/protocol/crypto";
import type { Store } from "./store.js";
import { DeviceTelemetry, RingBuffer } from "./telemetry.js";

/** Hub-wide, so a late answer from an old connection can never match a request on a new one. */
let nextReqId = 1;

export interface DeviceServerOptions {
  host: string;
  port: number;
  path: string;
  handshakeTimeoutMs: number;
  heartbeatMs: number;
  maxMsgBytes: number;
  telemetryCapacity: number;
  logCapacity: number;
  /** Max queued bytes to a device before RPCs are refused (backpressure). */
  maxSendBufferBytes: number;
}

export class RpcError extends Error {
  constructor(
    readonly code: ErrorCode | "disconnected" | "not_connected" | "backpressure",
    message?: string,
  ) {
    super(message ?? code);
  }
}

interface Pending {
  resolve: (r: unknown) => void;
  reject: (e: RpcError) => void;
  timer: NodeJS.Timeout;
}

/** A device with an authenticated, live connection. */
export class DeviceSession {
  readonly sessionId = randomHex(8);
  readonly connectedAt = Date.now();
  lastMessageAt = Date.now();
  schema: DeviceSchema | null = null;
  schemaHash: string | null = null;
  params: Record<string, Scalar> = {};
  states: Record<string, Scalar> = {};

  private pending = new Map<number, Pending>();
  missedPongs = 0;

  constructor(
    readonly ws: WebSocket,
    readonly hello: HelloMsg,
    readonly telemetry: DeviceTelemetry,
    readonly logs: RingBuffer<LogMsg & { hub_ms: number }>,
    readonly events: RingBuffer<EventMsg & { hub_ms: number }>,
    private readonly maxSendBufferBytes: number,
  ) {}

  get id(): string {
    return this.hello.device_id;
  }

  send(obj: unknown): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }

  call(method: RpcMethod, args: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new RpcError("disconnected"));
    if (this.ws.bufferedAmount > this.maxSendBufferBytes)
      return Promise.reject(new RpcError("backpressure", "device send buffer full"));
    const id = nextReqId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcError("timeout", `${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ t: "req", id, m: method, a: args, to: timeoutMs });
    });
  }

  resolveResponse(id: number, ok: boolean, r: unknown, e?: { code: ErrorCode; msg?: string }): void {
    const p = this.pending.get(id);
    if (!p) return; // late response after timeout: ignore
    this.pending.delete(id);
    clearTimeout(p.timer);
    if (ok) p.resolve(r);
    else p.reject(new RpcError(e?.code ?? "internal", e?.msg));
  }

  failAll(reason: RpcError): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(reason);
    }
    this.pending.clear();
  }
}

export interface DeviceServerEvents {
  onOnline?: (s: DeviceSession) => void;
  onOffline?: (s: DeviceSession, reason: string) => void;
  /** pv reported values that differ from what the Hub knew (changed on the device itself). */
  onParamsChanged?: (s: DeviceSession, params: string[]) => void;
  onAuthFailed?: (deviceId: string | null, reason: string) => void;
}

export class DeviceServer {
  private http: HttpServer;
  private wss: WebSocketServer;
  private heartbeat: NodeJS.Timeout | null = null;
  readonly sessions = new Map<string, DeviceSession>();
  /** Telemetry survives reconnects of the same device within a Hub run. */
  private telemetry = new Map<string, DeviceTelemetry>();
  private logs = new Map<string, RingBuffer<LogMsg & { hub_ms: number }>>();
  private events = new Map<string, RingBuffer<EventMsg & { hub_ms: number }>>();

  constructor(
    private readonly store: Store,
    private readonly opts: DeviceServerOptions,
    private readonly ev: DeviceServerEvents = {},
  ) {
    this.http = createServer((_req, res) => {
      res.writeHead(426, { "content-type": "text/plain" }).end("websocket upgrade required\n");
    });
    this.wss = new WebSocketServer({ server: this.http, path: opts.path, maxPayload: opts.maxMsgBytes });
    this.wss.on("connection", (ws) => this.handleConnection(ws));
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.http.once("error", reject);
      this.http.listen(this.opts.port, this.opts.host, () => resolve());
    });
    this.heartbeat = setInterval(() => this.tickHeartbeat(), this.opts.heartbeatMs);
    return (this.http.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const s of this.sessions.values()) s.ws.close(CloseCode.shutdown, "hub shutdown");
    for (const c of this.wss.clients) c.terminate();
    await new Promise<void>((r) => this.wss.close(() => r()));
    await new Promise<void>((r) => this.http.close(() => r()));
    this.http.closeAllConnections?.();
  }

  get path(): string {
    return this.opts.path;
  }

  /**
   * Drop a device completely: close its live connection and forget its in-memory telemetry,
   * logs and events. Used when a device is removed from the registry, so a connection that
   * authenticated with the old secret cannot stay in control (or survive a re-registration).
   */
  forget(id: string, reason = "device removed"): void {
    const s = this.sessions.get(id);
    if (s) {
      this.sessions.delete(id);
      s.failAll(new RpcError("disconnected", reason));
      s.ws.close(CloseCode.authFailed, reason);
      this.ev.onOffline?.(s, reason);
    }
    this.telemetry.delete(id);
    this.logs.delete(id);
    this.events.delete(id);
  }

  telemetryOf(id: string): DeviceTelemetry | undefined {
    return this.telemetry.get(id);
  }
  logsOf(id: string) {
    return this.logs.get(id);
  }
  eventsOf(id: string) {
    return this.events.get(id);
  }

  private tickHeartbeat(): void {
    for (const s of this.sessions.values()) {
      if (s.missedPongs >= 2) {
        s.ws.terminate(); // close handler marks it offline
        continue;
      }
      s.missedPongs++;
      s.ws.ping();
    }
  }

  private handleConnection(ws: WebSocket): void {
    let stage: "hello" | "auth" | "ready" = "hello";
    let hello: HelloMsg | null = null;
    let nonce = "";
    let session: DeviceSession | null = null;

    const hsTimer = setTimeout(() => {
      if (stage !== "ready") ws.close(CloseCode.handshakeTimeout, "handshake timeout");
    }, this.opts.handshakeTimeoutMs);

    const fail = (code: number, reason: string) => {
      ws.close(code, reason.slice(0, 120));
    };

    ws.on("pong", () => {
      if (session) session.missedPongs = 0;
    });

    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (isBinary) return fail(CloseCode.protocolError, "binary frames not supported in v1");
      const parsed = parseDeviceMessage(data.toString("utf8"));
      if (!parsed.ok) {
        if (stage !== "ready") return fail(CloseCode.protocolError, "invalid message");
        session?.logs.push({
          t: "log", seq: 0, ts: 0, level: "warn", msg: `hub: dropped invalid message: ${parsed.error.slice(0, 200)}`,
          hub_ms: Date.now(),
        });
        return;
      }
      const msg = parsed.msg;

      if (stage === "hello") {
        if (msg.t !== "hello") return fail(CloseCode.protocolError, "expected hello");
        if (!msg.proto.some((p) => SUPPORTED_PROTOCOLS.includes(p)))
          return fail(CloseCode.unsupportedVersion, "unsupported protocol version");
        hello = msg;
        nonce = randomHex(16);
        stage = "auth";
        ws.send(JSON.stringify({ t: "challenge", proto: PROTOCOL_VERSION, nonce }));
        return;
      }

      if (stage === "auth") {
        if (msg.t !== "auth" || !hello) return fail(CloseCode.protocolError, "expected auth");
        const secret = this.store.deviceSecret(hello.device_id);
        const ok = secret !== null && verifyMac(authMac(secret, nonce, hello.device_id, hello.boot_id), msg.mac);
        if (!ok) {
          this.ev.onAuthFailed?.(hello.device_id, secret === null ? "unknown device" : "bad mac");
          return fail(CloseCode.authFailed, "authentication failed");
        }
        clearTimeout(hsTimer);
        stage = "ready";
        session = this.openSession(ws, hello);
        return;
      }

      if (!session) return;
      try {
        this.handleSessionMessage(session, msg);
      } catch (e) {
        // A storage error (disk full…) while handling one message must not stop the Hub: report it
        // on the device's log and keep the connection (Codex review 2026-12-01).
        session.logs.push({ t: "log", seq: 0, ts: 0, level: "error", msg: `hub: could not handle ${msg.t}: ${String(e).slice(0, 200)}`, hub_ms: Date.now() });
      }
    });

    ws.on("close", (code, reason) => {
      clearTimeout(hsTimer);
      if (session) {
        session.failAll(new RpcError("disconnected"));
        if (this.sessions.get(session.id) === session) {
          this.sessions.delete(session.id);
          this.ev.onOffline?.(session, `${code} ${reason.toString()}`.trim());
        }
      }
    });
    ws.on("error", () => {
      /* close follows */
    });
  }

  private openSession(ws: WebSocket, hello: HelloMsg): DeviceSession {
    const id = hello.device_id;
    const prev = this.sessions.get(id);
    if (prev) {
      // A device can only have one live connection; the newest wins.
      this.sessions.delete(id);
      prev.failAll(new RpcError("disconnected", "replaced by new connection"));
      prev.ws.close(CloseCode.replaced, "replaced by new connection");
      this.ev.onOffline?.(prev, "replaced");
    }
    let tel = this.telemetry.get(id);
    if (!tel) this.telemetry.set(id, (tel = new DeviceTelemetry(this.opts.telemetryCapacity)));
    let logs = this.logs.get(id);
    if (!logs) this.logs.set(id, (logs = new RingBuffer(this.opts.logCapacity)));
    let events = this.events.get(id);
    if (!events) this.events.set(id, (events = new RingBuffer(this.opts.logCapacity)));

    const s = new DeviceSession(ws, hello, tel, logs, events, this.opts.maxSendBufferBytes);
    const known = this.store.getDevice(id);
    if (known?.schema && known.schema_hash) {
      s.schema = known.schema;
      s.schemaHash = known.schema_hash;
      tel.setMetrics(known.schema.metrics);
    }
    this.store.touchDevice(id, hello.fw);
    this.sessions.set(id, s);
    s.send({
      t: "welcome",
      session_id: s.sessionId,
      hub_time_ms: Date.now(),
      known_schema_hash: known?.schema_hash ?? null,
      limits: { max_msg_bytes: this.opts.maxMsgBytes, heartbeat_ms: this.opts.heartbeatMs },
    });
    this.ev.onOnline?.(s);
    return s;
  }

  private handleSessionMessage(s: DeviceSession, msg: DeviceMessage): void {
    const now = Date.now();
    s.lastMessageAt = now;
    switch (msg.t) {
      case "schema": {
        // The hash is opaque and device-computed (any stable digest of the device's own
        // serialization); the Hub only compares it for equality.
        s.schema = msg.schema;
        s.schemaHash = msg.hash;
        s.telemetry.setMetrics(msg.schema.metrics);
        this.store.saveSchema(s.id, msg.hash, msg.schema);
        return;
      }
      case "pv": {
        // Only declared params are kept (unknown keys would grow memory). A value that differs from
        // what the Hub knew was changed on the device itself: captures and comparisons are told.
        const declared = new Set(s.schema?.params.map((p) => p.id) ?? []);
        const changed: string[] = [];
        for (const [k, v] of Object.entries(msg.v)) {
          if (!declared.has(k)) continue;
          if (k in s.params && s.params[k] !== v) changed.push(k);
          s.params[k] = v;
        }
        if (changed.length) this.ev.onParamsChanged?.(s, changed);
        return;
      }
      case "state": {
        const declared = new Set(s.schema?.states?.map((x) => x.id) ?? []);
        for (const [k, v] of Object.entries(msg.v)) if (declared.has(k)) s.states[k] = v;
        return;
      }
      case "tm":
        // samples belong to the boot this connection announced; anything else is dropped
        if (msg.boot !== s.hello.boot_id) s.telemetry.stats.unknown_metric++;
        else if (s.schema) s.telemetry.ingest(msg, now);
        else s.telemetry.stats.unknown_metric++;
        return;
      case "log":
        s.logs.push({ ...msg, hub_ms: now });
        return;
      case "event":
        s.events.push({ ...msg, hub_ms: now });
        return;
      case "res":
        s.resolveResponse(msg.id, msg.ok, msg.r, msg.e);
        return;
      case "hello":
      case "auth":
        s.ws.close(CloseCode.protocolError, "unexpected handshake message");
        return;
    }
  }
}
