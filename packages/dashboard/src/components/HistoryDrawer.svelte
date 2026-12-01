<script lang="ts">
  import { i18n, tr } from "../lib/i18n.svelte";
  /**
   * Change history, opened from the tuning screen. One entry = one Apply (params sent together
   * share one Hub timestamp). Each entry can be shown on the charts or put back as one change.
   */
  import { enc, get } from "../lib/api.svelte";
  import { poll } from "../lib/poll.svelte";
  import { num, val } from "../lib/format";
  import { compareStats, whoLabel } from "../lib/tuning";
  import type { HistoryEntry, MetricDef, ParamDef, Scalar } from "../lib/types";

  let {
    id,
    params,
    metrics,
    busy = false,
    online,
    onjump,
    onrevert,
    onclose,
  }: {
    id: string;
    params: ParamDef[];
    /** the metrics shown on the charts: their before/after numbers are listed per entry */
    metrics: MetricDef[];
    busy?: boolean;
    online: boolean;
    onjump: (ts: number) => void;
    onrevert: (values: Record<string, Scalar>) => void;
    onclose: () => void;
  } = $props();

  const hist = poll(() => get<{ history: HistoryEntry[] }>(`/devices/${enc(id)}/history?limit=80`).then((r) => r.history), 3000);
  const pname = (pid: string) => params.find((p) => p.id === pid)?.name ?? pid;
  const mlabel = (m: MetricDef) => m.name ?? m.id;

  type Group = { ts: number; who: string; items: HistoryEntry[]; failed: boolean; saved: boolean };
  const groups = $derived.by(() => {
    const by = new Map<number, Group>();
    for (const e of hist.data ?? []) {
      if (e.op !== "persist" && e.prev === e.next && e.ok) continue;
      let g = by.get(e.ts);
      if (!g) by.set(e.ts, (g = { ts: e.ts, who: whoLabel(e.via, e.actor), items: [], failed: false, saved: false }));
      if (e.op === "persist") g.saved = true;
      else g.items.push(e);
      if (!e.ok) g.failed = true;
    }
    return [...by.values()].filter((g) => g.items.length || g.saved).sort((a, b) => b.ts - a.ts);
  });
  const back = (g: Group) => Object.fromEntries(g.items.filter((e) => e.ok && e.op !== "persist" && e.prev !== null).map((e) => [e.param_id, e.prev as Scalar]));
  const clock = (ms: number) => new Date(ms).toLocaleTimeString(i18n.lang, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  const day = (ms: number) => new Date(ms).toLocaleDateString(i18n.lang, { month: "numeric", day: "numeric" });
  const today = new Date().toDateString();
  const pct = (x: number) => `${Math.round(Math.abs(x) * 100)}%`;
  const signed = (x: number, u: string) => `${x > 0 ? "+" : x < 0 ? "−" : "±"}${num(Math.abs(x), 2)}${u}`;
  function effectOf(g: Group, m: MetricDef) {
    const fx = g.items.find((e) => e.effect)?.effect;
    if (!fx) return null;
    if (fx.status === "pending") return tr("Measuring");
    const x = fx.metrics[m.id];
    if (!x?.before || !x.after) return null;
    const d = compareStats(x.before, x.after);
    if (!d) return null;
    const sd = d.stdClear && d.stdChange !== null ? `${d.stdChange < 0 ? "↓" : "↑"}${pct(d.stdChange)}` : "≈";
    const mn = d.meanClear ? signed(d.meanShift, m.unit ? ` ${m.unit}` : "") : "≈";
    return tr("Spread {sd}  Mean {mn}", { sd, mn });
  }
  function key(e: KeyboardEvent) {
    if (e.key === "Escape") onclose();
  }
</script>

<svelte:window onkeydown={key} />

<aside class="drawer" aria-label={tr("Change History")}>
  <div class="head">
    <h2 class="grp">{tr("Change History")}</h2>
    <span class="grow"></span>
    <button class="small" onclick={onclose} title="Esc">{tr("Close")}</button>
  </div>
  {#if hist.error}<div class="err small">{hist.error}</div>{/if}
  <ol class="list">
    {#each groups as g (g.ts)}
      <li>
        <div class="when">
          <span class="mono">{new Date(g.ts).toDateString() === today ? "" : `${day(g.ts)} `}{clock(g.ts)}</span>
          <span class="faint">{g.who}</span>
          {#if g.failed}<span class="bad">{tr("Failed")}</span>{/if}
        </div>
        {#each g.items as e (e.id)}
          <div class="chg"><span class="nm">{pname(e.param_id)}</span><span class="mono">{val(e.prev)} → {val(e.next)}</span></div>
        {/each}
        {#if g.saved}<div class="chg faint">{tr("Saved to device")}</div>{/if}
        {#each metrics as m (m.id)}
          {@const fx = effectOf(g, m)}
          {#if fx}<div class="fx"><span class="faint">{mlabel(m)}</span><span class="mono">{fx}</span></div>{/if}
        {/each}
        <div class="btns">
          <button class="small" onclick={() => onjump(g.ts)}>{tr("Show on Chart")}</button>
          {#if Object.keys(back(g)).length}
            <button class="small" onclick={() => onrevert(back(g))} disabled={busy || !online}>{tr("Restore Previous Values")}</button>
          {/if}
        </div>
      </li>
    {:else}
      {#if hist.data}<li class="empty muted small">{tr("No changes yet.")}</li>{/if}
    {/each}
  </ol>
</aside>

<style>
  .drawer { position: fixed; top: 0; right: 0; bottom: 0; width: min(380px, 100vw); z-index: 30; display: flex; flex-direction: column; background: var(--panel); box-shadow: var(--shadow-pop); }
  .head { display: flex; align-items: center; gap: var(--sp-2); padding: 18px 20px 10px; }
  .grp { font-size: var(--fs-md); font-weight: 600; margin: 0; }
  .grow { flex: 1; }
  .list { list-style: none; margin: 0; padding: 0 12px 24px; overflow: auto; display: grid; gap: var(--sp-1); align-content: start; }
  li { padding: 12px 10px; border-radius: var(--r-md); }
  li:hover { background: var(--panel3); }
  .when { display: flex; gap: var(--sp-3); align-items: baseline; font-size: var(--fs-sm); margin-bottom: 6px; }
  .bad { color: var(--bad-text); }
  .chg, .fx { display: flex; justify-content: space-between; gap: var(--sp-3); font-size: var(--fs-md); padding: 1px 0; }
  .fx { font-size: var(--fs-sm); }
  .nm { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .btns { display: flex; gap: var(--sp-2); margin-top: 8px; }
  .empty { padding: 12px 10px; }
</style>
