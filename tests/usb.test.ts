/**
 * USB from the browser (packages/web-demo/src/usb.ts): the C++ SDK on this PC <-> a pseudo-terminal
 * <-> UsbLink <-> a real Hub. The browser's Web Serial port is replaced by the pseudo-terminal, so
 * this says nothing about real USB hardware or the browser's port list.
 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, mkdtempSync, openSync, constants, readFileSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { USB_SECRET, encodeControl, encodeFrame, FrameDecoder } from "@knobwire/protocol/serial";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { UsbStatus } from "../packages/dashboard/src/lib/usb.js";
import { UsbLink, type PortLike, type SocketLike } from "../packages/web-demo/src/usb.js";
import { setup, waitFor, type Ctx } from "./helpers.js";

const SDK = join(import.meta.dirname, "../packages/sdk-arduino");
const hasCxx = spawnSync(process.env.CXX ?? "g++", ["--version"]).status === 0;

/** A Web Serial port whose other end is driven by the test. */
class FakePort implements PortLike {
  readable: ReadableStream<Uint8Array> | null = null;
  writable: WritableStream<Uint8Array> | null = null;
  closed = 0;
  received: Uint8Array[] = [];
  onData: (b: Uint8Array) => void = (b) => void this.received.push(b);
  private c!: ReadableStreamDefaultController<Uint8Array>;
  constructor(
    private readonly openError?: Error,
    private readonly usb?: { usbVendorId: number; usbProductId: number },
  ) {}
  getInfo() {
    return this.usb ?? {};
  }
  async open() {
    if (this.openError) throw this.openError;
    this.readable = new ReadableStream({ start: (c) => void (this.c = c) });
    this.writable = new WritableStream({ write: (b) => this.onData(b) });
  }
  async close() {
    this.closed++;
  }
  feed(b: Uint8Array) {
    this.c.enqueue(new Uint8Array(b));
  }
  unplug() {
    this.c.error(new DOMException("The device has been lost.", "NetworkError"));
  }
  frames(): string[] {
    const d = new FrameDecoder();
    return this.received.flatMap((b) => d.push(b)).flatMap((i) => (i.kind === "frame" ? [i.payload] : []));
  }
}

const named = (name: string) => Object.assign(new Error(name), { name });
const track = (l: UsbLink) => {
  const seen: UsbStatus[] = [];
  l.subscribe((s) => seen.push(s));
  return { seen, last: () => seen.at(-1)! };
};
const noDial = (): SocketLike => {
  throw new Error("must not dial");
};

