<script lang="ts">
  import { tr } from "../lib/i18n.svelte";
  import { num } from "../lib/format";
  import type { SeriesStats } from "../lib/types";

  let { stats, units }: { stats: Record<string, SeriesStats>; units: Record<string, string> } = $props();
</script>

<table>
  <thead>
    <tr><th>{tr("Metric")}</th><th class="num">{tr("Count")}</th><th class="num">{tr("Mean")}</th><th class="num">{tr("Std Dev")}</th><th class="num">RMS</th><th class="num">{tr("Min")}</th><th class="num">p05</th><th class="num">{tr("Median")}</th><th class="num">p95</th><th class="num">{tr("Max")}</th><th class="num">{tr("Measured Rate")}</th><th class="num">{tr("Est. Missing")}</th><th>{tr("FFT Peaks")}</th></tr>
  </thead>
  <tbody>
    {#each Object.entries(stats) as [m, s] (m)}
      <tr>
        <td class="mono">{m} <span class="muted">{units[m] ?? ""}</span></td>
        <td class="num">{s.count}</td>
        <td class="num">{num(s.mean)}</td>
        <td class="num">{num(s.std)}</td>
        <td class="num">{num(s.rms)}</td>
        <td class="num">{num(s.min)}</td>
        <td class="num">{num(s.p05)}</td>
        <td class="num">{num(s.p50)}</td>
        <td class="num">{num(s.p95)}</td>
        <td class="num">{num(s.max)}</td>
        <td class="num">{s.sample_rate_hz ? `${num(s.sample_rate_hz)} Hz` : "–"}</td>
        <td class="num" class:bad={s.missing_samples > 0}>{s.missing_samples}</td>
        <td class="small mono">{s.fft_peaks.slice(0, 3).map((p) => `${num(p.hz, 3)} Hz`).join(", ") || "–"}</td>
      </tr>
    {/each}
  </tbody>
</table>
<p class="muted small">{tr("The Hub computes these from raw data. Measured rate is based on the median interval between samples, using device time. Estimated missing samples are counted from intervals longer than 1.5 × that median. FFT assumes even sampling, so its peaks are estimates.")}</p>

<style>
  .bad { color: var(--bad); }
</style>
