/** Shapes returned by the Hub REST API (see packages/hub/src/api.ts). Kept local so the SPA has no Node deps. */
export type Scalar = number | boolean | string;
export type Scope = "read" | "write" | "execute" | "admin";

export interface ParamDef {
  id: string;
  name?: string;
  /** set when the Hub overrides the name: the name the device itself declares */
  device_name?: string | null;
  desc?: string;
  type: "f32" | "i32" | "bool" | "enum" | "string";
  unit?: string;
  default?: Scalar;
  min?: number;
  max?: number;
  step?: number;
  options?: string[];
  readonly?: boolean;
  persist?: boolean;
  group?: string;
  safety?: { confirm?: boolean; max_step?: number; note?: string };
}
export interface MetricDef { id: string; name?: string; device_name?: string | null; desc?: string; type: string; unit?: string; rate_hz?: number; group?: string }
export interface ActionDef { id: string; name?: string; device_name?: string | null; desc?: string; args?: Omit<ParamDef, "persist" | "readonly" | "safety">[]; confirm?: boolean; timeout_ms?: number; preconditions?: string }
export interface StateDef { id: string; desc?: string; type: string }
export interface DeviceSchema { params: ParamDef[]; metrics: MetricDef[]; actions: ActionDef[]; states: StateDef[] }

export interface TelemetryStats {
  batches: number;
  samples: number;
  missing_batches: number;
  device_dropped: number;
  out_of_order: number;
  boots_seen: number;
  unknown_metric: number;
  clock_offset_ms: number | null;
  last_batch_hub_ms: number | null;
}
export interface DeviceSummary {
  id: string;
  name: string | null;
  online: boolean;
  fw: string | null;
  board: string | null;
  boot_id: string | null;
  connected_at: number | null;
  last_seen: number | null;
  schema_hash: string | null;
}
export interface DeviceDetail extends DeviceSummary {
  sdk: string | null;
  caps: string[] | null;
  session_id: string | null;
  states: Record<string, Scalar>;
  telemetry: TelemetryStats | null;
}
export interface Approval {
  id: string;
  created_at: number;
  requested_by: { id: string; name: string; via: string };
  device_id: string;
  kind: "param.set" | "param.revert" | "action.invoke" | "device.reboot";
  target: string;
  args: Record<string, unknown>;
  status: "pending" | "executing" | "approved" | "rejected" | "expired" | "failed";
  result?: unknown;
  /** set when status is "failed": the approved operation could not be run */
  error?: { code: string; message: string };
  decided_by?: string;
}
export interface HistoryEntry { id: number; ts: number; device_id: string; param_id: string; op: "set" | "persist" | "revert"; prev: Scalar | null; next: Scalar | null; actor: string; via: string; ok: boolean; error: string | null; effect?: ChangeEffect | null }
/** Stats of one window of raw samples, computed by the Hub. */
export interface WindowStats { n: number; mean: number; std: number; min: number; max: number; rate_hz: number | null; missing: number }
/** The Hub's before/after comparison of one change (see packages/hub/src/effects.ts). */
export interface ChangeEffect {
  status: "pending" | "done" | "partial" | "unavailable";
  t_dev_us: number | null;
  boot: string | null;
  windows: { before_ms: number; settle_ms: number; after_ms: number };
  overlap_before: boolean;
  interrupted: boolean;
  metrics: Record<string, { before: WindowStats | null; after: WindowStats | null }>;
}
export interface LogEntry { seq: number; ts: number; level: string; msg: string; hub_ms: number }
export interface EventEntry { seq: number; ts: number; name: string; data?: Record<string, unknown>; hub_ms: number }
export interface Capture {
  id: string;
  device_id: string;
  label: string | null;
  status: "recording" | "done" | "truncated";
  started_at: number;
  stopped_at: number | null;
  duration_ms: number | null;
  fw: string | null;
  schema_hash: string | null;
  params: Record<string, Scalar>;
  metrics: string[];
  meta: Record<string, unknown>;
  created_by: string;
}
export interface SeriesStats {
  count: number;
  mean: number | null;
  variance: number | null;
  std: number | null;
  rms: number | null;
  min: number | null;
  max: number | null;
  p05: number | null;
  p50: number | null;
  p95: number | null;
  sample_rate_hz: number | null;
  missing_samples: number;
  fft_peaks: { hz: number; amplitude: number }[];
}
export interface CaptureSeries { n: number; decimated: boolean; t_dev_us: number[]; v: number[]; boots: { from: number; boot: string }[] }
export interface Comparison {
  a: Capture;
  b: Capture;
  param_changes: Record<string, { a: Scalar | null; b: Scalar | null }>;
  metrics: Record<string, Record<string, { a: number | null; b: number | null; delta: number | null; ratio: number | null }>>;
  warnings: string[];
}

/** Reduced telemetry from the Hub's archive: buckets on the Hub's clock (ms since epoch). */
export interface ArchivedSeries { t: number[]; min: number[]; max: number[]; mean: number[] }
/** A long log: raw samples recorded on the Hub's disk until stopped (packages/hub/src/longlog.ts). */
export interface LongLog {
  id: string;
  device_id: string;
  metrics: string[];
  started_at: number;
  ends_at: number | null;
  stopped_at: number | null;
  status: "recording" | "done" | "stopped";
  label: string | null;
  fw: string | null;
  params: Record<string, Scalar>;
  rates_hz: Record<string, number | null>;
  started_by: string;
  samples: number;
  bytes: number;
  /** samples per metric (only from GET /longlogs/:id); 0 = that metric never sent anything */
  counts?: Record<string, number>;
  /** samples deleted (oldest first) because the size cap was reached */
  dropped: number;
  first_t: number | null;
  last_t: number | null;
}
export interface LongLogSeries { raw: boolean; bucket_ms: number | null; t: number[]; min: number[]; max: number[]; mean: number[]; n: number }
