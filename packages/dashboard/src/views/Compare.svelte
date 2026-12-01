<script lang="ts">
  import { i18n, listOf, tr } from "../lib/i18n.svelte";
  import uPlot from "uplot";
  import { api, enc, errText, get, show, type Msg } from "../lib/api.svelte";
  import { statLabel } from "../lib/labels";
  import { route } from "../lib/router.svelte";
  import { num, time, val } from "../lib/format";
  import { diffToRestore } from "../lib/tuning";
  import Chart from "../components/Chart.svelte";
  import ApprovalNote from "../components/ApprovalNote.svelte";
  import type { Capture, CaptureSeries, Comparison, DeviceSchema, MetricDef, ParamDef, Scalar } from "../lib/types";

  const a = $derived(route.query.get("a") ?? "");
  const b = $derived(route.query.get("b") ?? "");

  let all = $state<Capture[]>([]);
  let cmp = $state<Comparison | null>(null);
  let overlay = $state<Record<string, (number | null)[][]>>({});
  let schema = $state<DeviceSchema | null>(null);
  let err = $state<unknown>("");
  let selA = $state("");
  let selB = $state("");
  let open = $state<string | null>(null);

  $effect(() => {
    get<{ captures: Capture[] }>("/captures?limit=200")
      .then((r) => (all = r.captures.filter((c) => c.status !== "recording")))
      .catch((e) => (err = e));
  });

  let gen = 0; // newest selection wins: answers for an older A/B pair are dropped
  $effect(() => {
    const my = ++gen;
    selA = a;
    selB = b;
    cmp = null;
    overlay = {};
    if (!a || !b) return;
    err = "";
    (async () => {
      try {
        const [ia, ib] = [a, b];
        const c = await get<Comparison>(`/captures/compare?a=${enc(ia)}&b=${enc(ib)}`);
        if (my !== gen) return;
        cmp = c;
        open = ranked(c).find((r) => !r.few)?.m ?? null;
        get<{ schema: DeviceSchema }>(`/devices/${enc(c.a.device_id)}/schema`).then((r) => my === gen && (schema = r.schema)).catch(() => my === gen && (schema = null));
        const [sa, sb] = await Promise.all([ia, ib].map((id) => get<{ series: Record<string, CaptureSeries> }>(`/captures/${enc(id)}/series?max_points=1500`)));
        const next: Record<string, (number | null)[][]> = {};
        for (const m of Object.keys(c.metrics)) {
          const A = sa!.series[m];
          const B = sb!.series[m];
          if (!A || !B) continue;
          const rel = (s: CaptureSeries) => s.t_dev_us.map((t) => (t - (s.t_dev_us[0] ?? 0)) / 1e6);
          next[m] = uPlot.join([
            [rel(A), A.v],
            [rel(B), B.v],
          ]) as (number | null)[][];
        }
        if (my !== gen) return;
        overlay = next;
      } catch (e) {
        if (my === gen) err = e;
      }
    })();
  });

  // --- what changed most: noise (σ ratio) and level (mean shift in units of A's σ) -------
  type Stat = { a: number | null; b: number | null; delta: number | null; ratio: number | null };
  type Row = { m: string; std: Stat; mean: Stat; shift: number | null; score: number; few: boolean; empty: boolean };
  const none: Stat = { a: null, b: null, delta: null, ratio: null };
  function ranked(c: Comparison): Row[] {
    return Object.entries(c.metrics)
      .map(([m, f]) => {
        const std = f.std ?? none;
        const mean = f.mean ?? none;
        const shift = mean.delta !== null && std.a ? mean.delta / std.a : null;
        const sStd = std.ratio && std.ratio > 0 ? Math.abs(Math.log(std.ratio)) : 0;
        const cnt = f.count ?? none;
        // statistics of a handful of points (e.g. a 1 Hz diagnostic) don't rank as "changed"
        const few = (cnt.a ?? 0) < MIN_N || (cnt.b ?? 0) < MIN_N;
        const empty = !cnt.a && !cnt.b;
        return { m, std, mean, shift, score: sStd + Math.min(3, Math.abs(shift ?? 0) / 4), few, empty };
      })
      .sort((x, y) => y.score - x.score);
  }
  const MIN_N = 20;
  const rows = $derived(cmp ? ranked(cmp) : []);
  const top = $derived(rows.filter((r) => !r.few && r.score > 0.05).slice(0, 4));
  const filled = $derived(rows.filter((r) => !r.empty));
  const emptyRows = $derived(rows.filter((r) => r.empty));
  const mdef = (m: string): MetricDef | undefined => schema?.metrics.find((x) => x.id === m);
  const pct = (r: number | null) => (r === null || !Number.isFinite(r) ? null : (r - 1) * 100);
  const pctText = (r: number | null) => {
    const p = pct(r);
    return p === null ? "–" : `${p > 0 ? "+" : ""}${Math.abs(p) >= 100 ? p.toFixed(0) : p.toFixed(0)}%`;
  };
  const barW = (r: number | null) => (r && r > 0 ? Math.min(50, (Math.abs(Math.log2(r)) / 2) * 50) : 0);

  // --- decide --------------------------------------------------------------------------
  let busy = $state(false);
  /** The Hub sends these warnings in English; show them in the chosen language. */
  function warning(w: string): string {
    let m: RegExpMatchArray | null;
    if (w === "captures are from different devices") return tr("The recordings are from different devices.");
    if (w === "schema differs") return tr("The devices’ lists of values and settings differ.");
    if ((m = w.match(/^firmware differs \((.*) vs (.*)\)$/))) return tr("The firmware differs ({a} vs {b}).", { a: m[1]!, b: m[2]! });
    if ((m = w.match(/^capture (\S+) has data loss \(missing_batches=(\d+), device_dropped=(\d+)\)$/)))
      return tr("Recording {id} has data loss ({b} batches missing, {d} samples dropped on the device).", { id: m[1]!, b: m[2]!, d: m[3]! });
    if ((m = w.match(/^device rebooted during capture (\S+)$/))) return tr("The device rebooted during recording {id}.", { id: m[1]! });
    if ((m = w.match(/^params changed during capture (\S+) \((.*)\); its param snapshot is from the start only$/)))
      return tr("Parameters changed during recording {id} ({params}). The saved parameters are the values at the start.", { id: m[1]!, params: m[2]! });
    return w;
  }
  // the outcome is worded when shown (show), so it follows a language switch
  let msg = $state<{ kind: "ok" | "err"; text: Msg } | null>(null);
  let approval = $state<{ id: string; kind: string; target: string } | null>(null);
  const sameDevice = $derived(!!cmp && cmp.a.device_id === cmp.b.device_id);
  const changes = $derived(cmp ? Object.entries(cmp.param_changes) : []);
  const params = async (dev: string) => (await get<{ params: (ParamDef & { value: Scalar | null })[] }>(`/devices/${enc(dev)}/params`)).params;

  async function run(f: () => Promise<() => string>) {
    busy = true;
    msg = null;
    approval = null;
    try {
      msg = { kind: "ok", text: await f() };
    } catch (e) {
      msg = { kind: "err", text: e };
    } finally {
      busy = false;
    }
  }
  /** Put the device on a capture's params (RAM). Returns false if an approval is pending. */
  async function setTo(cap: Capture): Promise<boolean> {
    const values = diffToRestore(await params(cap.device_id), cap.params);
    if (!Object.keys(values).length) return true;
    const r = await api<{ approval?: { id: string; kind: string; target: string } }>("PUT", `/devices/${enc(cap.device_id)}/params`, { values });
    if (r.data.approval) approval = r.data.approval;
    return !r.data.approval;
  }
  const backToA = () =>
    run(async () => {
      if (!(await setTo(cmp!.a))) return () => tr("Waiting for approval");
      return () => tr("Back to A’s settings (not saved on the device)");
    });
  const adoptB = () =>
    run(async () => {
      const c = cmp!;
      if (!(await setTo(c.b))) return () => tr("Waiting for approval");
      const defs = await params(c.b.device_id);
      const saved: string[] = [];
      const notPersistable: string[] = [];
      // Save every setting of B, not only those that differ from A: a param that setTo() put back
      // to B's value must be saved too, or it returns to the old saved value after a reboot.
      for (const [pid, v] of Object.entries(c.b.params)) {
        const def = defs.find((d) => d.id === pid);
        if (!def || def.readonly) continue;
        if (!def.persist) {
          if (changes.some(([p]) => p === pid)) notPersistable.push(pid);
          continue;
        }
        const r = await api<{ approval?: { id: string; kind: string; target: string } }>("POST", `/devices/${enc(c.b.device_id)}/params/${enc(pid)}/persist`, { expect: v });
        if (r.data.approval) approval = r.data.approval;
        else saved.push(pid);
      }
      if (!saved.length && notPersistable.length) return () => tr("Switched to B’s settings. The device can’t save {params}, so they revert after a reboot.", { params: listOf(notPersistable) });
      return notPersistable.length ? () => tr("Kept B and saved it ({params} can’t be saved).", { params: listOf(notPersistable) }) : () => tr("Kept B and saved it.");
    });

  const label = (c: Capture) => `${c.label ?? c.id.slice(0, 8)} · ${c.device_id} · ${new Date(c.started_at).toLocaleTimeString(i18n.lang)}`;
  /** session labels start with "A " / "B "; the tag already says that */
  const strip = (l: string | null) => (l ?? "").replace(/^[AB]\s+/, "");
  const fields = ["mean", "std", "min", "max", "p05", "p95"];
