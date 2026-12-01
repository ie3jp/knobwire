import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ja } from "../packages/dashboard/src/lib/i18n-ja.js";

const SRC = join(import.meta.dirname, "../packages/dashboard/src");
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : /\.(svelte|ts)$/.test(n) ? [p] : [];
  });
const sources = files(SRC).filter((f) => !/i18n/.test(f));
const JAPANESE = /[぀-ヿ一-鿿]/;

/** tr("...") / tr('...') / tr(`...`) with a literal first argument */
function literalKeys(code: string): string[] {
  const out: string[] = [];
  const re = /\btr\(\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
  // undo the source escapes (\" \' \` \\ \n) to get the runtime string
  for (let m = re.exec(code); m; m = re.exec(code)) out.push(m[2]!.replace(/\\n/g, "\n").replace(/\\(["'`\\])/g, "$1"));
  return out;
}

describe("dashboard i18n", () => {
  it("UI text in the code is English (Japanese lives only in i18n-ja.ts)", () => {
    const hits = sources.flatMap((f) =>
      readFileSync(f, "utf8")
        .split("\n")
        .map((l, i) => ({ f, i: i + 1, l }))
        .filter(({ f, l }) => JAPANESE.test(l) && !f.endsWith("LangSwitch.svelte")),
    );
    expect(hits.map((h) => `${h.f}:${h.i}`)).toEqual([]);
  });

  it("every literal tr() key has a Japanese translation", () => {
    const keys = [...new Set(sources.flatMap((f) => literalKeys(readFileSync(f, "utf8"))))];
    expect(keys.length).toBeGreaterThan(200); // the scan itself works
    const missing = keys.filter((k) => !(k in ja));
    expect(missing).toEqual([]);
  });

  it("placeholders match between English and Japanese", () => {
    const names = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    const bad = Object.entries(ja).filter(([en, jp]) => JSON.stringify(names(en)) !== JSON.stringify(names(jp)));
    expect(bad).toEqual([]);
  });
});