describe("UsbLink", () => {
  it("is unsupported without Web Serial and connect() does nothing", async () => {
    const l = new UsbLink({ dial: noDial });
    expect(l.supported).toBe(false);
    await l.connect();
    expect(track(l).last()).toEqual({ state: "idle" });
  });

  it("closing the port list is not an error; a port in use is", async () => {
    const cancelled = new UsbLink({ requestPort: async () => Promise.reject(named("NotFoundError")), dial: noDial });
    await cancelled.connect();
    expect(track(cancelled).last()).toEqual({ state: "idle" });
    const used = new UsbLink({ requestPort: async () => new FakePort(named("NetworkError")), dial: noDial });
    await used.connect();
    expect(track(used).last()).toMatchObject({ state: "failed", why: "busy" });
  });

  it("says when nothing answers, answers pings, and releases the port on disconnect", async () => {
    const port = new FakePort();
    const l = new UsbLink({ requestPort: async () => port, dial: noDial, silentMs: 30 });
    const t = track(l);
    await l.connect();
    port.feed(Buffer.from("some other sketch\r\n"));
    await waitFor(() => (t.last() as { silent?: boolean }).silent === true);
    port.feed(encodeControl({ c: "ping" }));
    await waitFor(() => port.frames().includes("!pong"));
    await l.disconnect();
    expect(t.last()).toEqual({ state: "idle" });
    expect(port.closed).toBe(1);
  });

  it("reports an unplugged cable and can connect again", async () => {
    const ports = [new FakePort(), new FakePort()];
    let n = 0;
    const l = new UsbLink({ requestPort: async () => ports[n++]!, dial: noDial });
    const t = track(l);
    await l.connect();
    ports[0]!.unplug();
    await waitFor(() => t.last().state === "failed");
    expect(t.last()).toMatchObject({ why: "lost" });
    expect(ports[0]!.closed).toBe(1);
    await l.connect();
    expect(t.last().state).toBe("waiting");
    await l.disconnect();
  });

  it("opens the only allowed port again without asking, and asks when there are several", async () => {
    const a = new FakePort();
    const b = new FakePort();
    let allowed: FakePort[] = [];
    let asked = 0;
    const l = new UsbLink({ requestPort: async () => (asked++, b), getPorts: async () => allowed, dial: noDial });
    expect(await l.canReconnect()).toBe(false);
    allowed = [a, b];
    expect(await l.canReconnect()).toBe(false); // which one?
    await l.connect({ again: true });
    expect(asked).toBe(1);
    await l.disconnect();
    expect(await l.canReconnect()).toBe(true); // the one used last
    await l.connect({ again: true });
    expect(asked).toBe(1);
    expect(track(l).last().state).toBe("waiting");
    await l.disconnect();
    allowed = [a];
    expect(await l.canReconnect()).toBe(false); // the last one is unplugged; a is another device
  });

  describe("after a connected device disappears", () => {
    const board = { usbVendorId: 0x303a, usbProductId: 0x1001 };
    /** connected through `first`; the test then decides which ports are plugged in */
    async function connected(returnMs: number) {
      const first = new FakePort(undefined, board);
      const ports = { now: [first] };
      const dial = () => {
        const on: Record<string, (x?: unknown) => void> = {};
        setTimeout(() => (on.open?.(), on.message?.(Buffer.from('{"t":"welcome"}'))));
        return { on: (e: string, f: (x?: unknown) => void) => (on[e] = f), send() {}, close() {} } as unknown as SocketLike;
      };
      const l = new UsbLink({ requestPort: async () => first, getPorts: async () => ports.now, dial, returnMs });
      const t = track(l);
      await l.connect();
      first.feed(encodeFrame(JSON.stringify({ t: "hello", device_id: "d" })));
      await waitFor(() => t.last().state === "connected");
      ports.now = [];
      first.unplug();
      await waitFor(() => t.last().state === "waiting");
      return { l, t, ports };
    }

    it("connects again when the board is back, as a new port object", async () => {
      const { l, t, ports } = await connected(2000);
      const back = new FakePort(undefined, board);
      ports.now = [new FakePort(undefined, { usbVendorId: 1, usbProductId: 1 }), back];
      await waitFor(() => back.readable !== null);
      back.feed(encodeFrame(JSON.stringify({ t: "hello", device_id: "d" })));
      await waitFor(() => t.last().state === "connected");
      await l.disconnect();
      expect(t.last()).toEqual({ state: "idle" });
    });

    it("gives up after a while and leaves the port alone", async () => {
      const { t, ports } = await connected(50);
      await waitFor(() => t.last().state === "failed");
      expect(t.last()).toMatchObject({ why: "lost" });
      const late = new FakePort(undefined, board);
      ports.now = [late];
      await new Promise((r) => setTimeout(r, 60));
      expect(late.readable).toBeNull();
    });

    it("stops looking when cancelled", async () => {
      const { l, t, ports } = await connected(200);
      await l.disconnect();
      const late = new FakePort(undefined, board);
      ports.now = [late];
      await new Promise((r) => setTimeout(r, 100));
      expect(t.last()).toEqual({ state: "idle" });
      expect(late.readable).toBeNull();
    });
  });

  it("drops the connection of a device that stops answering", async () => {
    const port = new FakePort();
    let closed = 0;
    const ev: Record<string, (...a: never[]) => void> = {};
    const sock = { on: (e: string, f: (...a: never[]) => void) => (ev[e] = f), send() {}, close: () => void closed++ } as unknown as SocketLike;
    const l = new UsbLink({ requestPort: async () => port, dial: () => sock, pingMs: 20 });
    await l.connect();
    port.feed(encodeFrame(JSON.stringify({ t: "hello", device_id: "d" })));
    await waitFor(() => closed > 0, 1000);
    await l.disconnect();
  });
});

