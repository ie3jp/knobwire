<script lang="ts">
  import { tr } from "../lib/i18n.svelte";
  /** Long logs of one device: start / stop, and the list (each opens the log view). */
  import { api, enc, errText, get } from "../lib/api.svelte";
  import { poll } from "../lib/poll.svelte";
  import { bytes, clockDur, dateTime, dur } from "../lib/format";
  import { recordStatusLabel } from "../lib/labels";
  import type { DeviceSchema, LongLog } from "../lib/types";

  let {
    id,
    schema,
    online,
    compact = false,
    quiet = false,
    open = $bindable(false),
    part = "all",
  }: {
    id: string;
    schema: DeviceSchema;
    online: boolean;
    compact?: boolean;
    /** show nothing while idle: only a running log, or the start form once `open` is set from outside */
    quiet?: boolean;
    open?: boolean;
    /** "start": only the start / running controls; "list": only the list of logs */
    part?: "all" | "start" | "list";
  } = $props();

  const list = poll(() => get<{ logs: LongLog[]; used_bytes: number; max_bytes: number }>(`/longlogs?device=${enc(id)}`), 2000);
  const running = $derived(list.data?.logs.find((l) => l.status === "recording") ?? null);
  let now = $state(Date.now());
  $effect(() => {
    const t = setInterval(() => (now = Date.now()), 1000);
    return () => clearInterval(t);
  });

  const DURS = [
    { ms: 0, label: () => tr("Until Stopped") },
    { ms: 3600_000, label: () => dur(3600_000) },
    { ms: 8 * 3600_000, label: () => dur(8 * 3600_000) },
    { ms: 24 * 3600_000, label: () => dur(24 * 3600_000) },
  ];
  let durMs = $state(0);
  let err = $state<unknown>("");
  /** bytes per hour for all metrics (8 bytes per sample) */
  const perHour = $derived(schema.metrics.reduce((s, m) => s + (m.rate_hz ?? 0) * 8 * 3600, 0));
  const unknownRate = $derived(schema.metrics.some((m) => !m.rate_hz));

  async function start() {
    err = "";
    try {
      await api("POST", `/devices/${enc(id)}/longlogs`, durMs ? { duration_ms: durMs } : {});
      open = false;
      void list.refresh();
    } catch (e) {
      err = e;
    }
  }
  async function stop(lid: string) {
    err = "";
    try {
      await api("POST", `/longlogs/${enc(lid)}/stop`);
      void list.refresh();
    } catch (e) {
      err = e;
    }
  }
  const lenOf = (l: LongLog) => (l.status === "recording" ? now : (l.stopped_at ?? l.last_t ?? l.started_at)) - l.started_at;
</script>

<div class="ll" class:compact>
  {#if part === "list"}
    <!-- the list only -->
  {:else if running}
    <div class="running">
      <span class="dot rec-dot"></span>
      <a class="mono" href={`#/longlog/${enc(running.id)}`}>{tr("Recording {t}", { t: clockDur(now - running.started_at) })}<span class="extra">{" · "}{bytes(running.bytes)}{#if running.ends_at}{" · "}{tr("{t} left", { t: clockDur(running.ends_at - now) })}{/if}</span></a>
      <button class="small" onclick={() => stop(running.id)}>{tr("Stop")}</button>
    </div>
  {:else if open}
    <div class="start">
      <div class="seg" role="radiogroup" aria-label={tr("Length")}>
        {#each DURS as d (d.ms)}<button role="radio" aria-checked={durMs === d.ms} class:on={durMs === d.ms} onclick={() => (durMs = d.ms)}>{d.label()}</button>{/each}
      </div>
      <span class="faint small mono" title={tr("Estimated storage use when every sample of every value is recorded")}>{unknownRate ? "" : tr("≈ {size}/hour", { size: bytes(perHour) })}</span>
      <button class="primary small" onclick={start} disabled={!online}>{tr("Start")}</button>
      <button class="ghost small" onclick={() => (open = false)}>{tr("Cancel")}</button>
      <p class="cap-note small">{tr("When total log storage exceeds {size}, the oldest data is deleted first.", { size: bytes(list.data?.max_bytes ?? 0) })}</p>
    </div>
  {:else if !quiet}
    <button class="small begin" onclick={() => (open = true)} disabled={!online}><span class="dot rec-dot still"></span>{compact ? tr("Long Log") : tr("Start Long Log")}</button>
  {/if}
  {#if err}<div class="err small">{errText(err)}</div>{/if}

  {#if !compact && part !== "start" && list.data?.logs.length}
    <ul class="list">
      {#each list.data.logs as l (l.id)}
        <li>
          <a href={`#/longlog/${enc(l.id)}`}>
            <span class="nm">{l.label ?? dateTime(l.started_at)}</span>
            <span class="mono faint">{clockDur(lenOf(l))}</span>
            <span class="mono faint">{bytes(l.bytes)}</span>
            <span class="st" class:on={l.status === "recording"}>{recordStatusLabel(l.status)}</span>
          </a>
        </li>
      {/each}
    </ul>
    <p class="faint small mono">{bytes(list.data.used_bytes)} / {bytes(list.data.max_bytes)}</p>
  {:else if part === "list" && list.data}
    <p class="muted small">{tr("No long logs yet.")}</p>
  {/if}
</div>

<style>
  .ll { display: grid; gap: var(--sp-2); }
  .begin { justify-self: start; }
  .ll.compact { display: flex; align-items: center; gap: var(--sp-2); }
  .running, .start { display: flex; align-items: center; gap: var(--sp-3); flex-wrap: wrap; }
  .running a { color: var(--text); }
  .compact .running { flex-wrap: nowrap; white-space: nowrap; gap: var(--sp-2); }
  @media (max-width: 600px) { .compact .extra { display: none; } }
  .cap-note { flex-basis: 100%; margin: 0; color: var(--warn-text); }
  .rec-dot { background: var(--bad); animation: p 1.2s ease-in-out infinite; }
  .rec-dot.still { animation: none; }
  @keyframes p { 50% { opacity: 0.3; } }
  .seg { display: inline-flex; gap: 2px; padding: 2px; border-radius: var(--r-md); background: var(--fill); }
  .seg button { border: 0; border-radius: var(--r-sm); background: transparent; color: var(--muted); padding: 4px 10px; font-size: var(--fs-sm); }
  .seg button.on { background: var(--panel); color: var(--text); }
  .list { list-style: none; margin: 4px 0 0; padding: 0; display: grid; gap: var(--sp-2); }
  .list a { display: grid; grid-template-columns: 1fr auto auto auto; gap: var(--sp-4); align-items: center; padding: 10px 14px; border-radius: var(--r-md); background: var(--panel2); color: var(--text); }
  .list a:hover { text-decoration: none; background: var(--fill-hover); }
  .nm { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .st { font-size: var(--fs-sm); color: var(--muted); white-space: nowrap; }
  .st.on { color: var(--text); font-weight: 600; }
  @media (max-width: 600px) { .list a { grid-template-columns: 1fr auto auto; } .list a > :nth-child(3) { display: none; } }
</style>
