/**
 * Knobwire device protocol, version 1.
 *
 * One JSON object per WebSocket text frame. Every message has a `t` (type) field.
 * Unknown fields are ignored (forward compatibility); unknown `t` values are rejected
 * by `parseDeviceMessage` / `parseHubMessage` and should be logged and dropped.
 *
 * See docs/protocol.md for the narrative description.
 */
import { z } from "zod";

export const PROTOCOL_VERSION = 1 as const;
export const SUPPORTED_PROTOCOLS: readonly number[] = [1];

/** Identifiers for devices, params, metrics, actions: `a-z0-9`, `.`, `_`, `-`. */
export const Id = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*$/, "id must be lowercase a-z0-9 . _ -");

export const ValueType = z.enum(["f32", "i32", "bool", "enum", "string"]);
export type ValueType = z.infer<typeof ValueType>;

export const Scalar = z.union([z.number(), z.boolean(), z.string()]);
export type Scalar = z.infer<typeof Scalar>;

export const SafetyConstraints = z.object({
  /** Changes require explicit human approval at the Hub. */
  confirm: z.boolean().optional(),
  /** Maximum allowed absolute change per single set (numeric params). */
  max_step: z.number().positive().optional(),
  /** Free-form note shown to humans and AI agents. */
  note: z.string().max(500).optional(),
});

export const ParamDef = z.object({
  id: Id,
  name: z.string().max(100).optional(),
  desc: z.string().max(500).optional(),
  type: ValueType,
  unit: z.string().max(32).optional(),
  default: Scalar,
  min: z.number().optional(),
  max: z.number().optional(),
  step: z.number().positive().optional(),
  /** Allowed values for `enum` params. */
  options: z.array(z.string().max(64)).max(64).optional(),
  readonly: z.boolean().optional(),
  persist: z.boolean().optional(),
  group: z.string().max(64).optional(),
  safety: SafetyConstraints.optional(),
});
export type ParamDef = z.infer<typeof ParamDef>;

export const MetricDef = z.object({
  id: Id,
  name: z.string().max(100).optional(),
  desc: z.string().max(500).optional(),
  type: z.enum(["f32", "i32", "bool"]),
  unit: z.string().max(32).optional(),
  /** Nominal sampling rate in Hz (informational; actual rate is measured). */
  rate_hz: z.number().positive().optional(),
  group: z.string().max(64).optional(),
});
export type MetricDef = z.infer<typeof MetricDef>;

export const ActionArgDef = ParamDef.omit({ persist: true, readonly: true, safety: true });

export const ActionDef = z.object({
  id: Id,
  name: z.string().max(100).optional(),
  desc: z.string().max(500).optional(),
  args: z.array(ActionArgDef).max(16).optional(),
  /** Requires explicit human approval at the Hub. */
  confirm: z.boolean().optional(),
  /** Expected maximum run time; the Hub uses it as the RPC timeout. */
  timeout_ms: z.number().int().positive().max(600_000).optional(),
  /** Human-readable preconditions (e.g. "device must be still"). */
  preconditions: z.string().max(500).optional(),
});
export type ActionDef = z.infer<typeof ActionDef>;

export const StateDef = z.object({
  id: Id,
  desc: z.string().max(500).optional(),
  type: ValueType,
});
export type StateDef = z.infer<typeof StateDef>;

export const DeviceSchema = z.object({
  params: z.array(ParamDef).max(256),
  metrics: z.array(MetricDef).max(256),
  actions: z.array(ActionDef).max(64),
  states: z.array(StateDef).max(64),
});
export type DeviceSchema = z.infer<typeof DeviceSchema>;

// ---------------------------------------------------------------------------
// Device -> Hub
// ---------------------------------------------------------------------------

export const HelloMsg = z.object({
  t: z.literal("hello"),
  proto: z.array(z.number().int().positive()).min(1),
  device_id: Id,
  /** Random per-boot identifier (hex). Distinguishes restarts. */
  boot_id: z.string().regex(/^[0-9a-f]{8,32}$/),
  fw: z.string().max(64),
  sdk: z.string().max(64),
  board: z.string().max(64).optional(),
  caps: z
    .object({
      persist: z.boolean().optional(),
      reboot: z.boolean().optional(),
    })
    .optional(),
});

