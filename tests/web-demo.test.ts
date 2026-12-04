import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sensorSchema } from "../packages/web-demo/src/hub.js";

const ino = readFileSync(join(import.meta.dirname, "../packages/sdk-arduino/examples/SensorFilter/SensorFilter.ino"), "utf8");

describe("web demo and the SensorFilter sample", () => {
  it("the simulated device declares the same params and metrics as the sample sketch", () => {
    const params = [...ino.matchAll(/Knobwire\.param\("([^"]+)"/g)].map((m) => m[1]);
    const metrics = [...ino.matchAll(/Knobwire\.metric\("([^"]+)"/g)].map((m) => m[1]);
    expect(sensorSchema.params.map((p) => p.id)).toEqual(params);
    expect(sensorSchema.metrics.map((m) => m.id)).toEqual(metrics);
  });

  it("the simulated defaults match the sketch's initial values", () => {
    for (const p of sensorSchema.params) {
      const m = ino.match(new RegExp(`^float ${p.id} = ([0-9.]+)f;`, "m"));
      expect(m, p.id).not.toBeNull();
      expect(Number(m![1])).toBe(p.default);
    }
  });
});
