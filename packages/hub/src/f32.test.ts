import { describe, expect, it } from "vitest";
import { f32str } from "./longlog.js";

describe("f32str", () => {
  it("prints the shortest decimal that reads back as the same f32", () => {
    const v = Math.fround(51.54044);
    expect(String(v)).toBe("51.54043960571289");
    expect(f32str(v)).toBe("51.54044");
    for (const x of [0, 1, -0.5, 1e-7, 3.4e38, 0.1, 123456.789, -9.81]) {
      const f = Math.fround(x);
      expect(Math.fround(Number(f32str(f)))).toBe(f);
    }
    expect(f32str(NaN)).toBe("NaN");
  });
});
