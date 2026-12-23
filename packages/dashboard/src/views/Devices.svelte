<script lang="ts">
  import { tr } from "../lib/i18n.svelte";
  import { get } from "../lib/api.svelte";
  import { poll } from "../lib/poll.svelte";
  import DeviceRow from "../components/DeviceRow.svelte";
  import type { DeviceSummary } from "../lib/types";
  import type {} from "../lib/usb";

  const usb = !!window.knobwireUsb;
  const devices = poll(() => get<{ devices: DeviceSummary[] }>("/devices").then((r) => r.devices), 2000);
</script>

<h1>{tr("Devices")}</h1>
{#if usb}<p class="lead muted">{tr("Change values on a running device from this page and compare its readings before and after.")}</p>{/if}
{#if devices.error}<div class="err">{devices.error}</div>{/if}
{#if devices.data && devices.data.length === 0}
  <div class="panel empty">
    <p>{tr("No devices yet.")}</p>
    <a class="btn primary" href="#/setup">{tr("Add Device")}</a>
    <a class="sample" href="#/sample">{tr("Sample Code")}</a>
  </div>
{:else if devices.data}
  <ul class="list">
    {#each [...devices.data].sort((a, b) => Number(b.online) - Number(a.online)) as d (d.id)}
      <li><DeviceRow {d} /></li>
    {/each}
  </ul>
  <p class="small links">{#if usb}<a class="btn" href="#/setup">{tr("Connect Your Device by USB")}</a>{:else}<a href="#/setup">{tr("+ Add Device")}</a><a href="#/sample">{tr("Sample Code")}</a>{/if}</p>
{:else}
  <p class="muted">{tr("Loading…")}</p>
{/if}

<style>
  .list { list-style: none; padding: 0; margin: 0 0 14px; display: grid; gap: var(--sp-2); max-width: 720px; }
  .lead { margin: 0 0 var(--sp-5); line-height: 1.7; }
  .empty { max-width: 720px; }
  .empty p { margin: 0 0 12px; }
  .btn { display: inline-block; padding: 8px 16px; border-radius: var(--r-md); }
  .btn.primary { background: var(--accent-strong); color: #fff; }
  .btn:hover { text-decoration: none; }
  .sample { margin-left: var(--sp-4); }
  .links { display: flex; align-items: center; gap: var(--sp-4); }
</style>
