import { i18n, tr } from "./i18n.svelte";
import { durText, render } from "./i18n-core";
export function num(v: number | null | undefined, digits = 4): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "–";
  const a = Math.abs(v);
  if (a !== 0 && (a >= 1e6 || a < 1e-3)) return v.toExponential(2);
  return Number(v.toPrecision(digits)).toString();
}
export const time = (ms: number | null | undefined) => (ms ? new Date(ms).toLocaleTimeString(i18n.lang) : "–");
export const dateTime = (ms: number | null | undefined) => (ms ? new Date(ms).toLocaleString(i18n.lang) : "–");
export function ago(ms: number | null | undefined): string {
  if (!ms) return "–";
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return tr("{n}s ago", { n: s });
  if (s < 3600) return tr("{n} min ago", { n: Math.floor(s / 60) });
  if (s < 86400) return tr("{n} h ago", { n: Math.floor(s / 3600) });
  return tr("{n} d ago", { n: Math.floor(s / 86400) });
}
/** A length of time in the UI language (see durText). */
export const dur = (ms: number): string => render(i18n.lang, durText(ms));
export const val = (v: unknown) => (v === null || v === undefined ? "–" : typeof v === "number" ? num(v, 6) : String(v));
/** Chart series colours as CSS tokens (resolved per theme by Chart). */
export const COLORS = ["var(--s1)", "var(--s2)", "var(--s3)", "var(--s4)", "var(--s5)", "var(--s6)", "var(--s7)", "var(--s8)"];

/** 1234567 → "1.2 MB" */
export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) (v /= 1024), i++;
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
}
/** 3725000 ms → "1:02:05" */
export function clockDur(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}
