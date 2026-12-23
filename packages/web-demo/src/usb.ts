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
  getInfo?(): { usbVendorId?: number; usbProductId?: number };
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
  /** Ports the person allowed earlier and that are plugged in now. */
  getPorts?: () => Promise<PortLike[]>;
  /** Opens a connection to the Hub for the device that said hello, registering it if needed. */
  dial: (deviceId: string) => SocketLike;
  baudRate?: number;
  /** Say that nothing answered after this long (the port stays open and keeps listening). */
  silentMs?: number;
  /**
   * After a connected device disappears, look for its port for this long: a board with native USB
   * leaves the bus while it restarts. The port is not opened again later than this, so that it
   * stays free for flashing.
   */
  returnMs?: number;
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
  /** the port of the last session */
  private last: PortLike | null = null;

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

  async canReconnect(): Promise<boolean> {
    return !!(await this.known());
  }

  /** The port to open without asking: the last one, or the only one allowed. */
  private async known(): Promise<PortLike | null> {
    const ports = (await this.o.getPorts?.().catch(() => [])) ?? [];
    if (this.last) {
      const same = ports.find((p) => p === this.last);
      if (same) return same;
      // after a restart the browser may give the same board a new port object
      const a = this.last.getInfo?.();
      if (a?.usbVendorId !== undefined) {
        const alike = ports.filter((p) => p.getInfo?.().usbVendorId === a.usbVendorId && p.getInfo?.().usbProductId === a.usbProductId);
        if (alike.length === 1) return alike[0]!;
      }
      return null;
    }
    return ports.length === 1 ? ports[0]! : null;
  }

  async connect({ again = false }: { again?: boolean } = {}): Promise<void> {
    if (this.busy || this.stop || !this.o.requestPort) return;
    this.busy = true;
    try {
      let port: PortLike;
      try {
        port = (again && (await this.known())) || (await this.o.requestPort());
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

  /** Waits for the port of a device that disappeared, and opens it when it is back. */
  private async waitForReturn(): Promise<void> {
    const until = Date.now() + (this.o.returnMs ?? 15_000);
    let cancelled = false;
    this.stop = async () => {
      cancelled = true;
      this.stop = null;
      this.set({ state: "idle" });
    };
    this.set({ state: "waiting", silent: false });
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, Math.min(500, (this.o.returnMs ?? 15_000) / 5)));
      if (cancelled) return;
      const port = await this.known();
      if (cancelled) return;
      if (!port) continue;
      try {
        await port.open({ baudRate: this.o.baudRate ?? 115200, bufferSize: 16 * 1024 });
      } catch {
        continue; // not ready yet
      }
      if (cancelled) return void port.close().catch(() => {});
      return this.run(port);
    }
    this.stop = null;
    this.set({ state: "failed", why: "lost" });
  }

  private run(port: PortLike): void {
    this.last = port;
    let wasConnected = false;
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
    let silent: ReturnType<typeof setTimeout>;
    const wait = () => {
      clearTimeout(silent);
      this.set({ state: "waiting", silent: false });
      silent = setTimeout(() => {
        if (!end && this.status.state === "waiting") this.set({ state: "waiting", silent: true });
      }, this.o.silentMs ?? 6000);
    };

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
        if (/^\{"t":"welcome"/.test(msg)) {
          wasConnected = true;
          this.set({ state: "connected", deviceId: id });
        }
      });
      s.on("error", () => {});
      s.on("close", (code) => {
        if (sock !== s) return; // replaced by a newer hello
        sock = null;
        if (code === CloseCode.authFailed) return finish({ state: "failed", why: "wrong_secret" });
        if (end) return;
        write(encodeControl({ c: "close", code, reason: "" })); // the device says hello again
        wait();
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
      if (wasConnected && this.o.getPorts && end.state === "failed" && end.why === "lost") void this.waitForReturn();
      else this.set(end);
    };

    wait();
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
