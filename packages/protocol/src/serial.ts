/**
 * Serial link framing for protocol v1 (USB CDC / UART). See docs/protocol.md.
 *
 *   frame   = RS payload US crc LF
 *   RS      = 0x1E, US = 0x1F, LF = 0x0A
 *   payload = a protocol v1 JSON object (starts with "{")
 *           | a link control word (starts with "!"): "!ping", "!pong", "!close <code> <reason>"
 *   crc     = CRC-16/CCITT-FALSE of the payload bytes, 4 lowercase hex digits
 *
 * Bytes outside frames are console text (e.g. Serial.println from the sketch, boot ROM output).
 * They are split at LF and reported separately, never parsed as protocol messages.
 * JSON escapes every control character inside strings, so RS/US/LF never occur in a payload.
 */

/**
 * Secret of a device that is connected by USB and sets none of its own (Knobwire.start(Serial)).
 * It is public: holding the cable is the permission. A Hub must accept it only on a link the
 * person opened by hand, never over the network. Same value as USB_SECRET in the Arduino SDK.
 */
export const USB_SECRET = "00".repeat(32);

export const RS = 0x1e;
export const US = 0x1f;
export const LF = 0x0a;

/** CRC-16/CCITT-FALSE: poly 0x1021, init 0xFFFF, no reflection, no final xor. check("123456789") = 0x29B1. */
export function crc16(data: Uint8Array): number {
  let crc = 0xffff;
  for (const b of data) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

/** Encode one payload (JSON text or control word) as a frame. */
export function encodeFrame(payload: string): Buffer {
  const body = Buffer.from(payload, "utf8");
  const crc = crc16(body).toString(16).padStart(4, "0");
  const out = Buffer.allocUnsafe(body.length + 7);
  out[0] = RS;
  body.copy(out, 1);
  out[body.length + 1] = US;
  out.write(crc, body.length + 2, "ascii");
  out[body.length + 6] = LF;
  return out;
}

export type LinkControl =
  | { c: "ping" }
  | { c: "pong" }
  | { c: "close"; code: number; reason: string };

export function encodeControl(ctl: LinkControl): Buffer {
  if (ctl.c === "close") {
    const reason = ctl.reason.replace(/[\x00-\x1f]/g, " ").slice(0, 120);
    return encodeFrame(`!close ${ctl.code} ${reason}`.trimEnd());
  }
  return encodeFrame(`!${ctl.c}`);
}

export function parseControl(payload: string): LinkControl | null {
  if (payload === "!ping") return { c: "ping" };
  if (payload === "!pong") return { c: "pong" };
  const m = /^!close (\d{1,5})(?: (.*))?$/s.exec(payload);
  if (m) return { c: "close", code: Number(m[1]), reason: m[2] ?? "" };
  return null;
}

export type DecodedItem =
  | { kind: "frame"; payload: string }
  | { kind: "console"; line: string }
  | { kind: "error"; error: "crc" | "too_large" | "malformed" };

/**
 * Incremental decoder. Feed it whatever the port delivers; it returns complete items.
 * Recovers from garbage and truncated frames: a new RS always starts a new frame.
 */
export class FrameDecoder {
  private inFrame = false;
  private buf: number[] = [];
  private overflow = false;

  constructor(
    private readonly maxFrameBytes: number = 256 * 1024,
    private readonly maxConsoleLine: number = 1024,
  ) {}

  push(chunk: Uint8Array): DecodedItem[] {
    const out: DecodedItem[] = [];
    for (const b of chunk) {
      if (b === RS) {
        if (this.inFrame) out.push({ kind: "error", error: this.overflow ? "too_large" : "malformed" });
        else if (!this.inFrame) this.flushConsole(out);
        this.inFrame = true;
        this.overflow = false;
        this.buf.length = 0;
        continue;
      }
      if (this.inFrame) {
        if (b === LF) {
          if (this.overflow) out.push({ kind: "error", error: "too_large" });
          else out.push(this.finishFrame());
          this.inFrame = false;
          this.overflow = false;
          this.buf.length = 0;
          continue;
        }
        if (this.overflow) continue;
        if (this.buf.length >= this.maxFrameBytes + 5) {
          this.overflow = true;
          this.buf.length = 0;
          continue;
        }
        this.buf.push(b);
        continue;
      }
      // console text
      if (b === LF) {
        this.flushConsole(out);
        continue;
      }
      if (b === 0x0d) continue;
      if (this.buf.length < this.maxConsoleLine) this.buf.push(b);
    }
    return out;
  }

  private flushConsole(out: DecodedItem[]): void {
    if (this.buf.length) out.push({ kind: "console", line: Buffer.from(this.buf).toString("utf8") });
    this.buf.length = 0;
  }

  private finishFrame(): DecodedItem {
    const b = this.buf;
    // ... US h h h h
    if (b.length < 5 || b[b.length - 5] !== US) return { kind: "error", error: "malformed" };
    const body = Uint8Array.from(b.slice(0, b.length - 5));
    const crcText = String.fromCharCode(...b.slice(b.length - 4));
    if (!/^[0-9a-fA-F]{4}$/.test(crcText)) return { kind: "error", error: "malformed" };
    if (parseInt(crcText, 16) !== crc16(body)) return { kind: "error", error: "crc" };
    return { kind: "frame", payload: Buffer.from(body).toString("utf8") };
  }
}
