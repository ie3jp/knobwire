import { describe, expect, it } from "vitest";
import { ja } from "../packages/dashboard/src/lib/i18n-ja.js";
import { durText, listIn, render, translate } from "../packages/dashboard/src/lib/i18n-core.js";
import { ApiError, PLAIN, describeError } from "../packages/dashboard/src/lib/errors.js";

const say = (lang: "en" | "ja", e: unknown) => {
  const t = describeError(e);
  if ("key" in t && t.vars && typeof t.vars.text === "string") return translate(lang, t.key, { ...t.vars, text: translate(lang, t.vars.text) });
  return render(lang, t);
};

describe("error wording", () => {
  it("every known error code has a Japanese text", () => {
    expect(Object.values(PLAIN).filter((t) => !(t in ja))).toEqual([]);
  });
  it("a device's own code (device_<code>) gets the same plain text as the Hub's", () => {
    expect(say("en", new ApiError(400, "device_read_only", "gain"))).toBe(PLAIN.read_only);
    expect(say("ja", new ApiError(400, "device_out_of_range", "x"))).toBe(ja[PLAIN.out_of_range!]);
  });
  it("registering an existing device ID says so instead of showing the code", () => {
    expect(say("en", new ApiError(409, "device_exists", "device_exists"))).toBe("This device ID is already registered. Use a different ID.");
    expect(say("ja", new ApiError(409, "device_exists", "device_exists"))).toBe("このデバイス ID は登録済みです。別の ID を指定してください。");
  });
  it("keeps the device's message as detail where it adds information", () => {
    expect(say("ja", new ApiError(502, "device_precondition_failed", "never satisfied"))).toMatch(/^コマンドの実行条件を満たしていません。.*（never satisfied）$/);
  });
  it("unknown codes and plain errors still read as sentences", () => {
    expect(say("en", new ApiError(500, "weird", "weird"))).toBe("The operation couldn’t be completed (weird).");
    expect(say("ja", new TypeError("fetch failed"))).toBe(ja["Couldn’t reach the Hub. Check that the Hub is running."]);
    expect(say("en", new Error("boom"))).toBe("boom");
  });
});

describe("times and lists in the UI language", () => {
  it("formats lengths of time with each language's units", () => {
    expect(render("en", durText(250))).toBe("250 ms");
    expect(render("en", durText(1500))).toBe("1.5 s");
    expect(render("ja", durText(3000))).toBe("3秒");
    expect(render("ja", durText(120_000))).toBe("2分");
    expect(render("ja", durText(3_600_000))).toBe("1時間");
  });
  it("joins lists with the language's separators", () => {
    expect(listIn("ja", ["a", "b", "c"])).toBe("a、b、c");
    expect(listIn("en", ["a", "b"])).toBe("a and b");
  });
});
