<script lang="ts">
  import { tr } from "../lib/i18n.svelte";
  import { enc, get } from "../lib/api.svelte";
  import { poll } from "../lib/poll.svelte";
  import { time } from "../lib/format";
  import type { EventEntry, LogEntry } from "../lib/types";
  import { logLevelLabel } from "../lib/labels";

  let { id }: { id: string } = $props();
  let level = $state("all");
  let filter = $state("");
  const logs = poll(() => get<{ logs: LogEntry[]; events: EventEntry[] }>(`/devices/${enc(id)}/logs?limit=500`), 1000);
  const shown = $derived(
    (logs.data?.logs ?? [])
      .filter((l) => (level === "all" || l.level === level) && (!filter || l.msg.toLowerCase().includes(filter.toLowerCase())))
      .slice()
      .reverse(),
  );
</script>

<div class="panel">
  <div class="row" style="margin-bottom: 8px">
    <h2 style="margin: 0" title={tr("Newest first, up to 500 (kept in the Hub’s memory)")}>{tr("Logs")}</h2>
    <select bind:value={level} aria-label={tr("Log Level")}>{#each ["all", "debug", "info", "warn", "error"] as l (l)}<option value={l}>{logLevelLabel(l)}</option>{/each}</select>
    <input placeholder={tr("Filter")} bind:value={filter} aria-label={tr("Filter Logs")} />
  </div>
  {#if logs.error}<div class="err">{logs.error}</div>{/if}
  <div class="log mono">
    {#each shown as l (l.seq + ":" + l.hub_ms)}
      <div class={`lv-${l.level}`}><span class="muted">{time(l.hub_ms)}</span> <b>{l.level.padEnd(5)}</b> {l.msg}</div>
    {:else}<div class="muted">{tr("No logs.")}</div>{/each}
  </div>
</div>
<div class="panel">
  <h2>{tr("Events")}</h2>
  <div class="log mono">
    {#each (logs.data?.events ?? []).slice().reverse() as e (e.seq + ":" + e.hub_ms)}
      <div><span class="muted">{time(e.hub_ms)}</span> <b>{e.name}</b> {e.data ? JSON.stringify(e.data) : ""}</div>
    {:else}<div class="muted">{tr("No events.")}</div>{/each}
  </div>
</div>

<style>
  .log { max-height: 420px; overflow: auto; white-space: pre-wrap; font-size: var(--fs-sm); }
  .log div { padding: 1px 0; border-bottom: 1px solid var(--line); }
  .lv-warn b { color: var(--warn); }
  .lv-error b { color: var(--bad); }
  .lv-debug { color: var(--muted); }
</style>
