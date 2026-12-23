<script lang="ts">
  import { listOf, sentences, tr } from "../lib/i18n.svelte";
  /**
   * Tuning: edits are staged and sent together with Apply, so a set of params is one change. Left: the params you can change and the metrics you can show.
   * Right: the param in focus, the result of the last change, and one stacked chart per shown
   * metric. Every change (from any browser, the CLI or an MCP client) is read from the Hub's
   * history, drawn as a marker on the charts. The before/after numbers come from the Hub, which
   * computes them from raw samples (the charts here only get a decimated stream).
   * Text is kept to names, values and actions; sentences only for empty states and errors.
   */
  import { untrack } from "svelte";
  import { ApiError, api, enc, errText, get, type Msg } from "../lib/api.svelte";
  import { poll } from "../lib/poll.svelte";
  import { dur, num, time, val } from "../lib/format";
  import { LiveBuffer } from "../lib/livebuf.svelte";
  import { compareStats, whoLabel, type WindowDiff } from "../lib/tuning";
  import Chart from "../components/Chart.svelte";
  import LongLogs from "../components/LongLogs.svelte";
  import HistoryDrawer from "../components/HistoryDrawer.svelte";
  import ParamControl from "../components/ParamControl.svelte";
  import ApprovalNote from "../components/ApprovalNote.svelte";
  import type { ArchivedSeries, ChangeEffect, DeviceSchema, HistoryEntry, MetricDef, ParamDef, Scalar } from "../lib/types";

  let { id, schema, online, onrenamed }: { id: string; schema: DeviceSchema; online: boolean; onrenamed?: () => void } = $props();

  const SPANS = [
    { s: 12 },
    { s: 60 },
    { s: 600 },
    { s: 3600 },
    { s: 6 * 3600 },
  ];
  const LIVE_MAX_S = 60; // longer views are drawn from the Hub's archive (reduced, kept on disk)
  /** Live display: the Hub merges samples into buckets of this length (min and max are kept,
   * so peaks survive). "None" asks for 1 ms buckets, which is every sample at up to 1 kHz. */
  const DECIM = [
    { hz: 1000, label: () => tr("None") },
    { hz: 100, label: () => dur(10) },
    { hz: 20, label: () => dur(50) },
  ];
  const ARCHIVE_POINTS = 1200;

  type P = ParamDef & { value: Scalar | null };
  const params = poll(() => get<{ params: P[] }>(`/devices/${enc(id)}/params`).then((r) => r.params), 2000);
  const writable = $derived((params.data ?? []).filter((p) => !p.readonly));

  // --- small per-device memory (a convenience: everything works without it) ---------------
  const key = (k: string) => `knobwire.tune.${id}.${k}`;
  function load<T>(k: string, fallback: T): T {
    try {
      const v = localStorage.getItem(key(k)) ?? localStorage.getItem(`pinloop.tune.${id}.${k}`); // saved before the rename
      return v ? (JSON.parse(v) as T) : fallback;
    } catch {
      return fallback;
    }
  }
  function store(k: string, v: unknown) {
    try {
      localStorage.setItem(key(k), JSON.stringify(v));
    } catch {
      /* private mode etc. */
    }
  }

  // --- param in focus ----------------------------------------------------------------------

  // --- metrics to show: checkboxes; ⌘/Ctrl+click shows only that one ------------------------
  const metricById = $derived(new Map(schema.metrics.map((m) => [m.id, m])));
  const firstLight = untrack(() => schema.metrics.find((m) => (m.rate_hz ?? 0) < 200) ?? schema.metrics[0]);
  let shown = $state<string[]>(untrack(() => load<string[]>("watch", firstLight ? [firstLight.id] : [])));
  const shownDefs = $derived(schema.metrics.filter((m) => shown.includes(m.id)));
  $effect(() => store("watch", $state.snapshot(shown)));
  function pick(m: string, e: MouseEvent | KeyboardEvent) {
    if (e.metaKey || e.ctrlKey) shown = [m];
    else shown = shown.includes(m) ? shown.filter((x) => x !== m) : [...shown, m];
  }
  const mlabel = (m: MetricDef) => m.name ?? m.id;
  /** what one point on the chart is: every sample, or the min–max of a bucket */
  /** measured rate when the Hub reports one (what really arrives), else the declared rate */
  const rateOf = (m: MetricDef): number | null => live.status?.rates_hz?.[m.id] ?? m.rate_hz ?? null;
  const hzText = (hz: number) => (hz >= 100 ? String(Math.round(hz)) : String(+hz.toFixed(1)));
  function resOf(m: MetricDef): string {
    if (spanS > LIVE_MAX_S) return tr("per {d}", { d: dur(archStepMs) });
    const r = rateOf(m);
    const src = r !== null ? +hzText(r) : null;
    const bucket = 1000 / detailHz;
    const head = src !== null && 1000 / src >= bucket ? `${src} Hz ${tr("all points")}` : src !== null ? `${src} Hz → ${tr("per {d}", { d: dur(bucket) })}` : tr("per {d}", { d: dur(bucket) });
    // the part older than the live buffer comes from the archive (coarser)
    return arc ? `${head} · ${tr("left edge per {d}", { d: dur(arc.bucketMs) })}` : head;
  }
  function resTip(m: MetricDef): string {
    const got = live.status?.rates_hz?.[m.id];
    const src =
      got !== undefined
        ? m.rate_hz && Math.abs(got / m.rate_hz - 1) > 0.03
          ? tr("Arriving at a measured {hz} Hz (the device declares {d} Hz). ", { hz: hzText(got), d: m.rate_hz })
          : tr("Arriving at a measured {hz} Hz. ", { hz: hzText(got) })
        : m.rate_hz
          ? tr("The device declares {hz} Hz. ", { hz: m.rate_hz })
          : "";
    if (spanS > LIVE_MAX_S) return src + tr("Values saved on the Hub, grouped per {d}: the band is min to max, the line is the mean.", { d: dur(archStepMs) });
    const older = arc ? tr(" The older part at the left edge comes from values saved on the Hub, grouped per {d}.", { d: dur(arc.bucketMs) }) : "";
    if (resOf(m).split(" · ")[0]!.endsWith(tr("all points"))) return src + tr("Every point is drawn.") + older;
    return src + tr("Grouped per {d}, drawn as a min–max band (peaks are kept).", { d: dur(1000 / detailHz) }) + older;
  }

  // --- sending a value ------------------------------------------------------------------
  let drafts = $state<Record<string, Scalar>>({});
  // value each draft was edited from: sent as `expect`, so a change made elsewhere meanwhile is
  // refused (409 param_conflict) instead of silently overwritten
  let bases = $state<Record<string, Scalar>>({});
  let busy = $state(false);
  let err = $state<unknown>("");
  let toast = $state("");
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  let approval = $state<{ id: string; kind: string; target: string } | null>(null);
  type St = { kind: "sending" | "applied" | "sent" | "rejected"; text?: Msg };
  let status = $state<Record<string, St>>({});
  type Res = Record<string, { status: "applied" | "sent" | "rejected" | "not_sent" | "rolled_back" | "rollback_failed"; error?: { code: string; message: string } }>;

  function say(text: string) {
    toast = text;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toast = ""), 2500);
  }
  function markResults(results: Res | undefined) {
    for (const [pid, r] of Object.entries(results ?? {})) {
      // a set is all or nothing: params put back after another one failed carry no status of their own
      if (r.status === "not_sent" || r.status === "applied" || r.status === "rolled_back") delete status[pid];
      // changed, and putting it back failed: the device may still have the new value
      else if (r.status === "rollback_failed") status[pid] = { kind: "rejected", text: () => tr("Couldn’t revert") };
      else status[pid] = { kind: r.status, text: r.error ? new ApiError(0, r.error.code, r.error.message) : undefined };
    }
  }
  async function apply(values: Record<string, Scalar>, expect?: Record<string, Scalar>) {
    busy = true;
    err = "";
    approval = null;
    for (const k of Object.keys(values)) status[k] = { kind: "sending" };
    try {
      const r = await api<{ approval?: { id: string; kind: string; target: string }; results?: Res }>("PUT", `/devices/${enc(id)}/params`, expect ? { values, expect } : { values });
      if (r.data.approval) {
        approval = r.data.approval;
        for (const k of Object.keys(values)) delete status[k];
      } else markResults(r.data.results);
      for (const k of Object.keys(values)) (delete drafts[k], delete bases[k]);
    } catch (e) {
      if (e instanceof ApiError && e.code === "param_conflict") {
        // someone changed these since they were edited: keep the drafts, say what it is now; the
        // next Apply is a deliberate overwrite of that value
        const stale = (e.details as { stale?: Record<string, { current: Scalar | null }> } | null)?.stale ?? {};
        for (const k of Object.keys(values)) delete status[k];
        for (const [k, v] of Object.entries(stale)) {
          const now = val(v.current);
          status[k] = { kind: "rejected", text: () => tr("Another client changed this to {v}", { v: now }) };
          if (v.current !== null) bases[k] = v.current;
        }
        return;
      }
      err = e;
      const res = e instanceof ApiError ? (e.details as { results?: Res } | null)?.results : undefined;
      if (res) markResults(res);
      else for (const k of Object.keys(values)) delete status[k];
    } finally {
      // on failure the edits stay staged, so they can be fixed and applied again
      busy = false;
      await Promise.all([params.refresh(), checkHistory()]);
    }
  }
  function edit(p: P, v: Scalar) {
    if (v === p.value) return void (delete drafts[p.id], delete bases[p.id]);
    if (!(p.id in bases) && p.value !== null && p.value !== undefined) bases[p.id] = p.value;
    drafts[p.id] = v;
  }
  // edits are staged: nothing reaches the device until Apply, so several params change as one step
  const pending = $derived((params.data ?? []).filter((p) => p.id in drafts));
  function applyDrafts() {
    if (!pending.length || busy || !online) return;
    const expect = Object.fromEntries(pending.filter((p) => p.id in bases).map((p) => [p.id, bases[p.id]!]));
    void apply(Object.fromEntries(pending.map((p) => [p.id, drafts[p.id]!])), expect);
  }
  const discard = () => ((drafts = {}), (bases = {}));
  function keys(e: KeyboardEvent) {
    if (!pending.length) return;
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) (e.preventDefault(), applyDrafts());
    else if (e.key === "Escape" && !histOpen && !(e.target instanceof HTMLInputElement)) discard();
  }

  // --- live data: refresh is automatic, detail is a preset in the ⋯ menu --------------------
  const live = new LiveBuffer();
  // Metrics that send nothing (e.g. a stream switched off on the device) go to the end, folded,
  // once the page has listened long enough to know. An older Hub without measured rates: none.
  let settled = $state(false);
  $effect(() => {
    if (live.conn !== "open") return;
    const t = setTimeout(() => (settled = true), 4000);
    return () => clearTimeout(t);
  });
  const sending = $derived(live.status?.rates_hz);
  const isQuiet = (m: MetricDef) => settled && !!sending && !(m.id in sending) && !(m.id in live.latest);
  const activeMetrics = $derived(schema.metrics.filter((m) => !isQuiet(m)));
  const quietMetrics = $derived(schema.metrics.filter(isQuiet));
  let spanS = $state<number>(untrack(() => load<number>("span", 12)));
  $effect(() => store("span", spanS));
  const archStepMs = $derived(Math.max(100, Math.ceil((spanS * 1000) / ARCHIVE_POINTS / 100) * 100));
  // long views come from the archive: don't copy minutes of live samples on every redraw
  $effect(() => void (live.windowS = spanS > LIVE_MAX_S ? 1 : spanS));
  let detailHz = $state<number>(untrack(() => ((h) => (DECIM.some((d) => d.hz === h) ? h : 100))(load<number>("detail", 100))));
  $effect(() => store("detail", detailHz));
  let started = false;
  $effect(() => {
    const hz = detailHz;
    const stop = live.start(id, hz, untrack(() => started));
    started = true;
    return stop;
  });

  // --- changes, from the Hub's history (so changes by anyone show up) ------------------------
  type Change = { hid: number; pid: string; from: Scalar | null; to: Scalar | null; who: string; ts: number; at: number; effect: ChangeEffect | null };
  let changes = $state<Change[]>([]);
  const change = $derived(changes[changes.length - 1] ?? null);
  /** the params applied together with the last change (one Apply = one Hub timestamp) */
  const group = $derived(change ? changes.filter((c) => c.ts === change!.ts) : []);
  let lastHid: number | null = null;
  let past = $state<{ ts: number; label: string }[]>([]);
  const pname = (pid: string) => schema.params.find((p) => p.id === pid)?.name ?? pid;
  const markLabel = (pid: string, from: Scalar | null, to: Scalar | null, who: string) =>
    `${pname(pid)} ${val(from)}→${val(to)}${who.includes("·") ? ` · ${who.split(" · ").pop()}` : ""}`;
  const isChange = (e: HistoryEntry) => e.ok && (e.op === "set" || e.op === "revert") && e.prev !== e.next;
  async function checkHistory() {
    let h: HistoryEntry[];
    try {
      h = (await get<{ history: HistoryEntry[] }>(`/devices/${enc(id)}/history?limit=10`)).history;
    } catch {
      return;
    }
    const top = h.reduce((m, e) => Math.max(m, e.id), 0);
    if (lastHid === null) {
      // changes from before the page opened: markers only (their numbers are in Change history)
      past = h.filter(isChange).map((e) => ({ ts: e.ts, label: markLabel(e.param_id, e.prev, e.next, whoLabel(e.via, e.actor)) }));
      return void (lastHid = top);
    }
    // the Hub fills in each comparison once its "after" window has passed
    const byId = new Map(h.map((e) => [e.id, e]));
    if (changes.some((c) => c.effect?.status === "pending" && byId.get(c.hid)?.effect?.status !== "pending"))
      changes = changes.map((c) => (byId.has(c.hid) ? { ...c, effect: byId.get(c.hid)!.effect ?? null } : c));
    const fresh = h.filter((e) => e.id > lastHid! && isChange(e)).sort((x, y) => x.id - y.id);
    lastHid = Math.max(lastHid, top);
    for (const e of fresh) {
      // device time of the change: the Hub's estimate, else Hub time minus the clock offset
      const off = live.status?.telemetry?.clock_offset_ms;
      const at = e.effect?.t_dev_us != null ? e.effect.t_dev_us / 1e6 : off != null ? (e.ts - off) / 1000 : (live.end() ?? 0);
      changes = [...changes.slice(-49), { hid: e.id, pid: e.param_id, from: e.prev, to: e.next, who: whoLabel(e.via, e.actor), ts: e.ts, at, effect: e.effect ?? null }];
    }
  }
  $effect(() => {
    void checkHistory();
    const t = setInterval(checkHistory, 1000);
    return () => clearInterval(t);
  });

  // --- result of the last change (Hub, raw samples) ------------------------------------------
  const fx = $derived(change?.effect ?? null);
  const measuring = $derived(fx?.status === "pending");
  const overlap = $derived(!!fx && (fx.overlap_before || fx.interrupted));
  const diffOf = (m: string): WindowDiff | null => {
    const e = fx?.metrics[m];
    return e?.before && e.after ? compareStats(e.before, e.after) : null;
  };

  // --- charts: x is clock time (Hub seconds), so ticks stay on the data while you look back -----
  const right = $derived(live.viewEnd ?? live.liveEnd ?? 0);
  const off = $derived(live.status?.telemetry?.clock_offset_ms ?? null); // hub_ms - device_ms
  /** device seconds → clock seconds; before the first status arrives, the newest sample is "now" */
  const W = $derived(off !== null ? off / 1000 : Date.now() / 1000 - (live.liveEnd ?? 0));
  const two = (n: number) => String(n).padStart(2, "0");
  /** "12:03:15", with tenths/hundredths only where the tick needs them */
  const clock = (x: number) => {
    const d = new Date(x * 1000);
    const hms = `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
    const ms = Math.round((x % 1) * 1000) % 1000;
    return ms ? `${hms}.${String(ms).padStart(3, "0").replace(/0+$/, "")}` : hms;
  };
  let refit = $state(0);
  let menuOpen = $state(false);
  let histOpen = $state(false);
  /** show a past change on the charts: recent ones in the live minute, older ones at a third
   * from the left of a 10-minute view (or wider, when the current view is already wider) */
  function jumpTo(ts: number) {
    const now = live.liveEnd;
    if (now === null) return;
    const age = now + W - ts / 1000;
    if (age < spanS * 0.8) return void ((live.viewEnd = null), refit++);
    spanS = age < 45 ? 60 : Math.max(spanS, 600);
    pan(ts / 1000 - W + (spanS * 2) / 3);
    refit++;
  }
  /** [x, value, low, high]: live points are single values, archived buckets carry their min–max */
  const series = (m: string) => {
    const f = live.frames[m] ?? [[], []];
    const w = W;
    let xs = f[0] as number[];
    let ys = f[1]!;
    let lo: (number | null)[] = xs.map(() => null);
    let hi: (number | null)[] = lo;
    const a = arc?.series[m];
    if (a && off !== null) {
      // archived buckets only where live data does not reach
      const longView = spanS > LIVE_MAX_S;
      const cut = longView ? Infinity : (xs[0] ?? Infinity);
      const ax: number[] = [];
      const am: number[] = [];
      const al: number[] = [];
      const ah: number[] = [];
      for (let i = 0; i < a.t.length; i++) {
        const t = (a.t[i]! - off) / 1000;
        if (t >= cut) break;
        ax.push(t);
        am.push(a.mean[i]!);
        al.push(a.min[i]!);
        ah.push(a.max[i]!);
      }
      if (longView) [xs, ys, lo, hi] = [ax, am, al, ah];
      else if (ax.length) [xs, ys, lo, hi] = [[...ax, ...xs], [...am, ...ys], [...al, ...lo], [...ah, ...hi]];
    }
    return [xs.map((t) => t + w), ys, lo, hi];
  };

  // --- archive: the Hub keeps a reduced copy for hours; used beyond the live buffer -------------
  type Arc = { from: number; to: number; at: number; bucketMs: number; series: Record<string, ArchivedSeries> };
  let arc = $state<Arc | null>(null);
  let arcOldest = $state<number | null>(null); // Hub ms
  let arcBusy = false;
  async function loadArchive(force = false) {
    const now = live.liveEnd;
    if (off === null || now === null || arcBusy || !shown.length) return;
    const r = live.viewEnd ?? now;
    const left = r - spanS;
    const liveOld = live.oldest() ?? now;
    const need = spanS > LIVE_MAX_S || left < liveOld;
    if (!need) return void (arc = null);
    const from = Math.floor((left - 1) * 1000 + off);
    const to = Math.ceil((spanS > LIVE_MAX_S ? r + 1 : liveOld + 1) * 1000 + off);
    const ids = shown.join(",");
    const a = arc;
    if (!force && a && Object.keys(a.series).join(",") === ids) {
      if (live.viewEnd === null ? Date.now() - a.at < 2000 : a.from <= from && a.to >= to) return;
    }
    arcBusy = true;
    try {
      const res = await get<{ bucket_ms: number; oldest_ms: number | null; series: Record<string, ArchivedSeries> }>(
        `/devices/${enc(id)}/telemetry?metrics=${enc(ids)}&from=${from}&to=${to}&max_points=${ARCHIVE_POINTS}`,
      );
      arc = { from, to, at: Date.now(), bucketMs: res.bucket_ms, series: res.series };
      arcOldest = res.oldest_ms;
    } catch {
      /* archive off or Hub too old: the live buffer still works */
    } finally {
      arcBusy = false;
    }
  }
  $effect(() => {
    void spanS;
    void live.viewEnd;
    void shown.length;
    const t = setTimeout(() => void loadArchive(true), 150);
    return () => clearTimeout(t);
  });
  $effect(() => {
    const t = setInterval(() => void loadArchive(), 1000);
    return () => clearInterval(t);
  });
  const marks = $derived.by(() => {
    const old = past.map((p) => ({ x: p.ts / 1000, label: p.label }));
    const byTs = new Map<number, Change[]>();
    for (const c of changes) byTs.set(c.ts, [...(byTs.get(c.ts) ?? []), c]);
    return [...old, ...[...byTs.values()].map((g) => ({ x: g[0]!.at + W, label: g.map((c) => markLabel(c.pid, c.from, c.to, c.who)).join("\n") }))];
  });
  let drag: { x: number; end: number; w: number } | null = null;
  function down(e: PointerEvent) {
    if (e.button !== 0) return;
    drag = { x: e.clientX, end: right, w: (e.currentTarget as HTMLElement).clientWidth || 1 };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  }
  function move(e: PointerEvent) {
    if (!drag) return;
    pan(drag.end - ((e.clientX - drag.x) / drag.w) * spanS);
  }
  const up = () => (drag = null);
  /** non-passive, so a sideways swipe pans the chart instead of going back a page */
  function wheelPan(el: HTMLElement) {
    el.addEventListener("wheel", wheel, { passive: false });
    return { destroy: () => el.removeEventListener("wheel", wheel) };
  }
  function wheel(e: WheelEvent) {
    if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return; // vertical scroll stays page scroll
    e.preventDefault();
    pan(right + (e.deltaX / 600) * spanS);
  }
  function pan(to: number) {
    const now = live.liveEnd;
    if (now === null) return;
    const archived = arcOldest !== null && off !== null ? (arcOldest - off) / 1000 : Infinity;
    const oldest = Math.min(live.oldest() ?? now, archived) + spanS;
    live.viewEnd = to >= now - 0.05 ? null : Math.max(oldest, to);
  }
  function step(dir: -1 | 1) {
    pan(right + dir * spanS);
  }
  const chartH = $derived(shownDefs.length === 1 ? 380 : shownDefs.length === 2 ? 170 : 120);
  const behind = $derived(live.viewEnd !== null && live.liveEnd !== null ? live.liveEnd - live.viewEnd : 0);
  const ago = (s: number) => {
    const a = Math.round(s);
    if (a < 60) return tr("{s}s", { s: a });
    if (a < 3600) return a % 60 ? tr("{m} min {s}s", { m: Math.floor(a / 60), s: a % 60 }) : tr("{m} min", { m: Math.floor(a / 60) });
    return tr("{h} h {m} min", { h: Math.floor(a / 3600), m: Math.round((a % 3600) / 60) });
  };
  const xRange = $derived<[number, number]>([right + W - spanS, right + W]);
  // the two windows the last comparison used, shaded on the charts
  const spans = $derived.by(() => {
    const now = live.liveEnd;
    if (!change || !fx || now === null) return [];
    const w = fx.windows;
    const at = change.at + W;
    return [
      { x0: at - w.before_ms / 1000, x1: at, label: tr("Before") },
      { x0: at + w.settle_ms / 1000, x1: at + (w.settle_ms + w.after_ms) / 1000, label: tr("After") },
    ];
  });
  const summaryOf = (m: MetricDef) => {
    const d = diffOf(m.id);
    const v = live.latest[m.id];
    const parts = [`${mlabel(m)} ${v === undefined ? "" : num(v, 3)}${m.unit ? ` ${m.unit}` : ""}`];
    if (d) {
      // "small", not "no change": a difference under the threshold is not proof of none
      const sd = d.stdClear && d.stdChange !== null ? `${d.stdChange < 0 ? "−" : "+"}${pct(d.stdChange)}` : tr("small change");
      const mn = d.meanClear ? signed(d.meanShift, m.unit ? ` ${m.unit}` : "") : tr("small change");
      parts.push(tr("Last change: spread {sd}, mean {mn}", { sd, mn }));
    }
    return sentences(parts);
  };

  // --- undo / save --------------------------------------------------------------------------
  const valueOf = (pid: string) => (params.data ?? []).find((p) => p.id === pid)?.value;
  const stillThere = $derived(group.length > 0 && group.every((c) => valueOf(c.pid) === c.to));
  const inGroup = (pid: string) => group.find((c) => c.pid === pid) ?? null;
  function undo() {
    const back = group.filter((c) => c.from !== null);
    if (!back.length) return;
    void apply(Object.fromEntries(back.map((c) => [c.pid, c.from!])));
  }
  async function save() {
    const keep = group.filter((c) => schema.params.find((x) => x.id === c.pid)?.persist);
    if (!keep.length) return;
    busy = true;
    err = "";
    try {
      const saved: string[] = [];
      for (const c of keep) {
        // expect: save only the value shown here; 409 if someone changed it meanwhile
        const r = await api<{ value?: Scalar | null; approval?: { id: string; kind: string; target: string } }>("POST", `/devices/${enc(id)}/params/${enc(c.pid)}/persist`, { expect: c.to });
        if (r.data.approval) approval = r.data.approval;
        saved.push(`${pname(c.pid)} = ${val(r.data.value ?? c.to)}`);
      }
      say(tr("Saved {list}", { list: listOf(saved) }));
    } catch (e) {
      err = e;
    } finally {
      busy = false;
    }
  }

  const pct = (x: number) => `${Math.round(Math.abs(x) * 100)}%`; // the arrow carries the sign
  const signed = (x: number, u: string) => `${x > 0 ? "+" : x < 0 ? "−" : "±"}${num(Math.abs(x), 2)}${u}`;
  const resultTip = (e: ChangeEffect | null, m: string) => {
    if (!e) return "";
    const w = e.windows;
    const x = e.metrics[m];
    const n = x?.before && x.after ? tr(" (points before: {b}, after: {a})", { b: x.before.n, a: x.after.n }) : "";
    const notes = [
      e.overlap_before ? tr(" The previous change falls inside \"before\".") : "",
      e.interrupted ? tr(" The next change falls inside \"after\".") : "",
      e.status === "partial" ? tr(" Data stopped partway through \"after\".") : "",
    ].join("");
    return tr("Compares the {b} before the change with the {a} starting {s} after it: the Before and After spans on the chart. Computed from data before the Hub downsamples it{n}. Spread is the standard deviation. ≈ means the difference is small. This is not a judgement of good or bad.", { b: dur(w.before_ms), a: dur(w.after_ms), s: dur(w.settle_ms), n }) + notes;
  };
</script>

<svelte:window onkeydown={keys} />

{#if err}<div class="err">{errText(err)}</div>{/if}
{#if approval}<ApprovalNote {approval} />{/if}

<div class="split" class:shift={histOpen}>
  <aside class="pane side" aria-label={tr("Tuning")}>
    <div class="stick">
    <h2 class="grp">{tr("Tuning")}</h2>
    {#if params.error}<div class="err small">{params.error}</div>{/if}
    {#if !writable.length && params.data}<p class="muted small">{tr("Nothing to change.")}</p>{/if}
    <div class="plist">
      {#each writable as p (p.id)}
        <ParamControl
          compact
          def={p}
          value={p.value}
          draft={drafts[p.id]}
          disabled={!online || busy}
          status={status[p.id] ?? null}
          onedit={(v) => edit(p, v)}
          oncommit={(v) => edit(p, v)}
        />
      {/each}
    </div>
    <div class="actions">
      {#if pending.length}
        <button onclick={discard} title="Esc">{tr("Discard Changes")}</button>
        <span class="grow"></span>
        <button class="primary" onclick={applyDrafts} disabled={busy || !online} title="⌘/Ctrl+Enter">{pending.length > 1 ? tr("Apply {n}", { n: pending.length }) : tr("Apply")}</button>
      {:else if stillThere && group.some((c) => c.from !== null)}
        <button onclick={undo} disabled={busy || !online} title={group.map((c) => `${pname(c.pid)} ${val(c.to)} → ${val(c.from)}`).join("\n")}>{tr("Undo Last Apply")}</button>
        <span class="grow"></span>
        {#if group.some((c) => schema.params.find((x) => x.id === c.pid)?.persist)}<button onclick={save} disabled={busy || !online} title={tr("Save on the device so it is used after a reboot too")}>{tr("Save to Device")}</button>{/if}
      {/if}
    </div>
    </div>
  </aside>

  <div class="main">
    <div class="bar-head">
      <h2 class="grp">{tr("Charts")}</h2>
      {#if behind > 0}
        <span class="hist small" title={tr("Drag or scroll to move back and forth")}>{tr("Showing {t} ago", { t: ago(behind) })}</span>
      {:else if online}
        <span class="live small"><span class="dot" class:on={live.conn === "open"}></span>{live.conn === "open" ? tr("Live") : tr("Connecting…")}</span>
      {/if}
      <span class="grow"></span>
      {#if behind > 0}
        <button class="primary small" onclick={() => (live.viewEnd = null)}>{tr("Back to Live")}</button>
      {:else}
        <button class="small" onclick={() => (live.viewEnd = live.liveEnd)} disabled={live.liveEnd === null} title={tr("Data keeps arriving. Drag to see earlier values.")}>{tr("Pause View")}</button>
      {/if}
      <LongLogs {id} {schema} {online} compact quiet />
      <button class="small" class:on={histOpen} onclick={() => (histOpen = !histOpen)} aria-expanded={histOpen}>{tr("Change History")}</button>
      <details class="more" bind:open={menuOpen}>
        <summary class="btn small">{tr("View")}</summary>
        <div class="menu">
          <div class="cap">{tr("Values to show")}</div>
          {#snippet metricRow(m: MetricDef)}
            <button class="row metric" class:on={shown.includes(m.id)} role="checkbox" aria-checked={shown.includes(m.id)} title={m.desc ?? tr("⌘/Ctrl+click to show only this")} onclick={(e) => pick(m.id, e)}>
              <span class="box" aria-hidden="true"></span>
              <span class="nm">{mlabel(m)}</span>
            </button>
          {/snippet}
          {#each activeMetrics as m (m.id)}{@render metricRow(m)}{/each}
          {#if quietMetrics.length}
            <details class="quiet">
              <summary class="small faint">{tr("Values Not Arriving ({n})", { n: quietMetrics.length })}</summary>
              {#each quietMetrics as m (m.id)}{@render metricRow(m)}{/each}
            </details>
          {/if}
          <div class="cap sep">{tr("Range")}</div>
          <div class="seg" role="radiogroup" aria-label={tr("Range")}>
            {#each SPANS as x (x.s)}<button role="radio" aria-checked={spanS === x.s} class:on={spanS === x.s} onclick={() => ((spanS = x.s), (live.viewEnd = null), refit++)}>{dur(x.s * 1000)}</button>{/each}
          </div>
          <div class="cap sep">{tr("Downsampling")}</div>
          {#if spanS > LIVE_MAX_S}
            <div class="fixed small">{tr("Saved data · per {d}", { d: dur(archStepMs) })}</div>
          {:else}
            <div class="seg" role="radiogroup" aria-label={tr("Downsampling")}>
              {#each DECIM as d (d.hz)}<button role="radio" aria-checked={detailHz === d.hz} class:on={detailHz === d.hz} onclick={() => (detailHz = d.hz)}>{d.label()}</button>{/each}
            </div>
          {/if}
          <div class="items">
            <button class="item" onclick={() => ((refit++), (menuOpen = false))} title={tr("Drag the scale on the right up or down to adjust the y-axis range.")}>{tr("Fit Y Axis")}<span class="faint">{tr("Double-click")}</span></button>
          </div>
        </div>
      </details>
    </div>

    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="charts" onpointerdown={down} onpointermove={move} onpointerup={up} onpointercancel={up} use:wheelPan>
      {#each shownDefs as m (m.id)}
        {@const d = diffOf(m.id)}
        <div class="chart">
          <div class="legend" title={resTip(m)}>
            <span>{mlabel(m)}</span><b class="mono">{num(live.latest[m.id], 3)}</b>{#if m.unit}<span class="faint">{m.unit}</span>{/if}

            {#if change}
              <span class="delta" title={`${pname(change.pid)} ${val(change.from)}→${val(change.to)} · ${change.who} · ${time(change.ts)}\n${resultTip(fx, m.id)}`}>
                {#if measuring}<span class="faint">{tr("Measuring")}</span>
                {:else if !d}<span class="faint">{tr("Not enough data")}</span>
                {:else}
                  <span class="faint">{tr("Spread")}</span> {#if d.stdClear && d.stdChange !== null}{d.stdChange < 0 ? "↓" : "↑"}{pct(d.stdChange)}{:else}≈{/if}
                  <span class="faint">{tr("Mean")}</span> {#if d.meanClear}{signed(d.meanShift, m.unit ? ` ${m.unit}` : "")}{:else}≈{/if}
                {/if}
                {#if overlap || fx?.status === "partial"}<span class="warn-text" role="img" aria-label={overlap ? tr("Overlaps another change") : tr(" Data stopped partway through \"after\".").trim()}>⚠</span>{/if}
              </span>
            {/if}
          </div>
          <!-- one metric: one big, detailed chart; several: compact stack (height is fixed per build) -->
          {#key chartH}
            <Chart minimal noZoom band holdY {refit} xfmt={clock} colors={["var(--s1)"]} labels={[mlabel(m)]} data={series(m.id)} {marks} {spans} height={chartH} {xRange} summary={summaryOf(m)} fmt={(v) => `${num(v, 3)}${m.unit ? ` ${m.unit}` : ""}`} />
          {/key}
        </div>
      {:else}
        <p class="muted small">{tr("Pick values under View.")}</p>
      {/each}
    </div>
  </div>
</div>

{#if histOpen}
  <HistoryDrawer {id} params={schema.params} metrics={shownDefs} {busy} {online} onjump={jumpTo} onrevert={(v) => void apply(v)} onclose={() => (histOpen = false)} />
{/if}

{#if toast}<div class="toast" role="status">{toast}</div>{/if}

<style>
  /* two columns told apart by background only, edge to edge */
  /* the history drawer sits over the right edge: keep the chart clear of it */
  .split.shift { padding-right: max(0px, calc(min(380px, 100vw) - (100vw - 1264px) / 2 - 32px)); }
  .grp { font-size: var(--fs-md); font-weight: 600; color: var(--text); margin: 0 0 var(--sp-3); }
  .bar-head .grp { margin: 0 var(--sp-2) 0 0; }
  .actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-2); min-height: 40px; margin-top: var(--sp-3); }
  .menu { min-width: 240px; max-height: 70vh; overflow: auto; }
  .menu .cap.sep { margin-top: 14px; }
  .menu .quiet summary { list-style: none; cursor: pointer; padding: 4px 10px; font-size: var(--fs-sm); color: var(--faint); }
  .menu .quiet summary::-webkit-details-marker { display: none; }
  .items { margin-top: var(--sp-3); display: grid; }
  .item { all: unset; cursor: pointer; display: flex; justify-content: space-between; gap: var(--sp-4); padding: 6px 10px; border-radius: var(--r-sm); font-size: var(--fs-md); color: var(--text); }
  .item:hover:not(:disabled) { background: var(--panel3); }
  .item:disabled { color: var(--faint); cursor: default; }
  .item .faint { font-size: var(--fs-xs); }
  .cap { font-size: var(--fs-sm); color: var(--faint); padding: 0 10px 6px; }

  .row { display: flex; align-items: center; gap: var(--sp-2); width: 100%; padding: 6px 10px; border: 0; border-radius: var(--r-md); background: transparent; color: var(--muted); text-align: left; font: inherit; cursor: pointer; }
  .row:hover:not(:disabled) { background: var(--panel2); color: var(--text); }
  button.row.on:not(.metric) { background: var(--panel3); color: var(--text); font-weight: 500; }
  button.row.on:not(.metric):hover { background: var(--panel3); }
  .row.metric.on { color: var(--text); }
  .box { width: 14px; height: 14px; flex: none; border-radius: var(--r-xs); border: 1.5px solid var(--control); display: grid; place-items: center; }
  .row.metric.on .box { background: var(--text); border-color: var(--text); }
  .row.metric.on .box::after { content: ""; width: 7px; height: 4px; border: 2px solid var(--bg); border-top: 0; border-right: 0; transform: translateY(-1px) rotate(-45deg); }
  .row .nm { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  .main { min-width: 0; }
  @media (max-width: 900px) { .split.shift { padding-right: 0; } }

  .warn-text { color: var(--warn-text); }

  .bar-head { display: flex; align-items: center; gap: var(--sp-2); margin-bottom: 6px; }
  .live { display: inline-flex; align-items: center; gap: var(--sp-2); color: var(--muted); white-space: nowrap; }
  .hist { color: var(--warn-text); font-variant-numeric: tabular-nums; }
  .more { position: relative; }
  .menu { position: absolute; right: 0; top: calc(100% + 4px); z-index: 5; padding: var(--sp-3) var(--sp-2) var(--sp-2); background: var(--panel); border-radius: var(--r-lg); box-shadow: var(--shadow-pop); white-space: nowrap; }
  .menu .cap { padding: 0 6px 6px; }
  .seg { display: inline-flex; gap: 2px; padding: 2px; border-radius: var(--r-md); background: var(--fill); margin: 0 var(--sp-2); }
  .seg button { border-radius: var(--r-sm); background: transparent; color: var(--muted); padding: var(--sp-1) var(--sp-3); font-size: var(--fs-sm); font-weight: 400; }
  .seg button.on { background: var(--panel); color: var(--text); }
  .charts { cursor: grab; touch-action: pan-y; user-select: none; overscroll-behavior-x: contain; }
  .charts:active { cursor: grabbing; }
  .chart { margin-bottom: 10px; }
  .legend { display: flex; gap: var(--sp-2); align-items: baseline; font-size: var(--fs-sm); color: var(--muted); margin: 0 0 2px 44px; }
  .legend b { color: var(--text); font-weight: 600; }
  .legend { flex-wrap: wrap; }
  .menu .fixed { padding: 4px 12px; color: var(--muted); }
  .bar-head button { min-width: 28px; min-height: 28px; }
  .delta { margin-left: 14px; color: var(--text); font-variant-numeric: tabular-nums; cursor: default; }
  .delta .faint { margin-left: 6px; }
  .toast { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); padding: 8px 14px; border-radius: var(--r-full); background: var(--panel); box-shadow: var(--shadow-pop); font-size: var(--fs-md); z-index: 20; }
  @media (max-width: 900px) {
    .side { order: 2; }
    .main { order: 1; }
  }
  @media (max-width: 600px) {
    .bar-head { flex-wrap: wrap; }
    .bar-head .grp { display: none; } /* the live state and the charts say it */
  }
</style>
