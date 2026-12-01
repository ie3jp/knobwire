<script lang="ts">
  import { tr } from "../lib/i18n.svelte";
  import { untrack } from "svelte";
  import { api, enc, errText, get } from "../lib/api.svelte";
  import { poll } from "../lib/poll.svelte";
  import CaptureTable from "../components/CaptureTable.svelte";
  import LongLogs from "../components/LongLogs.svelte";
  import type { Capture, DeviceSchema } from "../lib/types";

  let { id, schema, online }: { id: string; schema: DeviceSchema; online: boolean } = $props();

  const list = poll(() => get<{ captures: Capture[] }>(`/captures?device=${enc(id)}&limit=50`).then((r) => r.captures), 1500);
  let metrics = $state<string[]>(untrack(() => schema.metrics.map((m) => m.id)));
  let seconds = $state(5);
  let label = $state("");
  let err = $state<unknown>("");
  let selected = $state<string[]>([]);

  async function start() {
    err = "";
    try {
      await api("POST", `/devices/${enc(id)}/captures`, { metrics, duration_ms: Math.round(seconds * 1000), label: label || undefined });
      label = "";
      void list.refresh();
    } catch (e) {
      err = e;
    }
  }
  async function stop(cid: string) {
    try {
      await api("POST", `/captures/${enc(cid)}/stop`);
    } catch (e) {
      err = e;
    }
    void list.refresh();
  }
</script>

<div class="split">
  <aside class="pane" aria-label={tr("Record")}>
    <h2>{tr("Short Recordings")}</h2>
    <div class="form">
      <label class="fld">{tr("Length")} <span><input type="number" min="0.1" max="3600" step="0.1" bind:value={seconds} /> {tr("s")}</span></label>
      <label class="fld">{tr("Label")} <input bind:value={label} placeholder={tr("e.g. gain=2.0")} /></label>
      <details class="vals">
        <summary class="small">{tr("Values to Record ({n}/{total})", { n: metrics.length, total: schema.metrics.length })}</summary>
        {#each schema.metrics as m (m.id)}
          <label class="chk"><input type="checkbox" bind:group={metrics} value={m.id} /><span title={m.id}>{m.name ?? m.id}</span></label>
        {/each}
      </details>
      <button class="primary" onclick={start} disabled={!online || metrics.length === 0} title={tr("Saves raw data (not downsampled) together with the parameters and firmware at that time")}>{tr("Record")}</button>
      {#if !online}<div class="note small">{tr("Offline")}</div>{/if}
      {#if err}<div class="err small">{errText(err)}</div>{/if}
    </div>
    <h2>{tr("Long Log")}</h2>
    <LongLogs {id} {schema} {online} part="start" />
  </aside>

  <div class="main">
    <div class="head">
      <h2>{tr("Short Recordings")}</h2>
      <span class="grow"></span>
      <button class="small" disabled={selected.length !== 2} onclick={() => (location.hash = `#/compare?a=${selected[0]}&b=${selected[1]}`)}>{tr("Compare Selected Recordings")}</button>
    </div>
    {#if list.error}<div class="err">{list.error}</div>{/if}
    <CaptureTable captures={list.data ?? []} selectable bind:selected onstop={stop} />
    <h2 class="sec">{tr("Long Logs")}</h2>
    <LongLogs {id} {schema} {online} part="list" />
  </div>
</div>

<style>
  .form { display: grid; gap: var(--sp-3); }
  .fld { display: grid; gap: var(--sp-1); font-size: var(--fs-sm); color: var(--muted); }
  .fld input { width: 100%; }
  .fld span { display: flex; align-items: center; gap: var(--sp-2); color: var(--muted); }
  .fld span input { width: 96px; }
  .vals summary { color: var(--muted); }
  .chk { display: flex; align-items: center; gap: var(--sp-2); font-size: var(--fs-md); padding: 2px 0; }
  .vals[open] summary { margin-bottom: var(--sp-2); }
  .form button.primary { justify-self: start; }
  .main { min-width: 0; }
  .head { display: flex; align-items: center; gap: var(--sp-2); margin-bottom: var(--sp-2); }
  .head h2 { margin: 0; }
</style>