export const AuthMsg = z.object({
  t: z.literal("auth"),
  /** hex HMAC-SHA256(secret, `${nonce}|${device_id}|${boot_id}`) */
  mac: z.string().regex(/^[0-9a-f]{64}$/),
});

export const SchemaMsg = z.object({
  t: z.literal("schema"),
  hash: z.string().regex(/^[0-9a-f]{16,64}$/),
  schema: DeviceSchema,
});

/** Snapshot (or partial update) of current param values. */
export const ParamValuesMsg = z.object({
  t: z.literal("pv"),
  v: z.record(z.string(), Scalar),
});

/** One metric's samples in a batch: [metric index, dt µs from t0, values]. */
export const MetricSeries = z.tuple([
  z.number().int().nonnegative(),
  z.array(z.number().int().nonnegative()),
  z.array(z.number()),
]);

export const TelemetryMsg = z.object({
  t: z.literal("tm"),
  /** Batch sequence number, monotonic per boot, starts at 0. */
  seq: z.number().int().nonnegative(),
  boot: z.string().regex(/^[0-9a-f]{8,32}$/), // same form as hello.boot_id (it ends up in CSV files)
  /** Device monotonic time of the batch base, µs since boot. */
  t0: z.number().int().nonnegative(),
  s: z.array(MetricSeries),
  /** Samples the device discarded since the previous batch (buffer overflow). */
  drop: z.number().int().nonnegative().default(0),
});

export const LogLevel = z.enum(["debug", "info", "warn", "error"]);

export const LogMsg = z.object({
  t: z.literal("log"),
  seq: z.number().int().nonnegative(),
  ts: z.number().int().nonnegative(),
  level: LogLevel,
  msg: z.string().max(1024),
});

export const EventMsg = z.object({
  t: z.literal("event"),
  seq: z.number().int().nonnegative(),
  ts: z.number().int().nonnegative(),
  name: Id,
  data: z.record(z.string(), z.unknown()).optional(),
});

export const StateMsg = z.object({
  t: z.literal("state"),
  ts: z.number().int().nonnegative(),
  v: z.record(z.string(), Scalar),
});

