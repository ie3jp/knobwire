/**
 * An in-memory network for the in-browser Hub: fake HTTP servers (only used for WebSocket
 * upgrades) and WebSocket pairs that pass messages through microtasks. Replaces `node:http`
 * and `ws` in the demo build, so the Hub, the live endpoint and the Mock Device run unchanged.
 */
import { EventEmitter } from "events";
import { Buffer } from "buffer";

const servers = new Map<number, FakeHttpServer>();
let nextPort = 40000;

export class FakeHttpServer extends EventEmitter {
  port = 0;
  host = "127.0.0.1";
  listen(port: number, host?: string | (() => void), cb?: () => void): this {
    if (typeof host === "function") [cb, host] = [host, undefined];
    this.port = port || nextPort++;
    if (typeof host === "string") this.host = host;
    servers.set(this.port, this);
    queueMicrotask(() => {
      this.emit("listening");
      cb?.();
    });
    return this;
  }
  address() {
    return { port: this.port, address: this.host, family: "IPv4" };
  }
  close(cb?: (e?: Error) => void): this {
    servers.delete(this.port);
    queueMicrotask(() => cb?.());
    return this;
  }
  closeAllConnections(): void {}
}

export function createServer(_handler?: unknown): FakeHttpServer {
  return new FakeHttpServer();
}

const enum S {
  CONNECTING = 0,
  OPEN = 1,
  CLOSING = 2,
  CLOSED = 3,
}

/** One end of a connection, with the `ws` package's event API. */
export class FakeSocket extends EventEmitter {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readyState: number = S.CONNECTING;
  bufferedAmount = 0;
  peer: FakeSocket | null = null;

  send(data: string | Uint8Array, cb?: (e?: Error) => void): void {
    const p = this.peer;
    if (this.readyState !== S.OPEN || !p) return cb?.(new Error("not open"));
    const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    queueMicrotask(() => {
      if (p.readyState === S.OPEN) p.emit("message", buf, false);
      cb?.();
    });
  }
  ping(): void {
    if (this.readyState === S.OPEN) queueMicrotask(() => this.readyState === S.OPEN && this.emit("pong"));
  }
  close(code = 1000, reason = ""): void {
    if (this.readyState >= S.CLOSING) return;
    const ends = [this, this.peer].filter((s): s is FakeSocket => !!s && s.readyState < S.CLOSING);
    for (const s of ends) s.readyState = S.CLOSING;
    queueMicrotask(() => {
      for (const s of ends) {
        s.readyState = S.CLOSED;
        s.emit("close", code, Buffer.from(reason));
      }
    });
  }
  terminate(): void {
    this.close(1006, "");
  }
}

/** `new WebSocket(url)` from the `ws` package, as the Mock Device uses it. */
export class WebSocket extends FakeSocket {
  constructor(url: string) {
    super();
    queueMicrotask(() => dial(url, this));
  }
}

function dial(url: string, client: FakeSocket): void {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    u = new URL("ws://invalid/");
  }
  const srv = servers.get(Number(u.port || 80));
  if (!srv) {
    client.readyState = S.CLOSED;
    client.emit("error", new Error(`connect ECONNREFUSED ${u.host}`));
    client.emit("close", 1006, Buffer.from(""));
    return;
  }
  const req = { url: u.pathname + u.search, headers: { host: u.host } };
  const socket = { client, destroy: () => client.terminate(), write: () => true };
  srv.emit("upgrade", req, socket, Buffer.alloc(0));
  if (client.readyState === S.CONNECTING && !client.peer) {
    // nobody took the upgrade (wrong path)
    client.readyState = S.CLOSED;
    client.emit("error", new Error("unexpected server response: 404"));
    client.emit("close", 1006, Buffer.from(""));
  }
}

/** Connect to a fake server by port and path (used by the browser WebSocket below). */
export function connect(port: number, path: string): FakeSocket {
  const s = new FakeSocket();
  queueMicrotask(() => dial(`ws://127.0.0.1:${port}${path}`, s));
  return s;
}

export class WebSocketServer extends EventEmitter {
  readonly clients = new Set<FakeSocket>();
  private server: FakeHttpServer | null;
  private onUpgrade: ((req: { url: string }, socket: { client: FakeSocket }, head: Buffer) => void) | null = null;
  constructor(opts: { server?: FakeHttpServer; path?: string; noServer?: boolean; maxPayload?: number }) {
    super();
    this.server = opts.server ?? null;
    if (this.server) {
      this.onUpgrade = (req, socket, head) => {
        if (opts.path && new URL(req.url, "http://x").pathname !== opts.path) return;
        this.handleUpgrade(req, socket, head, (ws) => this.emit("connection", ws, req));
      };
      this.server.on("upgrade", this.onUpgrade);
    }
  }
  handleUpgrade(_req: unknown, socket: { client: FakeSocket }, _head: unknown, cb: (ws: FakeSocket) => void): void {
    const client = socket.client;
    const server = new FakeSocket();
    server.peer = client;
    client.peer = server;
    server.readyState = S.OPEN;
    client.readyState = S.OPEN;
    this.clients.add(server);
    server.on("close", () => this.clients.delete(server));
    cb(server);
    queueMicrotask(() => client.emit("open"));
  }
  close(cb?: () => void): void {
    if (this.server && this.onUpgrade) this.server.off("upgrade", this.onUpgrade);
    queueMicrotask(() => cb?.());
  }
}

export default WebSocket;