it("the SDK and the page use the same USB secret", () => {
  const h = readFileSync(join(SDK, "src/Knobwire.h"), "utf8");
  expect(/USB_SECRET = "([0-9a-f]+)"/.exec(h)?.[1]).toBe(USB_SECRET);
});

describe.skipIf(!hasCxx)("the C++ SDK over USB", () => {
  const dir = mkdtempSync(join(tmpdir(), "knobwire-usb-"));
  const bin = join(dir, "host_device");
  let proc: ChildProcess | null = null;
  let ctx: Ctx | null = null;
  let link: UsbLink | null = null;
  let fd = -1;
  beforeAll(() => void execFileSync(join(SDK, "host/build.sh"), [bin], { stdio: "inherit" }), 120_000);
  afterEach(async () => {
    await link?.disconnect();
    proc?.kill("SIGKILL");
    if (fd >= 0) closeSync(fd);
    fd = -1;
    await ctx?.close();
    proc = ctx = link = null;
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  async function start(secret: string) {
    ctx = await setup();
    const c = ctx;
    proc = spawn(bin, ["--serial-pty", "--id", "usb-1", "--secret", secret, "--hz", "100"], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    proc.stdout!.on("data", (d) => (out += d));
    await waitFor(() => /"path":"[^"]+"/.test(out));
    fd = openSync(/"path":"([^"]+)"/.exec(out)![1]!, constants.O_RDWR | constants.O_NOCTTY | constants.O_NONBLOCK);
    // A serial port passes bytes unchanged. On macOS the pseudo-terminal starts in line mode, which
    // echoes and turns LF into CR LF, and the device can't change that before this end is open.
    expect(spawnSync("stty", ["raw", "-echo"], { stdio: [fd, "ignore", "inherit"] }).status).toBe(0);
    const port = new FakePort();
    port.onData = (b) => void writeSync(fd, b);
    link = new UsbLink({
      requestPort: async () => port,
      dial: (id) => {
        if (!c.hub.hub.store.getDevice(id)) c.hub.hub.store.addDeviceWithSecret(id, USB_SECRET);
        return new WebSocket(`ws://127.0.0.1:${c.hub.devicePort}/device/v1`) as unknown as SocketLike;
      },
    });
    const t = track(link);
    await link.connect();
    const { ReadStream } = await import("node:tty");
    const rs = new ReadStream(fd);
    rs.on("error", () => {});
    rs.on("data", (d: Buffer) => {
      if (port.readable) port.feed(d);
    });
    return { c, t, rs };
  }

  it("connects without a secret, streams without loss, changes a value and undoes it", async () => {
    const { c, t, rs } = await start(USB_SECRET);
    await waitFor(() => t.last().state === "connected", 8000);
    expect(t.last()).toEqual({ state: "connected", deviceId: "usb-1" });
    const cap = (await c.api("/devices/usb-1/captures", { method: "POST", body: JSON.stringify({ metrics: ["sig"], duration_ms: 1000 }) })).body;
    await waitFor(async () => (await c.api(`/captures/${cap.id}`)).body.status === "done", 6000);
    const meta = (await c.api(`/captures/${cap.id}`)).body.meta;
    expect(meta.missing_batches).toBe(0);
    expect(meta.device_dropped).toBe(0);
    const set = await c.api("/devices/usb-1/params", { method: "PUT", body: JSON.stringify({ values: { gain: 3 } }) });
    expect(set.body.applied.gain).toEqual({ prev: 1, value: 3 });
    const h = (await c.api("/devices/usb-1/history")).body.history[0];
    const undo = await c.api(`/devices/usb-1/history/${h.id}/rollback`, { method: "POST", body: "{}" });
    expect(undo.body.applied.gain).toEqual({ prev: 3, value: 1 });
    await link!.disconnect();
    await waitFor(async () => (await c.api("/devices/usb-1")).body.online === false);
    rs.pause();
  });

  it("explains a device that has its own secret", async () => {
    const { t, rs } = await start("ab".repeat(32));
    await waitFor(() => t.last().state === "failed", 8000);
    expect(t.last()).toMatchObject({ why: "wrong_secret" });
    rs.pause();
  });
});
