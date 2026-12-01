/**
 * UI language. Strings in the code are English and double as keys; `ja` (i18n-ja.ts) maps
 * them to Japanese. A key missing from `ja` falls back to English, so the UI never shows a
 * raw key. `{name}` placeholders are filled from `vars`.
 *
 * Language: saved choice, else the browser's language (ja* → Japanese, anything else → English).
 */
import { fill, listIn, translate, type Lang, type Vars } from "./i18n-core";

export { fill, type Lang, type Vars };
const KEY = "knobwire.lang";

function initial(): Lang {
  try {
    const s = localStorage.getItem(KEY) ?? localStorage.getItem("pinloop.lang"); // saved before the rename
    if (s === "en" || s === "ja") return s;
  } catch {
    /* storage blocked: fall through */
  }
  const nav = typeof navigator !== "undefined" ? navigator.language : "";
  return nav.toLowerCase().startsWith("ja") ? "ja" : "en";
}

export const i18n = $state<{ lang: Lang }>({ lang: initial() });
if (typeof document !== "undefined") document.documentElement.lang = i18n.lang;

export function setLang(lang: Lang): void {
  i18n.lang = lang;
  try {
    localStorage.setItem(KEY, lang);
  } catch {
    /* not saved: still applies to this page */
  }
  if (typeof document !== "undefined") document.documentElement.lang = lang;
}

/** Translate an English UI string into the current language. */
export function tr(en: string, vars?: Vars): string {
  return translate(i18n.lang, en, vars);
}

/** Join whole sentences: "A. B" in English, "A。B" in Japanese. */
export const sentences = (parts: string[]): string => parts.filter(Boolean).join(i18n.lang === "ja" ? "。" : ". ");

/** "a, b and c" in English, "a、b、c" in Japanese. */
export const listOf = (items: string[]): string => listIn(i18n.lang, items);
