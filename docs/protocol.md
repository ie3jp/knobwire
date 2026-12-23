# Device protocol v1

Transport: WebSocket, `ws://<hub>:7300/device/v1`. One JSON object per text frame, each with a
`t` field. Binary frames are rejected in v1. Unknown fields are ignored; unknown `t` values are
dropped (and logged by the Hub). Definitions: `packages/protocol/src/index.ts`.

## Handshake
| # | Direction | Message |
|---|---|---|
| 1 | D→H | `hello {proto:[1], device_id, boot_id, fw, sdk, board?, caps?{persist, reboot}}` |
| 2 | H→D | `challenge {proto, nonce}` (16 random bytes, hex) |
| 3 | D→H | `auth {mac}`, `mac = hex(HMAC-SHA256(secret, nonce + "|" + device_id + "|" + boot_id))` |
| 4 | H→D | `welcome {session_id, hub_time_ms, known_schema_hash, limits{max_msg_bytes, heartbeat_ms}}` |
| 5 | D→H | `schema {hash, schema}` only if the device's hash ≠ `known_schema_hash`. The hash is opaque and computed by the device; the Hub only compares it for equality |
| 6 | D→H | `pv {v:{param: value}}` current param values (also sent on local changes) |

The handshake must complete within 5 s. Close codes: 4000 protocol error, 4001 unsupported
version, 4003 auth failed, 4008 handshake timeout, 4009 replaced by newer connection,
4099 Hub shutdown.

`boot_id` is random per boot. It separates restarts: the sequence number and device clock restart with it.

## Telemetry
```json
{"t":"tm","seq":12,"boot":"a1b2c3d4","t0":81234567,"s":[[0,[0,10000],[0.1,0.2]]],"drop":0}
```
- `t0`: device monotonic time in µs since boot. Each series is `[metric index, Δt µs from t0, values]`. The metric index is the position in `schema.metrics`.
- `seq`: per boot, +1 per batch. The Hub counts gaps as `missing_batches` and ignores batches with `seq` ≤ the last one (`out_of_order`).
- `drop`: samples the device discarded locally since the previous batch (bounded buffer overflow).
- The Hub stores `t_dev_us`, `boot` and `t_hub_ms` for every sample and keeps a lower-bound clock offset per boot.

## RPC
`req {id, m, a, to}` → `res {id, ok, r?, e?{code, msg}}`

Methods: `param.get`, `param.set {id, v}`, `param.persist {id}`, `param.revert {id}`,
`action.invoke {id, args}`, `device.reboot`, `telemetry.config`.

Error codes: `unknown_method unknown_id invalid_type invalid_args out_of_range read_only precondition_failed busy timeout unsupported internal`.

The Hub validates against the schema first, but **the device is authoritative**: it must validate again and enforce its own safety limits.

## Other device messages
`log {seq, ts, level, msg}`, `event {seq, ts, name, data?}`, `state {ts, v}`.

## Liveness
The Hub sends a WS ping every `heartbeat_ms` (default 15 s). After two unanswered pings, the
device is disconnected and marked offline. Devices reconnect with exponential backoff plus
jitter (the reference uses 1 s → 30 s) and redo the whole handshake.

## Serial link (USB or UART)
The same messages, without a network. Shared code: `packages/protocol/src/serial.ts` and
`packages/sdk-arduino/src/knobwire/serial_link.*`. The browser version of the Hub uses it
(`packages/web-demo/src/usb.ts`); the installed Hub does not support serial ports yet.

```
frame   = RS payload US crc LF        RS = 0x1E, US = 0x1F, LF = 0x0A
payload = a protocol v1 message       starts with "{"
        | a link control word         starts with "!"
crc     = CRC-16/CCITT-FALSE of the payload bytes, 4 lowercase hex digits
```
- Bytes outside frames are text the sketch or the boot ROM prints. They are ignored, never parsed.
- A new RS always starts a new frame. Frames that are damaged or too large are dropped.
- Control words: `!ping`, `!pong`, `!close <code> [reason]` (the close codes above).
- A serial port has no connect or disconnect, so a `hello` always starts a new connection. The
  device repeats it every 2 s until it gets a `welcome`, and starts over after 45 s without traffic.
- A device that sets no secret uses a fixed, public one (`USB_SECRET`), because holding the cable is
  the permission. Never accept that secret over the network.
- At 115200 baud the link carries about 11.5 kB/s.

## Backpressure
- Device: bounded per-metric buffers. On overflow it drops samples and reports them in `drop` (the Arduino SDK drops the newest sample, which keeps its ring lock-free; the Mock Device drops the oldest). Samples whose send failed are reported in `drop` too.
- Hub: refuses new RPCs with `device_busy` when the socket's send buffer exceeds 1 MiB.
