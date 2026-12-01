/**
 * Statistics for capture analysis. Pure functions, no I/O.
 * All results describe the data actually captured; nothing is interpolated.
 */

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
  /** Effective sampling rate from device timestamps (median interval). */
  sample_rate_hz: number | null;
  /** Samples missing, estimated from intervals > 1.5 × median interval. */
  missing_samples: number;
  /** Strongest non-DC FFT peaks (Hann window, uniform-sampling assumption). */
  fft_peaks: { hz: number; amplitude: number }[];
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 1) return sorted[0]!;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo);
}

/** In-place iterative radix-2 FFT. `re`/`im` length must be a power of two. */
export function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const tr = re[b]! * cr - im[b]! * ci;
        const ti = re[b]! * ci + im[b]! * cr;
        re[b] = re[a]! - tr;
        im[b] = im[a]! - ti;
        re[a] = re[a]! + tr;
        im[a] = im[a]! + ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

export function fftPeaks(values: readonly number[], rateHz: number, maxPeaks = 5, maxN = 8192): { hz: number; amplitude: number }[] {
  if (values.length < 16 || !(rateHz > 0)) return [];
  let n = 1;
  while (n * 2 <= Math.min(values.length, maxN)) n *= 2;
  const start = values.length - n;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += values[start + i]!;
  mean /= n;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  let wsum = 0;
  for (let i = 0; i < n; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    wsum += w;
    re[i] = (values[start + i]! - mean) * w;
  }
  fft(re, im);
  const mags: { bin: number; amp: number }[] = [];
  for (let k = 1; k < n / 2; k++) {
    const amp = (2 * Math.hypot(re[k]!, im[k]!)) / wsum;
    const prev = k > 1 ? Math.hypot(re[k - 1]!, im[k - 1]!) : 0;
    const next = Math.hypot(re[k + 1]!, im[k + 1]!);
    const cur = Math.hypot(re[k]!, im[k]!);
    if (cur >= prev && cur >= next) mags.push({ bin: k, amp });
  }
  mags.sort((a, b) => b.amp - a.amp);
  return mags.slice(0, maxPeaks).map((m) => ({ hz: (m.bin * rateHz) / n, amplitude: m.amp }));
}

export function seriesStats(values: readonly number[], tDevUs: readonly number[]): SeriesStats {
  const n = values.length;
  const empty: SeriesStats = {
    count: 0, mean: null, variance: null, std: null, rms: null, min: null, max: null,
    p05: null, p50: null, p95: null, sample_rate_hz: null, missing_samples: 0, fft_peaks: [],
  };
  if (n === 0) return empty;
  let sum = 0;
  let sq = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const v of values) {
    sum += v;
    sq += v * v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const mean = sum / n;
  let m2 = 0;
  for (const v of values) m2 += (v - mean) ** 2;
  const variance = n > 1 ? m2 / (n - 1) : 0;
  const sorted = [...values].sort((a, b) => a - b);

  let rate: number | null = null;
  let missing = 0;
  if (tDevUs.length > 2) {
    const dts: number[] = [];
    for (let i = 1; i < tDevUs.length; i++) {
      const d = tDevUs[i]! - tDevUs[i - 1]!;
      if (d > 0) dts.push(d); // ignore boot changes / duplicates
    }
    if (dts.length) {
      const med = percentile([...dts].sort((a, b) => a - b), 0.5);
      rate = 1e6 / med;
      for (const d of dts) if (d > 1.5 * med) missing += Math.round(d / med) - 1;
    }
  }
  return {
    count: n,
    mean,
    variance,
    std: Math.sqrt(variance),
    rms: Math.sqrt(sq / n),
    min,
    max,
    p05: percentile(sorted, 0.05),
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    sample_rate_hz: rate,
    missing_samples: missing,
    fft_peaks: rate ? fftPeaks(values, rate) : [],
  };
}

/** Every k-th point so at most `maxPoints` remain (keeps first and last). */
export function decimate<T>(xs: readonly T[], maxPoints: number): T[] {
  if (xs.length <= maxPoints) return [...xs];
  const step = (xs.length - 1) / (maxPoints - 1);
  return Array.from({ length: maxPoints }, (_, i) => xs[Math.round(i * step)]!);
}
