<script lang="ts">
  import { tr } from "../lib/i18n.svelte";
  import { api, enc, errText, get } from "../lib/api.svelte";
  import { poll } from "../lib/poll.svelte";
  import CaptureTable from "../components/CaptureTable.svelte";
  import type { Capture } from "../lib/types";

  const list = poll(() => get<{ captures: Capture[] }>("/captures?limit=200").then((r) => r.captures), 3000);
  let selected = $state<string[]>([]);
  let device = $state("");
  let err = $state<unknown>("");
  const devices = $derived([...new Set((list.data ?? []).map((c) => c.device_id))].sort());
  const shown = $derived((list.data ?? []).filter((c) => !device || c.device_id === device));
  async function stop(cid: string) {
    try {
      await api("POST", `/captures/${enc(cid)}/stop`);
    } catch (e) {
      err = e;
    }
    void list.refresh();
  }
</script>

<h1>{tr("Records")}</h1>
{#if list.data && list.data.length === 0}
  <div class="panel">
    <p class="muted" style="margin:0">{tr("No records yet. Recordings you make on a device appear here.")}</p>
  </div>
{:else}
  <div class="panel">
    <div class="row" style="margin-bottom: 8px">
      {#if devices.length > 1}<select bind:value={device} aria-label={tr("Filter by Device")}><option value="">{tr("All Devices")}</option>{#each devices as d (d)}<option value={d}>{d}</option>{/each}</select>{/if}
      <span class="muted small">{tr("Select two recordings to compare them.")}</span>
      <span class="grow"></span>
      <button class="primary" disabled={selected.length !== 2} onclick={() => (location.hash = `#/compare?a=${selected[0]}&b=${selected[1]}`)}>{tr("Compare")}</button>
    </div>
    {#if list.error || err}<div class="err">{list.error || err}</div>{/if}
    <CaptureTable captures={shown} selectable bind:selected onstop={stop} />
  </div>
{/if}
