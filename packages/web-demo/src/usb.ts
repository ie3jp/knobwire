/**
 * A device on the USB cable, connected to the Hub in this page: Web Serial port <-> one
 * WebSocket-like connection per `hello`. Framing: packages/protocol/src/serial.ts.
 */
import type { UsbHost, UsbStatus } from "../../dashboard/src/lib/usb.js";
import { CloseCode } from "@knobwire/protocol";
import { FrameDecoder, encodeControl, encodeFrame, parseControl } from "@knobwire/protocol/serial";

/** The parts of a Web Serial port used here. */
export interface PortLike {
  open(o: { baudRate: number; bufferSize?: number }): Promise<void>;
  close(): Promise<void>;
  readonly readable: ReadableStream<Uint8Array> | null;
  readonly writable: WritableStream<Uint8Array> | null;
}

/** The parts of the `ws` client API used here (the in-page FakeSocket, or a real `ws` in tests). */
export interface SocketLike {
  on(ev: "open", fn: () => void): unknown;
  on(ev: "message", fn: (d: Uint8Array) => void): unknown;
  on(ev: "close", fn: (code: number, reason: Uint8Array) => void): unknown;
  on(ev: "error", fn: (e: Error) => void): unknown;
  send(s: string): void;
  close(code?: number): void;
}

export interface UsbOptions {
  /** undefined when the browser has no Web Serial */
  requestPort?: () => Promise<PortLike>;
  /** Opens a connection to the Hub for the device that said hello, registering it if needed. */
  dial: (deviceId: string) => SocketLike;
  baudRate?: number;
  /** Say that nothing answered after this long (the port stays open and keeps listening). */
  silentMs?: number;
  /** How often to ping the device. It restarts its handshake after 45 s without traffic. */
  pingMs?: number;
}

export class UsbLink implements UsbHost {
  readonly supported: boolean;
  private status: UsbStatus = { state: "idle" };
  private readonly subs = new Set<(s: UsbStatus) => void>();
  /** ends the current session; null when no port is open */
  private stop: (() => Promise<void>) | null = null;
  private busy = false;

  constructor(private readonly o: UsbOptions) {
    this.supported = !!o.requestPort;
  }

  subscribe(fn: (s: UsbStatus) => void): () => void {
    this.subs.add(fn);
    fn(this.status);
    return () => this.subs.delete(fn);
  }

  private set(s: UsbStatus): void {
    this.status = s;
    for (const f of this.subs) f(s);
  }

  async connect(): Promise<void> {
    if (this.busy || this.stop || !this.o.requestPort) return;
    this.busy = true;
    try {
      let port: PortLike;
      try {
        port = await this.o.requestPort();
      } catch (e) {
        // closing the browser's port list is not a failure
        if ((e as Error).name === "NotFoundError") this.set({ state: "idle" });
        else this.set({ state: "failed", why: "other", detail: String(e) });
        return;
      }
      this.set({ state: "opening" });
      try {
        await port.open({ baudRate: this.o.baudRate ?? 115200, bufferSize: 16 * 1024 });
      } catch (e) {
        const why = ["NetworkError", "InvalidStateError"].includes((e as Error).name) ? "busy" : "other";
        this.set({ state: "failed", why, detail: String(e) });
        return;
      }
      this.run(port);
    } finally {
      this.busy = false;
    }
  }

  async disconnect(): Promise<void> {
    await this.stop?.();
  }

  private run(port: PortLike): void {
    const reader = port.readable!.getReader();
    const writer = port.writable!.getWriter();
    const dec = new FrameDecoder();
    let sock: SocketLike | null = null;
    let end: UsbStatus | null = null; // set once the session is ending
    const write = (b: Uint8Array) => void writer.write(b).catch(() => finish({ state: "failed", why: "lost" }));
    // The in-page connection can't notice a device that stopped answering, so watch it here.
    const pingMs = this.o.pingMs ?? 10_000;
    let lastFrame = Date.now();
    const ping = setInterval(() => {
      if (sock && Date.now() - lastFrame > 2.5 * pingMs) sock.close();
      write(encodeControl({ c: "ping" }));
    }, pingMs);
    const silent = setTimeout(() => {
      if (this.status.state === "waiting") this.set({ state: "waiting", silent: true });
    }, this.o.silentMs ?? 6000);

    /** Stops reading; `pump` then releases the port. */
    const finish = (s: UsbStatus) => {
      if (end) return;
      end = s;
      void reader.cancel().catch(() => {});
    };

    const hello = (text: string) => {
      const id = helloId(text);
      if (!id) return;
      const old = sock;
      const s = this.o.dial(id);
      sock = s;
      old?.close();
      s.on("open", () => s.send(text));
      s.on("message", (d) => {
        if (sock !== s) return;
        const msg = new TextDecoder().decode(d);
        write(encodeFrame(msg));
        if (/^\{"t":"welcome"/.test(msg)) this.set({ state: "connected", deviceId: id });
      });
      s.on("error", () => {});
      s.on("close", (code) => {
        if (sock !== s) return; // replaced by a newer hello
        sock = null;
        if (code === CloseCode.authFailed) return finish({ state: "failed", why: "wrong_secret" });
        if (end) return;
        write(encodeControl({ c: "close", code, reason: "" })); // the device says hello again
        this.set({ state: "waiting", silent: false });
      });
    };

    const pump = async () => {
      try {
        while (!end) {
          const { value, done } = await reader.read();
          if (done) break;
          for (const it of dec.push(value)) {
            if (it.kind !== "frame") continue; // text the sketch prints, or a damaged frame
            lastFrame = Date.now();
            const c = parseControl(it.payload);
            if (c?.c === "ping") write(encodeControl({ c: "pong" }));
            else if (c?.c === "close") sock?.close();
            else if (helloId(it.payload)) hello(it.payload);
            else if (!c) sock?.send(it.payload);
          }
        }
      } catch {
        /* unplugged: reported as "lost" below */
      }
      end ??= { state: "failed", why: "lost" };
      clearInterval(ping);
      clearTimeout(silent);
      const s = sock;
      sock = null;
      s?.close();
      reader.releaseLock();
      // let the last frame leave, but don't wait for a port that is gone
      await Promise.race([writer.close().catch(() => {}), new Promise((r) => setTimeout(r, 500))]);
      await port.close().catch(() => {});
      this.stop = null;
      this.set(end);
    };

    this.set({ state: "waiting", silent: false });
    const running = pump();
    this.stop = async () => {
      if (this.status.state === "connected") write(encodeControl({ c: "close", code: 1000, reason: "disconnected" }));
      finish({ state: "idle" });
      await running;
    };
  }
}

function helloId(text: string): string | null {
  if (!/"t"\s*:\s*"hello"/.test(text)) return null;
  try {
    const m = JSON.parse(text) as { t?: unknown; device_id?: unknown };
    return m.t === "hello" && typeof m.device_id === "string" ? m.device_id : null;
  } catch {
    return null;
  }
}
