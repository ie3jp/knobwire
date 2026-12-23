<script lang="ts">
  import { tr } from "../lib/i18n.svelte";
  /** One device: name, online state, connect. Nothing else (details live on the device page). */
  import type { DeviceSummary } from "../lib/types";
  let { d }: { d: Pick<DeviceSummary, "id" | "name" | "online"> } = $props();
  /** the static site keeps the records of devices that are not plugged in, so their page stays reachable */
  const usb = !!window.knobwireUsb;
  const href = $derived(`#/device/${encodeURIComponent(d.id)}/tune`);
</script>

<div class="row">
  <b class="nm" title={d.id}>{#if usb && !d.online}<a {href}>{d.name ?? d.id}</a>{:else}{d.name ?? d.id}{/if}</b>
  <span class="st" class:on={d.online}><span class="dot" class:on={d.online}></span>{d.online ? tr("Online") : tr("Offline")}</span>
  {#if d.online}
    <a class="connect" {href}>{tr("Connect")}</a>
  {:else}
    <span class="connect off" aria-disabled="true">{tr("Connect")}</span>
  {/if}
</div>

<style>
  .row { display: flex; align-items: center; gap: var(--sp-4); padding: 12px 12px 12px 18px; background: var(--panel2); border-radius: var(--radius); background: var(--panel); }
  .nm { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .nm a { color: inherit; }
  .st { flex: none; font-size: var(--fs-md); color: var(--muted); white-space: nowrap; }
  .st.on { color: var(--text); }
  .connect { flex: none; display: inline-flex; align-items: center; justify-content: center; min-width: 72px; min-height: 40px; padding: 0 16px; border-radius: var(--r-md); background: var(--accent-strong); color: var(--on-accent); font-weight: 500; white-space: nowrap; }
  .connect:hover { text-decoration: none; background: var(--accent-hover); }
  .connect.off { background: var(--panel2); color: var(--faint); cursor: default; }
</style>