</script>

<a class="back small" href="#/captures">← {tr("Records")}</a>
<h1>{tr("Comparison")}</h1>
{#if err}<div class="err">{errText(err)}</div>{/if}

{#if cmp}
  <!-- the decision ------------------------------------------------------------------ -->
  <section class="decision">
    <div class="ab">
      <div><span class="tag-a">A</span><b>{strip(cmp.a.label) || tr("Baseline")}</b><span class="faint">{time(cmp.a.started_at)}</span></div>
      <div><span class="tag-b">B</span><b>{strip(cmp.b.label) || tr("Tuned")}</b><span class="faint">{time(cmp.b.started_at)}</span></div>
    </div>
    <div class="what">
      {#if changes.length}
        {#each changes as [k, d] (k)}
          <span class="mono"><span class="muted" title={k}>{schema?.params.find((p) => p.id === k)?.name ?? k}</span> <span class="va">{val(d.a)}</span> → <b class="vb">{val(d.b)}</b></span>
        {/each}
      {:else}<span class="muted">{tr("The parameters are the same.")}</span>{/if}
    </div>
    {#if sameDevice}
      <div class="actions">
        <button class="ghost" onclick={backToA} disabled={busy}>{tr("Revert to A")}</button>
        <button class="primary" onclick={adoptB} disabled={busy || !changes.length}>{tr("Keep B")}</button>
      </div>
    {/if}
  </section>
  {#each cmp.warnings as w (w)}<div class="note small">{warning(w)}</div>{/each}
  {#if msg}<div class={msg.kind === "ok" ? "okmsg" : "err"}>{show(msg.text)}</div>{/if}
  {#if approval}<ApprovalNote {approval} />{/if}

  <!-- what changed -------------------------------------------------------------------- -->
  {#if top.length}
    {@const t = top[0]!}
    {@const td = mdef(t.m)}
    <!-- HIG charting: state the takeaway in words before the details -->
    <p class="takeaway">
      {#if t.shift !== null && Math.abs(t.shift) >= 1}
        {tr("Largest change: {metric} (spread {spread}; mean shift {shift}).", { metric: td?.name ?? t.m, spread: pctText(t.std.ratio), shift: `${t.mean.delta! > 0 ? "+" : ""}${num(t.mean.delta, 2)}\u00a0${td?.unit ?? ""}` })}
      {:else}
        {tr("Largest change: {metric} (spread {spread}).", { metric: td?.name ?? t.m, spread: pctText(t.std.ratio) })}
      {/if}
    </p>
  {/if}
  <h2 class="sec">{tr("Biggest Changes")}</h2>
  <div class="results">
    {#each top as r (r.m)}
      {@const d = mdef(r.m)}
      <button class="result" class:open={open === r.m} onclick={() => (open = open === r.m ? null : r.m)}>
        <span class="mname mono">{d?.name ?? r.m}</span>
        <span class="bar"><span class="mid"></span>{#if r.std.ratio !== null}<span class={(r.std.ratio ?? 1) < 1 ? "neg" : "pos"} style={`width:${barW(r.std.ratio)}%`}></span>{/if}</span>
        <span class="pct">{(r.std.ratio ?? 1) < 0.9 ? "↓" : (r.std.ratio ?? 1) > 1.1 ? "↑" : "→"} {tr("spread {p}", { p: pctText(r.std.ratio) })}</span>
        <span class="shift">
          {#if r.shift !== null && Math.abs(r.shift) >= 1}
            <span class="warnText" title={tr("The mean moved by at least A’s spread (σ): a shift that noise does not easily explain.")}><i aria-hidden="true">⚠</i> {tr("mean shift {d}", { d: `${r.mean.delta! > 0 ? "+" : ""}${num(r.mean.delta, 2)}\u00a0${d?.unit ?? ""}` })}</span>
          {/if}
        </span>
      </button>
      {#if open === r.m}
        <div class="detail">
          {#if overlay[r.m]}
            <div class="legend"><span><i class="la"></i>A</span><span><i class="lb"></i>B</span><span class="faint">{tr("Both recordings are overlaid with their starts aligned at 0 s")}</span></div>
            <Chart minimal colors={["var(--a)", "var(--b)"]} labels={["A", "B"]} unit={d?.unit ?? ""} data={overlay[r.m]!} autoscale={false} height={200} />
          {:else}<p class="muted small">{tr("Loading waveforms…")}</p>{/if}
        </div>
      {/if}
    {:else}
      <p class="muted">{tr("No notable changes.")}</p>
    {/each}
  </div>

  <details class="more">
    <summary>{tr("All Statistics (metrics: {n})", { n: filled.length })}</summary>
    <table>
      <thead><tr><th>{tr("Metric")}</th>{#each fields as f (f)}<th class="num">{statLabel(f)} A → B</th>{/each}</tr></thead>
      <tbody>
        {#each filled as r (r.m)}
          <tr>
            <td class="mono" title={r.m}>{mdef(r.m)?.name ?? r.m}</td>
            {#each fields as f (f)}
              {@const x = cmp.metrics[r.m]?.[f]}
              <td class="num mono small">{#if x}<span class="va">{num(x.a, 3)}</span> → <span class="vb">{num(x.b, 3)}</span>{:else}–{/if}</td>
            {/each}
          </tr>
        {/each}
      </tbody>
    </table>
    {#if emptyRows.length}<p class="faint small">{tr("No data: {list}", { list: listOf(emptyRows.map((r) => mdef(r.m)?.name ?? r.m)) })}</p>{/if}
  </details>
  <p class="foot faint small">{tr("Whether a change is good depends on your goal, so nothing is judged here (↑↓ = a change of more than ±10%, ⚠ = the mean moved by at least the spread).")}</p>
{/if}

<details class="pick" open={!a || !b}>
  <summary class="small">{tr("Compare Other Records")}</summary>
  <div class="row">
    <span class="tag-a">A</span><select bind:value={selA}><option value="">{tr("Choose")}</option>{#each all as c (c.id)}<option value={c.id}>{label(c)}</option>{/each}</select>
    <span class="tag-b">B</span><select bind:value={selB}><option value="">{tr("Choose")}</option>{#each all as c (c.id)}<option value={c.id}>{label(c)}</option>{/each}</select>
    <button disabled={!selA || !selB || selA === selB} onclick={() => (location.hash = `#/compare?a=${selA}&b=${selB}`)}>{tr("Compare")}</button>
  </div>
</details>

<style>
  .back { color: var(--muted); }
  h1 { margin: 6px 0 18px; }
  .decision { display: grid; grid-template-columns: auto 1fr auto; gap: var(--sp-8); align-items: center; padding: 18px 20px; background: var(--panel2); border-radius: var(--radius); background: var(--panel); }
  .ab { display: flex; flex-direction: column; gap: var(--sp-2); }
  .ab div { display: flex; gap: var(--sp-3); align-items: center; white-space: nowrap; }
  .what { display: flex; flex-wrap: wrap; gap: var(--sp-2) var(--sp-5); font-size: var(--fs-base); }
  .actions { display: flex; gap: var(--sp-2); }
  .actions .primary { padding: 8px 20px; }
  .va { color: var(--a); }
  .vb { color: var(--b); }
  .sec { margin: 32px 0 10px; font-size: var(--fs-md); color: var(--muted); font-weight: 500; }
  .results { display: flex; flex-direction: column; }
  .result { display: grid; grid-template-columns: 200px 160px 130px 1fr; gap: var(--sp-4); align-items: center; text-align: left; padding: 14px 4px; border: 0; border-bottom: 1px solid var(--line); border-radius: 0; background: transparent; }
  .result:hover:not(:disabled) { background: var(--fill); }
  .result.open { border-bottom-color: transparent; }
  .mname { font-size: var(--fs-md); color: var(--text); }
  .bar { position: relative; height: 6px; border-radius: var(--r-xs); background: var(--panel3); }
  .bar .mid { position: absolute; left: 50%; top: -3px; bottom: -3px; width: 1px; background: var(--line2); }
  /* A/B keep blue/orange; these bars use neutral ink so colours mean one thing only (HIG Color) */
  .bar .neg { position: absolute; right: 50%; top: 0; bottom: 0; border-radius: var(--r-xs) 0 0 var(--r-xs); background: var(--muted); }
  .bar .pos { position: absolute; left: 50%; top: 0; bottom: 0; border-radius: 0 var(--r-xs) var(--r-xs) 0; background: var(--muted); }
  .pct { font-size: var(--fs-md); color: var(--text); font-variant-numeric: tabular-nums; }
  .warnText { color: var(--text); font-size: var(--fs-md); }
  .warnText i { color: var(--warn); font-style: normal; }
  .takeaway { margin: 18px 0 4px; font-size: var(--fs-base); }
  .detail { padding: 4px 0 18px; border-bottom: 1px solid var(--line); }
  .legend { display: flex; gap: var(--sp-4); font-size: var(--fs-sm); color: var(--muted); margin: 0 0 4px 44px; }
  .legend i { display: inline-block; width: 10px; height: 2px; vertical-align: middle; margin-right: 6px; }
  .la { background: var(--a); }
  .lb { background: var(--b); }
  .more { margin-top: 24px; }
  .more summary, .pick summary { color: var(--muted); font-size: var(--fs-md); padding: 6px 0; }
  .more table { margin-top: 8px; }
  .foot { margin-top: 18px; }
  .pick { margin-top: 28px; }
  .pick .row { margin-top: 8px; }
  @media (max-width: 1000px) {
    .decision { grid-template-columns: 1fr; gap: var(--sp-4); }
    .result { grid-template-columns: 1fr 1fr; }
  }
</style>
