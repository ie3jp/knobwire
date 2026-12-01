<script lang="ts">
  import { i18n, tr } from "../lib/i18n.svelte";
  /** One long log: every sample, zoomable. Drag across a chart to zoom in; the Hub sends raw
   * samples once the range is small enough, min–max buckets before that. */
  import { untrack } from "svelte";
  import { api, enc, errText, get } from "../lib/api.svelte";
  import { poll } from "../lib/poll.svelte";
  import { bytes, clockDur, dateTime, dur, num, val } from "../lib/format";
  import { recordStatusLabel } from "../lib/labels";
  import { downloadFile } from "../lib/download";
  import Chart from "../components/Chart.svelte";
  import type { DeviceSchema, HistoryEntry, LongLog, LongLogSeries, MetricDef } from "../lib/types";

  let { id }: { id: string } = $props();

  const rec = poll(() => get<LongLog>(`/longlogs/${enc(id)}`), 2000);
  const log = $derived(rec.data);
  let schema = $state<DeviceSchema | null>(null);
  let history = $state<HistoryEntry[]>([]);
  let loadedFor = "";
  $effect(() => {
    const d = log?.device_id;
    if (!d || d === loadedFor) return;
    loadedFor = d;
    get<{ schema: DeviceSchema }>(`/devices/${enc(d)}/schema`).then((r) => (schema = r.schema)).catch(() => {});
  });
  const defOf = (m: string): MetricDef => schema?.metrics.find((x) => x.id === m) ?? { id: m, type: "f32" };

  let shown = $state<string[]>([]);
  /** metrics that recorded nothing (e.g. a stream that was off) can't be shown */
  const empty = (m: string) => log?.counts?.[m] === 0;
  $effect(() => {
    if (log && !untrack(() => shown.length)) shown = log.metrics.filter((m) => !empty(m)).slice(0, 3);
  });
  function toggle(m: string, e: MouseEvent) {
    if (e.metaKey || e.ctrlKey) shown = [m];
    else shown = shown.includes(m) ? shown.filter((x) => x !== m) : log!.metrics.filter((x) => x === m || shown.includes(x));
  }

  // --- range: null = the whole log; else [from, to] in Hub ms ---
  let view = $state<[number, number] | null>(null);
  const end = $derived(log ? (log.status === "recording" ? Date.now() : (log.stopped_at ?? log.last_t ?? log.started_at)) : 0);
  let data = $state<Record<string, LongLogSeries>>({});
  let range = $state<[number, number]>([0, 1]);
  let loading = $state(false);
  let err = $state<unknown>("");
  async function load() {
    if (!log || !shown.length) return;
    const head = log.dropped > 0 ? (log.first_t ?? log.started_at) : log.started_at;
    const [f, t] = view ?? [head, Math.max(end, head + 1000)];
    loading = true;
    try {
      const r = await get<{ from: number; to: number; series: Record<string, LongLogSeries> }>(
        `/longlogs/${enc(id)}/series?metrics=${enc(shown.join(","))}&from=${Math.floor(f)}&to=${Math.ceil(t)}&max_points=1500`,
      );
      data = r.series;
      range = [f / 1000, t / 1000];
      const h = await get<{ history: HistoryEntry[] }>(`/devices/${enc(log.device_id)}/history?limit=500`).catch(() => ({ history: [] }));
      history = h.history.filter((e) => e.ok && e.ts >= f && e.ts <= t && (e.op === "set" || e.op === "revert") && e.prev !== e.next);
      err = "";
    } catch (e) {
      err = e;
    } finally {
      loading = false;
    }
  }
  $effect(() => {
    void shown.length;
    void view;
    void log?.id;
    untrack(() => void load());
  });
  // while recording and showing everything, follow the growing log
  $effect(() => {
    if (log?.status !== "recording" || view) return;
    const tm = setInterval(() => void load(), 3000);
    return () => clearInterval(tm);
  });

  const spanS = $derived(range[1] - range[0]);
  const xfmt = (x: number) => {
    const d = new Date(x * 1000);
    const hms = d.toLocaleTimeString(i18n.lang, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
    return spanS < 10 ? `${hms}.${String(d.getMilliseconds()).padStart(3, "0")}` : hms;
  };
  const series = (m: string): number[][] => {
    const s = data[m];
    if (!s) return [[], [], [], []];
    return [s.t.map((t) => t / 1000), s.mean, s.min, s.max];
  };
  const marks = $derived(history.map((e) => ({ x: e.ts / 1000, label: `${schema?.params.find((p) => p.id === e.param_id)?.name ?? e.param_id} ${val(e.prev)}→${val(e.next)}` })));
  const resOf = (m: string) => {
    const s = data[m];
    if (!s) return "";
    const hz = log?.rates_hz[m];
    return s.raw ? `${hz ? `${hz} Hz ` : ""}${tr("every point · points: {n}", { n: s.n.toLocaleString(i18n.lang) })}` : tr("min–max per {d} · zoom in for every point", { d: dur(s.bucket_ms ?? 0) });
  };
  function zoom(x0: number, x1: number) {
    view = [x0 * 1000, x1 * 1000];
  }

  async function stop() {
    try {
      await api("POST", `/longlogs/${enc(id)}/stop`);
      void rec.refresh();
    } catch (e) {
      err = e;
    }
  }
  let confirmDel = $state(false);
  async function del() {
    try {
      await api("DELETE", `/longlogs/${enc(id)}`);
      location.hash = log ? `#/device/${enc(log.device_id)}/captures` : "#/";
    } catch (e) {
      err = e;
    }
  }
  let csvBusy = $state(false);
  async function csv() {
    csvBusy = true;
    try {
      await downloadFile(`/longlogs/${enc(id)}/csv?metrics=${enc(shown.join(","))}`, `${id}.csv`);
    } catch (e) {
      err = e;
    } finally {
      csvBusy = false;
    }
  }
</script>

{#if rec.error && !log}<div class="err">{rec.error}</div>{/if}
{#if log}
  <div class="head">
    <a class="back small" href={`#/device/${enc(log.device_id)}/captures`}>‹ {log.device_id}</a>
    <h1>{log.label ?? tr("Long Log")}</h1>
    <div class="facts mono small">
      <span class:rec={log.status === "recording"}>{#if log.status === "recording"}<span class="dot rec-dot"></span>{/if}{recordStatusLabel(log.status)}</span>
      <span>{dateTime(log.started_at)}</span>
      <span>{clockDur(end - log.started_at)}</span>
      <span>{bytes(log.bytes)}</span>
      {#if log.dropped > 0}<span class="warn-text" title={tr("The size limit was reached, so the oldest {n} points were deleted", { n: log.dropped.toLocaleString(i18n.lang) })}>{tr("Oldest part deleted")}</span>{/if}
    </div>
    <div class="acts">
      {#if log.status === "recording"}<button class="small" onclick={stop}>{tr("Stop")}</button>{/if}
      <button class="small" onclick={csv} disabled={csvBusy || !shown.length}>{csvBusy ? tr("Exporting…") : "CSV"}</button>
      {#if log.status !== "recording"}
        {#if confirmDel}
          <button class="small danger" onclick={del}>{tr("Delete")}</button><button class="small ghost" onclick={() => (confirmDel = false)}>{tr("Cancel")}</button>
        {:else}
          <button class="small ghost" onclick={() => (confirmDel = true)}>{tr("Delete…")}</button>
        {/if}
      {/if}
    </div>
  </div>
  {#if err}<div class="err">{errText(err)}</div>{/if}

  <div class="chips" role="group" aria-label={tr("Values to show")}>
    {#each log.metrics.filter((m) => !empty(m)) as m (m)}
      <button class="chip" class:on={shown.includes(m)} aria-pressed={shown.includes(m)} onclick={(e) => toggle(m, e)} title={tr("⌘/Ctrl+click to show only this")}>{defOf(m).name ?? m}</button>
    {/each}
    {#if log.metrics.some(empty)}
      <span class="none faint small" title={log.metrics.filter(empty).map((m) => defOf(m).name ?? m).join(", ")}>{tr("No data {n}", { n: log.metrics.filter(empty).length })}</span>
    {/if}
  </div>

  <div class="bar small">
    {#if view}
      <button class="small" onclick={() => (view = null)}>{tr("All")}</button>
      <span class="muted mono">{xfmt(range[0])} – {xfmt(range[1])}</span>
    {:else}
      <span class="faint">{tr("Drag to zoom")}</span>
    {/if}
    {#if loading}<span class="faint">{tr("Loading…")}</span>{/if}
  </div>

  {#each shown as m (m)}
    {@const d = defOf(m)}
    <div class="chart">
      <div class="legend small"><span>{d.name ?? m}</span>{#if d.unit}<span class="faint">{d.unit}</span>{/if}<span class="res faint mono">{resOf(m)}</span></div>
      <Chart minimal band colors={["var(--s1)"]} labels={[d.name ?? m]} data={series(m)} {marks} height={shown.length === 1 ? 320 : 180} xRange={range} {xfmt} onselect={zoom}
        fmt={(v) => `${num(v, 4)}${d.unit ? ` ${d.unit}` : ""}`} summary={`${d.name ?? m}: ${resOf(m)}`} />
    </div>
  {:else}
    <p class="muted small">{tr("Pick values above.")}</p>
  {/each}
{/if}

<style>
  .head { display: grid; gap: var(--sp-2); margin-bottom: 18px; }
  .head h1 { margin: 0; }
  .back { color: var(--muted); }
  .facts { display: flex; flex-wrap: wrap; gap: var(--sp-4); color: var(--muted); }
  .facts .rec { color: var(--text); }
  .rec-dot { background: var(--bad, #e5484d); animation: p 1.2s ease-in-out infinite; }
  @keyframes p { 50% { opacity: 0.3; } }
  .acts { display: flex; gap: var(--sp-2); flex-wrap: wrap; }
  .chips { display: flex; flex-wrap: wrap; gap: var(--sp-2); margin-bottom: 12px; }
  .chip { border-radius: var(--r-full); padding: 4px 12px; font-size: var(--fs-sm); color: var(--muted); background: transparent; }
  .none { align-self: center; margin-left: 4px; cursor: default; }
  .chip.on { background: var(--accent-strong); color: var(--on-accent); }
  .bar { display: flex; align-items: center; gap: var(--sp-3); min-height: 30px; margin-bottom: 6px; }
  .chart { margin-bottom: 14px; }
  .legend { display: flex; gap: var(--sp-2); align-items: baseline; color: var(--muted); margin: 0 0 2px 44px; flex-wrap: wrap; }
  .legend .res { margin-left: auto; font-size: var(--fs-xs); }
  button.danger { background: var(--bad); color: #fff; }
</style>