export const ErrorCode = z.enum([
  "unknown_method",
  "unknown_id",
  "invalid_type",
  "invalid_args",
  "out_of_range",
  "read_only",
  "precondition_failed",
  "busy",
  "timeout",
  "unsupported",
  "internal",
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const ResponseMsg = z.object({
  t: z.literal("res"),
  id: z.number().int().nonnegative(),
  ok: z.boolean(),
  r: z.unknown().optional(),
  e: z.object({ code: ErrorCode, msg: z.string().max(500).optional() }).optional(),
});

export const DeviceMessage = z.discriminatedUnion("t", [
  HelloMsg,
  AuthMsg,
  SchemaMsg,
  ParamValuesMsg,
  TelemetryMsg,
  LogMsg,
  EventMsg,
  StateMsg,
  ResponseMsg,
]);
export type DeviceMessage = z.infer<typeof DeviceMessage>;
export type HelloMsg = z.infer<typeof HelloMsg>;
export type TelemetryMsg = z.infer<typeof TelemetryMsg>;
export type ResponseMsg = z.infer<typeof ResponseMsg>;
export type LogMsg = z.infer<typeof LogMsg>;
export type EventMsg = z.infer<typeof EventMsg>;

// ---------------------------------------------------------------------------
// Hub -> Device
// ---------------------------------------------------------------------------

export const ChallengeMsg = z.object({
  t: z.literal("challenge"),
  proto: z.number().int().positive(),
  nonce: z.string().regex(/^[0-9a-f]{32,64}$/),
});

export const WelcomeMsg = z.object({
  t: z.literal("welcome"),
  session_id: z.string(),
  hub_time_ms: z.number(),
  /** Schema hash the Hub already has for this device; the device sends `schema` if its own differs. */
  known_schema_hash: z.string().nullable(),
  limits: z.object({
    max_msg_bytes: z.number().int().positive(),
    heartbeat_ms: z.number().int().positive(),
  }),
});

export const RpcMethod = z.enum([
  "param.get",
  "param.set",
  "param.persist",
  "param.revert",
  "action.invoke",
  "device.reboot",
  "telemetry.config",
]);
export type RpcMethod = z.infer<typeof RpcMethod>;

export const RequestMsg = z.object({
  t: z.literal("req"),
  id: z.number().int().nonnegative(),
  m: RpcMethod,
  a: z.record(z.string(), z.unknown()).default({}),
  /** Timeout the Hub applies, ms (informational for the device). */
  to: z.number().int().positive(),
});

export const HubMessage = z.discriminatedUnion("t", [ChallengeMsg, WelcomeMsg, RequestMsg]);
export type HubMessage = z.infer<typeof HubMessage>;
export type RequestMsg = z.infer<typeof RequestMsg>;
export type WelcomeMsg = z.infer<typeof WelcomeMsg>;

/** WebSocket close codes used by the Hub (4000-4999 is the application range). */
export const CloseCode = {
  protocolError: 4000,
  unsupportedVersion: 4001,
  authFailed: 4003,
  handshakeTimeout: 4008,
  replaced: 4009,
  tooLarge: 4013,
  shutdown: 4099,
} as const;

export type ParseResult<T> = { ok: true; msg: T } | { ok: false; error: string };

function parseWith<T>(schema: z.ZodType<T>, raw: unknown): ParseResult<T> {
  let data: unknown = raw;
  if (typeof raw === "string") {
    try {
      data = JSON.parse(raw);
    } catch {
      return { ok: false, error: "invalid_json" };
    }
  }
  const r = schema.safeParse(data);
  if (!r.success) return { ok: false, error: z.prettifyError(r.error) };
  return { ok: true, msg: r.data };
}

export const parseDeviceMessage = (raw: unknown) => parseWith(DeviceMessage, raw);
export const parseHubMessage = (raw: unknown) => parseWith(HubMessage, raw);

/**
 * Validate a value against a param (or action arg) definition.
 * Returns null when valid, otherwise an error code and message.
 * Both the Hub (pre-check) and devices (authoritative) apply these rules.
 */
export function validateValue(
  def: Pick<ParamDef, "type" | "min" | "max" | "options">,
  value: unknown,
): { code: ErrorCode; msg: string } | null {
  switch (def.type) {
    case "f32":
    case "i32": {
      if (typeof value !== "number" || !Number.isFinite(value))
        return { code: "invalid_type", msg: `expected number` };
      if (def.type === "i32" && !Number.isInteger(value))
        return { code: "invalid_type", msg: `expected integer` };
      // the wire value must fit the device's type, even without min/max (review 2026-11-28 #11)
      if (def.type === "i32" && (value < -2147483648 || value > 2147483647))
        return { code: "out_of_range", msg: `${value} does not fit i32` };
      if (def.type === "f32" && Math.abs(value) > 3.4028234663852886e38)
        return { code: "out_of_range", msg: `${value} does not fit f32` };
      if (def.min !== undefined && value < def.min)
        return { code: "out_of_range", msg: `${value} < min ${def.min}` };
      if (def.max !== undefined && value > def.max)
        return { code: "out_of_range", msg: `${value} > max ${def.max}` };
      return null;
    }
    case "bool":
      return typeof value === "boolean" ? null : { code: "invalid_type", msg: "expected boolean" };
    case "enum":
      if (typeof value !== "string") return { code: "invalid_type", msg: "expected string" };
      if (def.options && !def.options.includes(value))
        return { code: "out_of_range", msg: `not one of ${def.options.join(", ")}` };
      return null;
    case "string":
      return typeof value === "string" ? null : { code: "invalid_type", msg: "expected string" };
  }
}

/**
 * Knobwire was called PINLOOP before 2026-11-30. Settings still given as PINLOOP_* are used when the
 * KNOBWIRE_* one is not set, with a warning, so a renamed install does not silently drop limits
 * such as KNOBWIRE_MCP_READONLY or the listen address (Codex review 2026-12-01). Mutates `env`.
 */
export function adoptLegacyEnv(env: Record<string, string | undefined>, warn: (msg: string) => void = (m) => console.warn(m)): void {
  for (const [k, v] of Object.entries(env)) {
    if (!k.startsWith("PINLOOP_") || v === undefined) continue;
    const nk = `KNOBWIRE_${k.slice("PINLOOP_".length)}`;
    if (env[nk] !== undefined) continue;
    env[nk] = v;
    warn(`${k} is deprecated: rename it to ${nk} (used for now)`);
  }
}
