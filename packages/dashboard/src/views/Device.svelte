<script lang="ts">
  import { tr } from "../lib/i18n.svelte";
  import { enc, errText, get } from "../lib/api.svelte";
  import { poll } from "../lib/poll.svelte";
  import { ago, num, val } from "../lib/format";
  import type { DeviceDetail, DeviceSchema } from "../lib/types";
  import UsbButton from "../components/UsbButton.svelte";
  import Live from "./Live.svelte";
  import Labels from "./Labels.svelte";
  import Tune from "./Tune.svelte";
  import Actions from "./Actions.svelte";
  import Logs from "./Logs.svelte";
  import DeviceCaptures from "./DeviceCaptures.svelte";

  let { id, tab }: { id: string; tab: string } = $props();

  const detail = poll(() => get<DeviceDetail>(`/devices/${enc(id)}`), 2000);
  let schema = $state<DeviceSchema | null>(null);
  let schemaErr = $state<unknown>("");
  let schemaHash = ""; // hash of the schema we hold; set only after it loaded, so a failed load is retried
  const loadSchema = (h: string) =>
    get<{ schema: DeviceSchema }>(`/devices/${enc(id)}/schema`)
      .then((r) => ((schema = r.schema), (schemaHash = h), (schemaErr = "")))
      .catch((e) => (schemaErr = e));
  /** after a rename: same schema version, new display names */
  const reloadSchema = () => void loadSchema(schemaHash);
  $effect(() => {
    const h = detail.data?.schema_hash ?? "";
    if (h === schemaHash && schema) return;
    void loadSchema(h);
  });

  // three places: tune (every time), records (keep data to look at later), device (when something is off)
  const tabs = [
    ["tune", () => tr("Tune")],
    ["captures", () => tr("Records")],
    ["device", () => tr("Device")],
  ] as const;
  /** older links (#/device/x/logs …) land on the tab that now holds them */
  const OLD: Record<string, string> = { params: "tune", actions: "tune", logs: "device", info: "device" };
  const cur = $derived(OLD[tab] ?? tab);
  let actOpen = $state(false);
  const t = $derived(detail.data?.telemetry);
  // data loss: a quiet count; it turns to the warning colour only while it is still growing (last 60 s)
  const lost = $derived(t ? t.missing_batches + t.device_dropped : 0);
  let lossSeen: { n: number; at: number } | null = null;
  let lossGrewAt = $state(0);
  let nowMs = $state(Date.now());
  $effect(() => {
    if (lossSeen && lost > lossSeen.n) lossGrewAt = Date.now();
    lossSeen = { n: lost, at: Date.now() };
  });
  $effect(() => {
    const i = setInterval(() => (nowMs = Date.now()), 5000);
    return () => clearInterval(i);
  });
  const lossGrowing = $derived(lossGrewAt > 0 && nowMs - lossGrewAt < 60_000);
</script>

