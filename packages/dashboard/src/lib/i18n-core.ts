/**
 * Translation without Svelte state, so it can be used and tested anywhere. i18n.svelte.ts adds
 * the reactive current language on top.
 */
import { ja } from "./i18n-ja.js";

export type Lang = "en" | "ja";
export type Vars = Record<string, string | number>;

export function fill(s: string, vars?: Vars): string {
  return vars ? s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)) : s;
}

/** English text (the key) in the given language, with `{name}` placeholders filled. */
export const translate = (lang: Lang, en: string, vars?: Vars): string => fill(lang === "ja" ? (ja[en] ?? en) : en, vars);

/** What to say, before it is put into a language. */
export type Text = { key: string; vars?: Vars } | { raw: string };
export const render = (lang: Lang, t: Text): string => ("raw" in t ? t.raw : translate(lang, t.key, t.vars));

/** A length of time: "250 ms", "1.5 s", "2 min", "1 h" (Japanese has its own unit words). Milliseconds stay "ms". */
export function durText(ms: number): Text {
  if (ms < 1000) return { raw: `${Math.round(ms)} ms` };
  if (ms < 60_000) return { key: "{n} s", vars: { n: +(ms / 1000).toFixed(1) } };
  if (ms < 3_600_000) return { key: "{n} min", vars: { n: +(ms / 60_000).toFixed(1) } };
  return { key: "{n} h", vars: { n: +(ms / 3_600_000).toFixed(1) } };
}

/** "a, b and c" / "a、b、c" */
export function listIn(lang: Lang, items: string[]): string {
  try {
    return new Intl.ListFormat(lang, { style: "long", type: "conjunction" }).format(items);
  } catch {
    return items.join(lang === "ja" ? "、" : ", ");
  }
}
