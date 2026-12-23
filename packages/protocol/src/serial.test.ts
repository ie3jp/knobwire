import { describe, expect, it } from "vitest";
import { FrameDecoder, crc16, encodeControl, encodeFrame, parseControl, type DecodedItem } from "./serial.js";

const bytes = (s: string) => Buffer.from(s, "utf8");
const frames = (items: DecodedItem[]) => items.filter((i) => i.kind === "frame").map((i) => (i as { payload: string }).payload);

describe("serial framing", () => {
  it("CRC-16/CCITT-FALSE matches the catalogue check value", () => {
    expect(crc16(bytes("123456789"))).toBe(0x29b1);
    expect(crc16(new Uint8Array())).toBe(0xffff);
  });

  it("round-trips JSON, including non-ASCII and escaped control characters", () => {
    const msgs = [JSON.stringify({ t: "log", msg: "温度 ok\n\u001e\u001f" }), JSON.stringify({ t: "hello", proto: [1] })];
    const d = new FrameDecoder();
    const out = d.push(Buffer.concat(msgs.map(encodeFrame)));
    expect(frames(out)).toEqual(msgs);
  });

  it("reassembles frames split at every byte boundary", () => {
    const f = encodeFrame('{"t":"pv","v":{"gain":1.5}}');
    for (let cut = 1; cut < f.length; cut++) {
      const d = new FrameDecoder();
      const out = [...d.push(f.subarray(0, cut)), ...d.push(f.subarray(cut))];
      expect(frames(out)).toEqual(['{"t":"pv","v":{"gain":1.5}}']);
    }
  });

  it("separates console text from frames and strips CR", () => {
    const d = new FrameDecoder();
    const out = d.push(Buffer.concat([bytes("ets Jun  8 2016 boot\r\n"), encodeFrame("{}"), bytes("debug: x=1\n")]));
    expect(out).toEqual([
      { kind: "console", line: "ets Jun  8 2016 boot" },
      { kind: "frame", payload: "{}" },
      { kind: "console", line: "debug: x=1" },
    ]);
  });

  it("rejects a corrupted byte with a CRC error and recovers on the next frame", () => {
    const f = encodeFrame('{"t":"pv","v":{"gain":1}}');
    f[f.indexOf(":1}") + 1] = "2".charCodeAt(0); // 1 -> 2: still valid JSON, only the CRC catches it
    const d = new FrameDecoder();
    const out = d.push(Buffer.concat([f, encodeFrame('{"ok":1}')]));
    expect(out).toEqual([{ kind: "error", error: "crc" }, { kind: "frame", payload: '{"ok":1}' }]);
  });

  it("treats a truncated frame followed by a new frame as malformed, then resyncs", () => {
    const f = encodeFrame('{"a":1}');
    const d = new FrameDecoder();
    const out = d.push(Buffer.concat([f.subarray(0, 4), encodeFrame('{"b":2}')]));
    expect(out).toEqual([{ kind: "error", error: "malformed" }, { kind: "frame", payload: '{"b":2}' }]);
  });

  it("drops frames over the size limit without buffering them", () => {
    const d = new FrameDecoder(64);
    const out = d.push(Buffer.concat([encodeFrame(JSON.stringify({ x: "y".repeat(500) })), encodeFrame('{"small":1}')]));
    expect(out).toEqual([{ kind: "error", error: "too_large" }, { kind: "frame", payload: '{"small":1}' }]);
  });

  it("counts an oversize frame cut short by the next RS as too_large", () => {
    const d = new FrameDecoder(16);
    const out = d.push(Buffer.concat([Buffer.from([0x1e]), Buffer.from("x".repeat(100)), encodeFrame('{"a":1}')]));
    expect(out).toEqual([{ kind: "error", error: "too_large" }, { kind: "frame", payload: '{"a":1}' }]);
  });

  it("encodes and parses link control words", () => {
    const d = new FrameDecoder();
    const out = frames(d.push(Buffer.concat([
      encodeControl({ c: "ping" }),
      encodeControl({ c: "pong" }),
      encodeControl({ c: "close", code: 4003, reason: "authentication\nfailed" }),
    ])));
    expect(out.map(parseControl)).toEqual([
      { c: "ping" },
      { c: "pong" },
      { c: "close", code: 4003, reason: "authentication failed" },
    ]);
    expect(parseControl("!bogus")).toBeNull();
  });
});