<div class="title">
  <h1>{detail.data?.name ?? id}</h1>
  {#if detail.data}
    <span class="state" class:on={detail.data.online} title={`fw ${detail.data.fw ?? "–"} · ${detail.data.board ?? "–"} · sdk ${detail.data.sdk ?? "–"}`}>
      <span class="dot" class:on={detail.data.online}></span>{detail.data.online ? tr("Connected") : `${tr("Offline")} · ${ago(detail.data.last_seen)}`}
    </span>
    {#if t && (t.missing_batches > 0 || t.device_dropped > 0)}
      <a class="loss" class:grow={lossGrowing} href={`#/device/${enc(id)}/device`} title={`${tr("Batches that never arrived: {b}. Samples the device dropped because it could not send them: {d} (totals since it connected).", { b: t.missing_batches, d: t.device_dropped })} ${lossGrowing ? tr("Rising in the last minute.") : tr("Not rising now.")} ${tr("Details are on the Device tab.")}`}>{lossGrowing ? tr("Loss rising") : tr("Lost")} {lost}</a>
    {/if}
    {#if schema}
      <span class="grow"></span>
      {#if window.knobwireUsb}<UsbButton usb={window.knobwireUsb} {id} online={detail.data.online} />{/if}
      <details class="acts" bind:open={actOpen}>
        <summary class="btn small">{tr("Commands")}</summary>
        <div class="pop"><Actions {id} {schema} online={!!detail.data?.online} compact /></div>
      </details>
    {/if}
  {/if}
</div>
{#if detail.error}<div class="err">{detail.error}</div>{/if}
{#if schemaErr && !schema}<div class="err">{tr("Schema")}: {errText(schemaErr)}</div>{/if}

<div class="tabs">
  {#each tabs as [k, label] (k)}<a href={`#/device/${enc(id)}/${k}`} class:active={cur === k}>{label()}</a>{/each}
</div>

{#if schema}
  {#if cur === "captures"}
    <DeviceCaptures {id} {schema} online={!!detail.data?.online} />
  {:else if tab === "live"}
    <Live {id} {schema} />
  {:else if cur === "device"}
    <div class="split">
      <aside class="pane" aria-label={tr("Device")}>
        <h2>{tr("Status")}</h2>
        <dl class="st">
          <dt>{tr("Received")}</dt><dd>{t ? tr("Batches {b} · samples {s}", { b: t.batches, s: t.samples }) : "–"}</dd>
          {#if t}<dt>{tr("Lost")}</dt><dd>{tr("Batches {b} · dropped {d} · out of order {o}", { b: t.missing_batches, d: t.device_dropped, o: t.out_of_order })}</dd>{/if}
          <dt>{tr("Firmware")}</dt><dd class="mono">{detail.data?.fw ?? "–"}</dd>
          <dt>{tr("Board")}</dt><dd class="mono">{detail.data?.board ?? "–"}</dd>
          <dt>SDK</dt><dd class="mono">{detail.data?.sdk ?? "–"}</dd>
          {#if t}<dt>{tr("Boot")}</dt><dd><span class="mono">{detail.data?.boot_id ?? "–"}</span> · {tr("boots: {n}", { n: t.boots_seen })}</dd>{/if}
          {#each Object.entries(detail.data?.states ?? {}) as [k, v] (k)}<dt>{k}</dt><dd class="mono">{val(v)}</dd>{/each}
        </dl>
        <a class="small" href={`#/device/${enc(id)}/live`}>{tr("See All Values Live")}</a>
        <h2 id="names">{tr("Display Names")}</h2>
        <Labels {id} {schema} onchange={reloadSchema} narrow />
      </aside>
      <div class="main"><Logs {id} /></div>
    </div>
  {:else}
    <Tune {id} {schema} online={!!detail.data?.online} onrenamed={reloadSchema} />
  {/if}
{:else if !schemaErr}
  <p class="muted">{tr("Loading…")}</p>
{/if}

<style>
  .loss { font-size: var(--fs-sm); color: var(--faint); text-decoration: none; }
  .loss.grow { color: var(--warn-text); }
  .loss:hover { text-decoration: underline; }
  #names { scroll-margin-top: 72px; }
  .st { display: grid; gap: 2px; margin: 0 0 var(--sp-3); font-size: var(--fs-sm); }
  .st dt { color: var(--faint); margin-top: var(--sp-2); }
  .st dt:first-child { margin-top: 0; }
  .st dd { margin: 0; overflow-wrap: anywhere; }
  .main { min-width: 0; }
  .title { display: flex; align-items: baseline; gap: var(--sp-4); margin-bottom: var(--sp-4); }
  .grow { flex: 1; }
  .acts { position: relative; align-self: center; }
  .pop { position: absolute; right: 0; top: calc(100% + 4px); z-index: 25; width: min(380px, calc(100vw - 32px)); max-height: 75vh; overflow: auto; padding: var(--sp-2); background: var(--panel); border-radius: var(--r-lg); box-shadow: var(--shadow-pop); }
  .title h1 { margin: 0; }
  .title :global(button) { align-self: center; }
  .state { font-size: var(--fs-sm); color: var(--muted); white-space: nowrap; }
  /* phones: the name on its own line, so neither it nor the buttons wrap */
  @media (max-width: 600px) {
    .title { flex-wrap: wrap; row-gap: var(--sp-2); align-items: center; }
    .title h1 { flex: 1 0 100%; min-width: 0; overflow-wrap: anywhere; }
  }
</style>
