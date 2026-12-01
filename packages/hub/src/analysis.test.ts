import { describe, expect, it } from "vitest";
import { decimate, fftPeaks, seriesStats } from "./analysis.js";

describe("analysis", () => {
  it("computes basic statistics", () => {
    const s = seriesStats([1, 2, 3, 4], [0, 1000, 2000, 3000]);
    expect(s.mean).toBe(2.5);
    expect(s.variance).toBeCloseTo(1.6667, 4);
    expect(s.rms).toBeCloseTo(Math.sqrt(7.5), 10);
    expect([s.min, s.max, s.p50]).toEqual([1, 4, 2.5]);
    expect(s.sample_rate_hz).toBe(1000);
    expect(s.missing_samples).toBe(0);
  });
  it("estimates missing samples from timestamp gaps", () => {
    const t = [0, 10, 20, 50, 60].map((x) => x * 1000);
    expect(seriesStats([0, 0, 0, 0, 0], t).missing_samples).toBe(2);
  });
  it("finds the dominant frequency", () => {
    const rate = 1000;
    const v = Array.from({ length: 4096 }, (_, i) => Math.sin((2 * Math.PI * 50 * i) / rate) + 0.2 * Math.sin((2 * Math.PI * 120 * i) / rate));
    const peaks = fftPeaks(v, rate);
    expect(peaks[0]!.hz).toBeCloseTo(50, 0);
    expect(peaks[0]!.amplitude).toBeCloseTo(1, 1);
    expect(peaks[1]!.hz).toBeCloseTo(120, 0);
  });
  it("handles empty input and decimates", () => {
    expect(seriesStats([], []).count).toBe(0);
    expect(decimate([1, 2, 3, 4, 5], 3)).toEqual([1, 3, 5]);
  });
});
