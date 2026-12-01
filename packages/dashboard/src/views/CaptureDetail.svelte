<script lang="ts">
  import { tr } from "../lib/i18n.svelte";
  import { api, enc, errText, get } from "../lib/api.svelte";
  import { dateTime, val } from "../lib/format";
  import { qualityLabel, recordStatusLabel } from "../lib/labels";
  import { downloadCsv } from "../lib/download";
  import Chart from "../components/Chart.svelte";
  import StatsTable from "../components/StatsTable.svelte";
  import type { Capture, CaptureSeries, DeviceSchema, SeriesStats } from "../lib/types";

  let { id }: { id: string } = $props();

  let cap = $state<Capture | null>(null);
  let stats = $state<Record<string, SeriesStats> | null>(null);
  let series = $state<Record<string, CaptureSeries> | null>(null);
  let units = $state<Record<string, string>>({});
  let err = $state<unknown>("");

  let alive = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function load() {
    try {
      const c = await get<Capture>(`/captures/${enc(id)}`);
      if (!alive) return;
      cap = c;
      if (cap.status === "recording") {
        timer = setTimeout(load, 1000);
        return;
      }
      const [a, s] = await Promise.all([
        get<{ stats: Record<string, SeriesStats> }>(`/captures/${enc(id)}/analysis`),
        get<{ series: Record<string, CaptureSeries> }>(`/captures/${enc(id)}/series?max_points=2000`),
      ]);
      stats = a.stats;
      series = s.series;
      get<{ schema: DeviceSchema }>(`/devices/${enc(cap.device_id)}/schema`)
        .then((r) => (units = Object.fromEntries(r.schema.metrics.map((m) => [m.id, m.unit ?? ""]))))
        .catch(() => {});
    } catch (e) {
      err = e;
    }
  }
  $effect(() => {
    alive = true;
    void load();
    return () => ((alive = false), clearTimeout(timer)); // stop polling when the page closes
  });

  const chartData = (s: CaptureSeries) => {
    const t0 = s.t_dev_us[0] ?? 0;
    return [s.t_dev_us.map((t) => (t - t0) / 1e6), s.v];
  };
  const meta = $derived((cap?.meta ?? {}) as Record<string, unknown>);
</script>

<div class="row" style="margin-bottom: 12px">
  <h1 style="margin: 0">{tr("Recorded Data")} <span class="mono">{id}</span></h1>
  {#if cap?.label}<span class="muted">{cap.label}</span>{/if}
  <span class="grow"></span>
  {#if cap?.status === "recording"}<button onclick={() => api("POST", `/captures/${enc(id)}/stop`).catch((e) => (err = e))}>{tr("Stop")}</button>{/if}
  <button disabled={!stats} onclick={() => downloadCsv(id).catch((e) => (err = e))}>{tr("Download CSV")}</button>
</div>
{#if err}<div class="err">{errText(err)}</div>{/if}

{#if cap}
  <div class="grid">
    <div class="panel">
      <h3>{tr("Overview")}</h3>
      <dl class="kv">
        <dt>{tr("Device")}</dt><dd><a class="mono" href={`#/device/${enc(cap.device_id)}`}>{cap.device_id}</a></dd>
        <dt>{tr("Status")}</dt><dd>{recordStatusLabel(cap.status)}</dd>
        <dt>{tr("Start")}</dt><dd>{dateTime(cap.started_at)}</dd>
        <dt>{tr("End")}</dt><dd>{dateTime(cap.stopped_at)}</dd>
        <dt>{tr("Firmware")}</dt><dd class="mono">{cap.fw ?? "–"}</dd>
        <dt>{tr("Schema")}</dt><dd class="mono">{cap.schema_hash?.slice(0, 12) ?? "–"}</dd>
        <dt>{tr("Created By")}</dt><dd>{cap.created_by}</dd>
      </dl>
    </div>
    <div class="panel">
      <h3>{tr("Data Quality")}</h3>
      <dl class="kv mono">
        {#each Object.entries(meta) as [k, v] (k)}<dt title={k}>{qualityLabel(k)}</dt><dd>{typeof v === "object" ? JSON.stringify(v) : val(v)}</dd>{/each}
      </dl>
    </div>
    <div class="panel">
      <h3>{tr("Parameters at Start")}</h3>
      <dl class="kv mono">
        {#each Object.entries(cap.params) as [k, v] (k)}<dt>{k}</dt><dd>{val(v)}</dd>{/each}
      </dl>
    </div>
  </div>

  {#if cap.status === "recording"}<div class="note">{tr("Recording. Stats and charts appear when it ends.")}</div>{/if}
  {#if stats}<div class="panel"><h2>{tr("Statistics")}</h2><StatsTable {stats} {units} /></div>{/if}
  {#if series}
    <div class="charts">
      {#each Object.entries(series) as [m, s] (m)}
        <div class="panel">
          <Chart title={`${m}${s.decimated ? tr(" (showing {shown}/{n} points)", { shown: s.v.length, n: s.n }) : ""}`} unit={units[m] ?? ""} labels={[m]} data={chartData(s)} autoscale={false} />
        </div>
      {/each}
    </div>
    <p class="muted small">{tr("Drag to zoom, double-click to reset. The x axis is device time in seconds since the recording started.")}</p>
  {/if}
{/if}

<style>
  .charts { display: grid; grid-template-columns: repeat(auto-fill, minmax(520px, 1fr)); gap: 0 var(--sp-4); }
</style>
