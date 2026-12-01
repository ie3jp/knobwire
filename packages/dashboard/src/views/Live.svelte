<script lang="ts">
  import { tr } from "../lib/i18n.svelte";
  import { onMount, untrack } from "svelte";
  import Chart from "../components/Chart.svelte";
  import { openLive } from "../lib/live";
  import { dur, num } from "../lib/format";
  import { pluginsFor } from "../plugins";
  import type { DeviceSchema } from "../lib/types";

  let { id, schema }: { id: string; schema: DeviceSchema } = $props();

  let windowS = $state(10);
  let maxHz = $state(100);
  let paused = $state(false);
  let conn = $state<"connecting" | "open" | "closed">("connecting");
  let selected = $state<string[]>(untrack(() => schema.metrics.slice(0, 8).map((m) => m.id)));
  let frames = $state<Record<string, (number | null)[][]>>({});
  let latest = $state<Record<string, number>>({});
  let rate = $state<Record<string, number>>({});

  // Non-reactive buffers; copied into `frames` on a timer so charts redraw at a bounded rate.
  const buf = new Map<string, { t: number[]; v: number[] }>();
  let received = new Map<string, number>();

  function onSamples(series: Record<string, [number, number][]>) {
    for (const [m, pts] of Object.entries(series)) {
      let b = buf.get(m);
      if (!b) buf.set(m, (b = { t: [], v: [] }));
      for (const [t, v] of pts) {
        const ts = t / 1e6;
        if (b.t.length && ts < b.t[b.t.length - 1]!) {
          b.t.length = 0; // device rebooted: its clock restarted
          b.v.length = 0;
        }
        b.t.push(ts);
        b.v.push(v);
      }
      received.set(m, (received.get(m) ?? 0) + pts.length);
    }
  }

  // (Re)subscribe whenever the requested rate changes.
  $effect(() => {
    const hz = maxHz;
    buf.clear();
    const sub = openLive(id, hz, { samples: onSamples, conn: (s) => (conn = s) });
    return () => sub.close();
  });

  onMount(() => {
    const draw = setInterval(() => {
      const nextLatest: Record<string, number> = {};
      const next: Record<string, (number | null)[][]> = {};
      for (const [m, b] of buf) {
        const end = b.t[b.t.length - 1];
        if (end === undefined) continue;
        let i = 0;
        while (i < b.t.length && b.t[i]! < end - 60) i++; // keep at most 60 s
        if (i) (b.t.splice(0, i), b.v.splice(0, i));
        nextLatest[m] = b.v[b.v.length - 1]!;
        let j = 0;
        while (j < b.t.length && b.t[j]! < end - windowS) j++;
        next[m] = [b.t.slice(j), b.v.slice(j)];
      }
      latest = nextLatest;
      if (!paused) frames = next;
    }, 200);
    const rateT = setInterval(() => {
      rate = Object.fromEntries(received);
      received = new Map();
    }, 1000);
    return () => {
      clearInterval(draw);
      clearInterval(rateT);
    };
  });

  const metricDef = (m: string) => schema.metrics.find((x) => x.id === m);
  const plugins = $derived(pluginsFor(schema));
  const toggle = (m: string) => (selected = selected.includes(m) ? selected.filter((x) => x !== m) : [...selected, m]);
</script>

<div class="panel">
  <div class="row">
    <span class="badge" class:ok={conn === "open"} class:warn={conn !== "open"}>{conn === "open" ? tr("Receiving") : conn === "connecting" ? tr("Connecting…") : tr("Disconnected")}</span>
    <label class="row small">{tr("Window")}
      <select bind:value={windowS}>{#each [5, 10, 30, 60] as w (w)}<option value={w}>{dur(w * 1000)}</option>{/each}</select>
    </label>
    <label class="row small">{tr("Max Rate")}
      <select bind:value={maxHz}>{#each [20, 50, 100, 250, 500] as h (h)}<option value={h}>{h} Hz</option>{/each}</select>
    </label>
    <button onclick={() => (paused = !paused)}>{paused ? tr("▶ Resume") : tr("⏸ Pause")}</button>
    <span class="muted small">{paused ? tr("Paused: drag a chart to zoom, double-click to reset") : tr("The view is downsampled. For analysis, record raw data on the Records tab")}</span>
  </div>
  <div class="row small" style="margin-top: 10px">
    {#each schema.metrics as m (m.id)}
      <label class="metric" class:on={selected.includes(m.id)}>
        <input type="checkbox" checked={selected.includes(m.id)} onchange={() => toggle(m.id)} />
        <span class="mono">{m.id}</span>
        <b class="mono">{num(latest[m.id])}</b><span class="muted">{m.unit ?? ""}</span>
        <span class="muted">{tr("{n}/s", { n: rate[m.id] ?? 0 })}</span>
      </label>
    {/each}
  </div>
</div>

{#each plugins as p (p.id)}
  <div class="panel"><h3>{p.name()}</h3><p.component {schema} {latest} /></div>
{/each}

<div class="charts">
  {#each selected as m (m)}
    <div class="panel">
      <Chart title={metricDef(m)?.name ?? m} unit={metricDef(m)?.unit ?? ""} labels={[m]} data={frames[m] ?? [[], []]} height={170} autoscale={!paused} />
    </div>
  {/each}
</div>

<style>
  .charts { display: grid; grid-template-columns: repeat(auto-fill, minmax(520px, 1fr)); gap: 0 var(--sp-4); }
  .metric { display: inline-flex; gap: var(--sp-2); align-items: center; padding: 3px 8px; background: var(--fill); border-radius: var(--r-sm); }
  .metric.on { background: var(--select); }
</style>
