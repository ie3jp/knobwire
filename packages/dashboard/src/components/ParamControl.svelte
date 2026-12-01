<script lang="ts">
  import { tr } from "../lib/i18n.svelte";
  /**
   * One control per param, chosen only from the schema (type, min/max/step, options, unit):
   * bounded numbers get a slider, short enums a segmented control, bools a switch.
   * The value itself is the text field: click it to type an exact number.
   */
  import type { Snippet } from "svelte";
  import type { ParamDef, Scalar } from "../lib/types";
  import { val } from "../lib/format";
  import { show, type Msg } from "../lib/api.svelte";

  interface Props {
    def: ParamDef;
    /** last value the device confirmed */
    value: Scalar | null;
    /** value while the slider is being dragged */
    draft?: Scalar;
    /** value before the last change, shown as a marker when it differs */
    baseline?: Scalar;
    /** one-row variant: name · wide slider · value field */
    big?: boolean;
    /** list-row variant: name · − value + (no slider); for a panel of all params */
    compact?: boolean;
    /** when given, the "before" marker becomes a button that restores that value */
    onrestore?: () => void;
    disabled?: boolean;
    /** outcome of the last change, shown next to the value (HIG: status where the item is) */
    status?: { kind: "sending" | "applied" | "sent" | "rejected"; text?: Msg } | null;
    onedit: (v: Scalar) => void;
    oncommit: (v: Scalar) => void;
    /** replaces the plain name, e.g. with an in-place rename */
    title?: Snippet;
  }
  let { def, value, draft, baseline, big = false, compact = false, onrestore, disabled = false, status = null, onedit, oncommit, title }: Props = $props();

  const shown = $derived(draft ?? value);
  const isNum = $derived(def.type === "f32" || def.type === "i32");
  const bounded = $derived(isNum && def.min !== undefined && def.max !== undefined && def.max > def.min);
  const step = $derived(def.step ?? (def.type === "i32" ? 1 : bounded ? niceStep((def.max! - def.min!) / 200) : 0.01));
  const decimals = $derived(Math.max(0, Math.min(6, -Math.floor(Math.log10(step) + 1e-9))));
  const pct = (v: Scalar | null | undefined) =>
    typeof v === "number" && bounded ? Math.max(0, Math.min(100, ((v - def.min!) / (def.max! - def.min!)) * 100)) : null;
  const ro = $derived(def.readonly || disabled);
  const label = $derived(def.name ?? def.id);
  const changedFromA = $derived(baseline !== undefined && baseline !== value);
  const hint = $derived(
    [def.desc, def.name ? def.id : "", bounded ? `${fmt(def.min)} – ${fmt(def.max)}${def.unit ?? ""}` : "", def.safety?.note].filter(Boolean).join(" · "),
  );

  function niceStep(raw: number): number {
    const p = 10 ** Math.floor(Math.log10(raw));
    const m = raw / p;
    return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * p;
  }
  function clamp(n: number): number {
    let x = n;
    if (def.min !== undefined) x = Math.max(def.min, x);
    if (def.max !== undefined) x = Math.min(def.max, x);
    return def.type === "i32" ? Math.round(x) : Number(x.toFixed(decimals));
  }
  function fmt(v: Scalar | null | undefined) {
    return typeof v === "number" ? v.toFixed(decimals) : val(v);
  }
  function nudge(dir: number, e?: { shiftKey: boolean }) {
    if (typeof shown !== "number") return;
    const v = clamp(shown + dir * step * (e?.shiftKey ? 10 : 1));
    onedit(v);
    oncommit(v);
  }
  function typed(e: Event & { currentTarget: HTMLInputElement }) {
    const n = Number(e.currentTarget.value);
    if (!Number.isFinite(n)) return void (e.currentTarget.value = fmt(shown));
    const v = clamp(n);
    e.currentTarget.value = fmt(v);
    onedit(v);
    oncommit(v);
  }
