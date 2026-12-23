<script lang="ts">
  import { tr } from "../lib/i18n.svelte";
  import { dateTime, dur } from "../lib/format";
  import type { Capture } from "../lib/types";

  interface Props {
    captures: Capture[];
    selectable?: boolean;
    selected?: string[];
    onstop?: (id: string) => void;
  }
  let { captures, selectable = false, selected = $bindable([]), onstop }: Props = $props();
  const toggle = (id: string) => (selected = selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id].slice(-2));
  const loss = (c: Capture) => {
    const m = c.meta as { missing_batches?: number; device_dropped?: number; reboots?: number };
    return { lost: (m.missing_batches ?? 0) + (m.device_dropped ?? 0), reboots: m.reboots ?? 0 };
  };
</script>

<div class="scroll">
<table>
  <thead><tr>{#if selectable}<th></th>{/if}<th>ID</th><th>{tr("Label")}</th><th>{tr("Device")}</th><th>{tr("Status")}</th><th>{tr("Start")}</th><th class="num">{tr("Length")}</th><th>{tr("Quality")}</th><th>{tr("Metrics")}</th><th></th></tr></thead>
  <tbody>
    {#each captures as c (c.id)}
      {@const q = loss(c)}
      <tr>
        {#if selectable}<td><input type="checkbox" aria-label={tr("Select Recording {id}", { id: c.id })} checked={selected.includes(c.id)} onchange={() => toggle(c.id)} /></td>{/if}
        <td><a class="mono" href={`#/capture/${c.id}`}>{c.id}</a></td>
        <td>{c.label ?? ""}</td>
        <td class="mono">{c.device_id}</td>
        <td>
          {#if c.status === "recording"}<span class="badge warn">{tr("Recording")}</span>
          {:else if c.status === "truncated"}<span class="badge bad" title={tr("Ended early, for example because the Hub stopped")}>{tr("Cut short")}</span>
          {:else}<span class="badge ok">{tr("Done")}</span>{/if}
        </td>
        <td class="small">{dateTime(c.started_at)}</td>
        <td class="num">{c.stopped_at ? dur(c.stopped_at - c.started_at) : c.duration_ms ? `≤ ${dur(c.duration_ms)}` : "–"}</td>
        <td class="small">
          {#if q.lost}<span class="badge bad">{tr("Lost {n}", { n: q.lost })}</span>{/if}
          {#if q.reboots}<span class="badge bad">{tr("Reboots {n}", { n: q.reboots })}</span>{/if}
          {#if !q.lost && !q.reboots && c.status !== "recording"}<span class="badge ok">{tr("No loss")}</span>{/if}
        </td>
        <td class="small mono muted">{c.metrics.length > 3 ? `${c.metrics.slice(0, 3).join(", ")} +${c.metrics.length - 3}` : c.metrics.join(", ")}</td>
        <td>{#if c.status === "recording" && onstop}<button class="small" onclick={() => onstop(c.id)}>{tr("Stop")}</button>{/if}</td>
      </tr>
    {:else}
      <tr><td colspan="10" class="muted">{tr("No recordings yet.")}</td></tr>
    {/each}
  </tbody>
</table>
</div>

<style>
  /* phones: the table scrolls inside its own width instead of widening the page */
  .scroll { overflow-x: auto; }
  th { white-space: nowrap; }
</style>
