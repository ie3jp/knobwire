/** Pure helpers for the tuning screens (no Svelte runes, so they are unit-tested in tests/). */
import type { DeviceSchema, MetricDef, ParamDef, Scalar } from "./types.js";

export interface ChartGroup {
  key: string;
  title: string;
  unit: string;
  metrics: MetricDef[];
  /** high-rate raw streams: off by default to keep the page light */
  heavy: boolean;
}

/** Metrics in the same group with the same unit share a chart. Derived only from the schema. */
export function chartGroups(schema: DeviceSchema): ChartGroup[] {
  const out = new Map<string, ChartGroup>();
  for (const m of schema.metrics) {
    const key = `${m.group ?? ""}|${m.unit ?? ""}`;
    let g = out.get(key);
    if (!g) out.set(key, (g = { key, title: m.group ?? "", unit: m.unit ?? "", metrics: [], heavy: false }));
    g.metrics.push(m);
  }
  for (const g of out.values()) {
    g.heavy = g.metrics.every((m) => (m.rate_hz ?? 0) >= 200);
    if (!g.title) g.title = g.metrics.length === 1 ? (g.metrics[0]!.name ?? g.metrics[0]!.id) : "metrics";
    // Too many series in one chart is unreadable: split big groups.
  }
  return [...out.values()].flatMap((g) =>
    g.metrics.length <= 6 ? [g] : chunk(g.metrics, 3).map((ms, i) => ({ ...g, key: `${g.key}#${i}`, metrics: ms })),
  );
}

const chunk = <T,>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

/**
 * Split metrics whose value ranges don't overlap (e.g. a tilt near 1° and an elevation near 89°)
 * so each chart keeps a readable scale. Returns null until every metric has some data.
 */
export function splitByRange(frames: Record<string, (number | null)[][]>, ids: string[]): string[][] | null {
  const ranges: { id: string; lo: number; hi: number }[] = [];
  for (const id of ids) {
    const v = (frames[id]?.[1] ?? []).filter((x): x is number => x !== null && Number.isFinite(x));
    if (v.length < 10) return null;
    ranges.push({ id, lo: Math.min(...v), hi: Math.max(...v) });
  }
  ranges.sort((a, b) => a.lo - b.lo);
  const out: { lo: number; hi: number; ids: string[] }[] = [];
  for (const r of ranges) {
    const c = out[out.length - 1];
    const pad = c ? Math.max(c.hi - c.lo, r.hi - r.lo, 1e-9) * 3 : 0;
    if (c && r.lo <= c.hi + pad) {
      c.hi = Math.max(c.hi, r.hi);
      c.ids.push(r.id);
    } else out.push({ lo: r.lo, hi: r.hi, ids: [r.id] });
  }
  return out.map((c) => c.ids);
}

/** Writable params whose current value differs from `target` (e.g. the params recorded with capture A). */
export function diffToRestore(defs: (ParamDef & { value: Scalar | null })[], target: Record<string, Scalar>): Record<string, Scalar> {
  const out: Record<string, Scalar> = {};
  for (const d of defs) {
    if (d.readonly || !(d.id in target)) continue;
    if (target[d.id] !== d.value) out[d.id] = target[d.id]!;
  }
  return out;
}

/** Short human label for the params that differ from a baseline. */
export function changeSummary(params: Record<string, Scalar>, base: Record<string, Scalar> | null, max = 3): string {
  if (!base) return "";
  const ch = Object.keys(params).filter((k) => params[k] !== base[k]);
  const s = ch.slice(0, max).map((k) => `${k}=${params[k]}`).join(", ");
  return ch.length > max ? `${s} +${ch.length - max}` : s;
}

export interface WinStats { n: number; mean: number; std: number }

/** Mean and (population) standard deviation of one window; null when it is empty. */
export function winStats(v: number[]): WinStats | null {
  const x = v.filter((n) => Number.isFinite(n));
  if (!x.length) return null;
  const mean = x.reduce((s, n) => s + n, 0) / x.length;
  const std = Math.sqrt(x.reduce((s, n) => s + (n - mean) ** 2, 0) / x.length);
  return { n: x.length, mean, std };
}

export interface WindowDiff {
  before: WinStats;
  after: WinStats;
  /** relative change of std, e.g. -0.5 = half as much shake; null when before.std is 0 */
  stdChange: number | null;
  meanShift: number;
  /** rough "is this more than noise" flags (a guide, not a statistical test) */
  stdClear: boolean;
  meanClear: boolean;
}

/**
 * Compare the window before a change with the window after it. Deliberately conservative:
 * windows are short and samples are correlated, so small differences are reported as unclear.
 * Returns null when either side has fewer than `minN` samples.
 */
export function compareWindows(before: number[], after: number[], minN = 20): WindowDiff | null {
  const b = winStats(before);
  const a = winStats(after);
  return b && a ? compareStats(b, a, minN) : null;
}

/** Same comparison from window stats (e.g. the Hub's, computed from raw samples). */
export function compareStats(b: WinStats, a: WinStats, minN = 20): WindowDiff | null {
  if (b.n < minN || a.n < minN) return null;
  // no percentage against a near-flat baseline: it would be huge and meaningless
  const stdChange = b.std > 1e-9 + 1e-6 * Math.abs(b.mean) ? a.std / b.std - 1 : null;
  const meanShift = a.mean - b.mean;
  const noise = Math.max(a.std, b.std);
  return {
    before: b,
    after: a,
    stdChange,
    meanShift,
    stdClear: stdChange !== null ? stdChange <= -0.2 || stdChange >= 0.25 : a.std > 0,
    meanClear: noise > 0 ? Math.abs(meanShift) > 0.5 * noise : meanShift !== 0,
  };
}

/**
 * Who made a change, from the Hub's actor (token name) and `via`. MCP is a channel, not proof
 * that an AI acted, so the label names the token and the channel instead of guessing.
 */
export const whoLabel = (via: string, actor: string) => {
  const ch = via === "mcp" ? "MCP" : via === "cli" ? "CLI" : via === "api" ? "API" : "";
  return ch ? `${actor || "?"} · ${ch}` : actor || "?";
};