</script>

<div class="pc" class:ro={def.readonly} class:big class:compact class:pend={draft !== undefined}>
  <div class="head">
    <span class="name" title={title ? undefined : hint}>{#if title}{@render title()}{:else}{label}{/if}</span>
    {#if def.safety?.confirm}<span class="lock" title={def.safety.note ?? tr("Changes need approval")}>{tr("Approval")}</span>{/if}
    <span class="grow"></span>
    {#if status}
      <span class={`st ${status.kind}`} role="status" title={status.text === undefined ? "" : show(status.text)}>
        {status.kind === "sending" ? tr("Sending…") : status.kind === "applied" ? tr("✓ Applied") : status.kind === "sent" ? tr("Waiting for device confirmation") : tr("✕ Rejected")}
      </span>
    {/if}
    {#if isNum}
      <span class="num">
        {#if (big || compact) && !ro}<button type="button" class="stp" onclick={(e) => nudge(-1, e)} aria-label={tr("Decrease {name} by {step}", { name: label, step: `${fmt(step)}${def.unit ? ` ${def.unit}` : ""}` })} title={tr("−{step} (Shift: ×10)", { step: fmt(step) })}>−</button>{/if}
        <label class="val" class:moved={changedFromA && !big}>
          <input
            class="mono"
            aria-label={tr("Value of {name}", { name: label })}
            value={fmt(shown)}
            disabled={ro}
            onchange={typed}
            onfocus={(e) => e.currentTarget.select()}
            onkeydown={(e) => {
              if (e.key === "ArrowUp" || e.key === "ArrowDown") (e.preventDefault(), nudge(e.key === "ArrowUp" ? 1 : -1, e));
            }}
          />
          {#if def.unit}<span class="unit">{def.unit}</span>{/if}
        </label>
        {#if (big || compact) && !ro}<button type="button" class="stp" onclick={(e) => nudge(1, e)} aria-label={tr("Increase {name} by {step}", { name: label, step: `${fmt(step)}${def.unit ? ` ${def.unit}` : ""}` })} title={tr("+{step} (Shift: ×10)", { step: fmt(step) })}>+</button>{/if}
      </span>
    {:else if def.readonly}
      <span class="mono static">{val(shown)}</span>
    {:else if def.type === "bool"}
      <label class="switch">
        <input type="checkbox" aria-label={label} checked={shown === true} disabled={ro} onchange={(e) => (onedit(e.currentTarget.checked), oncommit(e.currentTarget.checked))} />
        <span class="knob"></span>
      </label>
    {/if}
  </div>

  {#if def.readonly || (compact && (isNum || def.type === "bool"))}
    <!-- value only / stepper and switch sit in the header -->
  {:else if bounded}
    <div class="track">
      <input
        type="range"
        aria-label={label}
        aria-valuetext={`${fmt(shown)}${def.unit ? ` ${def.unit}` : ""}`}
        min={def.min}
        max={def.max}
        {step}
        value={typeof shown === "number" ? shown : def.min}
        disabled={ro}
        style={`--p:${pct(shown) ?? 0}%`}
        oninput={(e) => onedit(clamp(e.currentTarget.valueAsNumber))}
        onchange={(e) => oncommit(clamp(e.currentTarget.valueAsNumber))}
      />
      {#if changedFromA && pct(baseline) !== null}
        <span class="mark" style={`left:${pct(baseline)}%`} title={tr("Before: {v}", { v: fmt(baseline) })}></span>
      {/if}
    </div>
    <div class="ends"><span>{fmt(def.min)}</span>{#if changedFromA}{#if onrestore}<button class="was restore" onclick={onrestore} disabled={ro} title={tr("Go back to {v}", { v: fmt(baseline) })}>↺ {fmt(baseline)}</button>{:else}<span class="was">{tr("Before {v}", { v: fmt(baseline) })}</span>{/if}{/if}<span>{fmt(def.max)}</span></div>
  {:else if def.type === "bool"}
    <!-- switch sits in the header -->
  {:else if def.type === "enum" && (def.options?.length ?? 0) <= 5}
    <div class="seg" role="radiogroup" aria-label={label}>
      {#each def.options ?? [] as o (o)}
        <button role="radio" aria-checked={shown === o} class:on={shown === o} disabled={ro} onclick={() => (onedit(o), oncommit(o))}>{o}</button>
      {/each}
    </div>
  {:else if def.type === "enum"}
    <select aria-label={label} value={shown ?? ""} disabled={ro} onchange={(e) => (onedit(e.currentTarget.value), oncommit(e.currentTarget.value))}>
      {#each def.options ?? [] as o (o)}<option value={o}>{o}</option>{/each}
    </select>
  {:else if def.type === "string"}
    <input type="text" aria-label={label} value={shown ?? ""} disabled={ro} onchange={(e) => (onedit(e.currentTarget.value), oncommit(e.currentTarget.value))} />
  {/if}
</div>

<style>
  .pc { padding: 12px 0 14px; }
  .pc + :global(.pc) { border-top: 1px solid var(--line); }
  .pc.ro { opacity: 0.6; }
  .head { display: flex; align-items: center; gap: var(--sp-2); min-height: 26px; }
  .head + * { margin-top: 8px; }
  .name { font-size: var(--fs-md); cursor: default; }
  .lock { font-size: var(--fs-xs); color: var(--warn); background: var(--warn-bg); border-radius: var(--r-xs); padding: 0 5px; }
  .grow { flex: 1; }
  .val { display: inline-flex; align-items: baseline; gap: var(--sp-1); }
  .val input { width: 72px; text-align: right; background: transparent; border: 1px solid transparent; padding: 2px 4px; font-size: var(--fs-base); font-weight: 600; border-radius: var(--r-sm); }
  .val input:hover:not(:disabled) { background: var(--fill); }
  .val input:focus { background: var(--fill-hover); outline: 2px solid var(--accent); outline-offset: 0; }
  .val.moved input { color: var(--b); }
  .unit { color: var(--faint); font-size: var(--fs-sm); }
  .static { font-size: var(--fs-md); color: var(--muted); }
  .track { position: relative; padding: 4px 0; }
  input[type="range"] { -webkit-appearance: none; appearance: none; width: 100%; height: 4px; border-radius: var(--r-xs); padding: 0; border: 0; margin: 0;
    background: linear-gradient(to right, var(--accent) 0 var(--p), var(--control) var(--p) 100%); cursor: pointer; display: block; }
  input[type="range"]:disabled { cursor: default; opacity: 0.5; }
  input[type="range"]::-webkit-slider-thumb { -webkit-appearance: none; width: 14px; height: 14px; border-radius: 50%; background: #fff; border: 1px solid var(--control); box-shadow: 0 0 0 4px color-mix(in srgb, var(--accent) 25%, transparent); position: relative; z-index: 2; }
  input[type="range"]::-moz-range-thumb { width: 14px; height: 14px; border-radius: 50%; background: #fff; border: 0; }
  .ends { display: flex; justify-content: space-between; margin-top: 4px; font-size: var(--fs-xs); color: var(--faint); font-variant-numeric: tabular-nums; }
  .ends .was { color: var(--a); }
  input[type="range"]:focus-visible { outline: none; }
  input[type="range"]:focus-visible::-webkit-slider-thumb { box-shadow: 0 0 0 3px var(--accent); }
  input[type="range"]:focus-visible::-moz-range-thumb { box-shadow: 0 0 0 3px var(--accent); }
  .st { font-size: var(--fs-xs); white-space: nowrap; }
  .st.sending, .st.sent { color: var(--muted); }
  .st.applied { color: var(--ok); }
  .st.rejected { color: var(--bad); }
  .mark { position: absolute; top: 0; width: 2px; height: 12px; transform: translateX(-1px); border-radius: var(--r-xs); background: var(--a); pointer-events: none; z-index: 1; }
  .seg { display: inline-flex; gap: 2px; padding: 2px; border-radius: var(--r-md); background: var(--fill); flex-wrap: wrap; }
  .seg button { border-radius: var(--r-sm); background: transparent; color: var(--muted); padding: var(--sp-1) var(--sp-3); font-size: var(--fs-sm); font-weight: 400; }
  .seg button.on { background: var(--panel); color: var(--text); }
  .switch { display: inline-flex; cursor: pointer; position: relative; }
  .switch input { position: absolute; opacity: 0; width: 1px; height: 1px; }
  .knob { width: 34px; height: 20px; border-radius: var(--r-full); background: var(--control); position: relative; transition: background 0.15s; }
  .knob::after { content: ""; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: #fff; box-shadow: 0 0 0 1px var(--control); transition: left 0.15s; }
  .switch input:checked + .knob { background: var(--accent-strong); }
  .switch input:checked + .knob::after { left: 16px; }
  .num { display: inline-flex; align-items: center; gap: 2px; }
  .stp { all: unset; cursor: pointer; width: 28px; height: 28px; display: inline-grid; place-items: center; border-radius: var(--r-md); color: var(--muted); font-size: var(--fs-lg); }
  .stp:hover { background: var(--panel2); color: var(--text); }
  .stp:focus-visible { outline: 2px solid var(--accent); }
  .big { padding: 0; display: grid; grid-template-columns: auto auto minmax(160px, 300px) 1fr; column-gap: var(--sp-5); align-items: center; justify-content: start; }
  .big .head { display: contents; }
  .big .head .grow, .big .lock, .big .st { display: none; }
  .big .name { grid-column: 1; grid-row: 1; font-size: var(--fs-base); font-weight: 600; }
  .big .head + * { margin-top: 0; }
  .big .num, .big .switch, .big .static { grid-column: 2; grid-row: 1; }
  .big .track { grid-column: 3; grid-row: 1; }
  .big .seg, .big select, .big > input[type="text"] { grid-column: 2 / -1; grid-row: 1; justify-self: start; }
  .big .val input { font-size: var(--fs-lg); width: 5ch; }
  .big .ends { grid-column: 3; grid-row: 2; }
  .big input[type="range"] { height: 6px; border-radius: var(--r-xs); }
  .big input[type="range"]::-webkit-slider-thumb { width: 20px; height: 20px; }
  .big input[type="range"]::-moz-range-thumb { width: 20px; height: 20px; }
  .big .mark { top: -3px; height: 18px; }
  .compact { padding: 4px 0; }
  .compact + :global(.pc) { border-top: 0; }
  .compact .head { min-height: 36px; }
  .compact .name { flex: 1; min-width: 0; color: var(--muted); line-height: 1.3; }
  .compact.pend .name { color: var(--text); }
  .compact .grow { display: none; }
  .compact .val input { width: 6ch; font-size: var(--fs-base); }
  .compact .unit { display: inline-block; width: 3.2ch; }
  .compact.pend .val input { color: var(--b); }
  .compact .stp { width: 26px; height: 26px; font-size: var(--fs-base); }
  .compact .seg, .compact select, .compact > input[type="text"] { margin: 0 0 6px; }
  .compact .seg { flex-wrap: nowrap; }
  .compact .seg button { padding: var(--sp-1) var(--sp-2); }
  .compact .head + * { margin-top: 0; }
  .restore { border: 0; background: none; padding: 0 4px; font: inherit; color: var(--a); cursor: pointer; border-radius: var(--r-xs); }
  .restore:hover:not(:disabled) { text-decoration: underline; }
  .big .seg button { padding: var(--sp-2) var(--sp-4); font-size: var(--fs-base); }
  .switch input:focus-visible + .knob { outline: 2px solid var(--accent); outline-offset: 2px; }
</style>
