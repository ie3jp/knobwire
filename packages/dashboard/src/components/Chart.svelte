<script lang="ts">
  import uPlot from "uplot";
  import "uplot/dist/uPlot.min.css";
  import { onMount, untrack } from "svelte";
  import { COLORS } from "../lib/format";

  interface Props {
    title?: string;
    unit?: string;
    labels: string[];
    /** [x, y1, y2, ...] — x in seconds. */
    data: (number | null)[][];
    height?: number;
    /** When false, new data does not reset a zoom the user made. */
    autoscale?: boolean;
    /** No legend or axis titles: for compact charts that label themselves. */
    minimal?: boolean;
    colors?: string[];
    /** one unit per series: series with different units get their own y scale (overlay) */
    units?: string[];
    /** vertical markers on the x axis (e.g. "a param changed here") */
    marks?: { x: number; label: string }[];
    /** turn off uPlot's drag-to-zoom (the caller pans instead) */
    noZoom?: boolean;
    /** fixed x range (seconds); default: the data's range */
    xRange?: [number, number] | null;
    /** one series with a range: data is [x, value, low, high]; low–high is drawn as a band */
    band?: boolean;
    /** shaded x intervals (e.g. the windows a comparison used) */
    spans?: { x0: number; x1: number; label?: string }[];
    /** text alternative for screen readers (the canvas itself is not readable) */
    summary?: string;
    /** hover readout: format a y value */
    fmt?: (v: number) => string;
    /** x axis and hover label (default: seconds relative to now) */
    xfmt?: (x: number) => string;
    /** drag across the chart to pick an x range (the caller zooms); replaces uPlot's own zoom */
    onselect?: (x0: number, x1: number) => void;
    /**
     * The y axis does not follow the data on its own: it is fitted once, then only grows when a value
     * leaves it, and never shrinks by itself. Bump `refit` (or double-click the chart) to fit it again.
     * The axis sits on the right with the newest value tagged on it, like a price chart.
     */
    holdY?: boolean;
    refit?: number;
  }
  let { title = "", unit = "", labels, data, height = 180, autoscale = true, minimal = false, colors = COLORS, units, marks = [], noZoom = false, xRange = null, band = false, spans = [], summary = "", fmt = (v: number) => String(+v.toPrecision(4)), xfmt, onselect, holdY = false, refit = 0 }: Props = $props();

  let el: HTMLDivElement;
  let plot: uPlot | null = null;
  // read by the draw hook; kept outside the plot options so markers update without a rebuild
  let markNow: { x: number; label: string }[] = [];
  let xNow: [number, number] | null = null;
  let spansNow: { x0: number; x1: number; label?: string }[] = [];
  /** held y range (holdY): null = fit on the next draw */
  let yHeld: [number, number] | null = null;
  /** set by dragging the y axis: the range stays exactly where the user put it */
  let yManual = false;
  /** pad a data range so lines do not touch the frame; a flat line gets a small band around it */
  function padded(lo: number, hi: number): [number, number] {
    const span = hi - lo;
    const p = span > 0 ? span * 0.12 : Math.max(Math.abs(hi) * 0.01, 1e-6);
    return [lo - p, hi + p];
  }
  function holdRange(_u: uPlot, lo: number | null, hi: number | null): [number, number] {
    if (lo == null || hi == null || !Number.isFinite(lo) || !Number.isFinite(hi)) return yHeld ?? [0, 1];
    if (!yHeld) return (yHeld = padded(lo, hi));
    if (yManual) return yHeld;
    if (lo < yHeld[0] || hi > yHeld[1]) {
      // grow only on the side that was crossed, with the same margin as a fresh fit
      const [plo, phi] = padded(Math.min(lo, yHeld[0]), Math.max(hi, yHeld[1]));
      yHeld = [lo < yHeld[0] ? plo : yHeld[0], hi > yHeld[1] ? phi : yHeld[1]];
    }
    return yHeld;
  }
  let tip: HTMLDivElement;

  // x tick steps in seconds: round clock values at every zoom (no "-58:20")
  const TIME_STEPS = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400];

  /** Seconds relative to now: "-12s", "-5:00" (minutes), "-1:30h" (hours). */
  function relTime(x: number): string {
    const a = Math.round(Math.abs(x));
    const sg = x < 0 ? "-" : "";
    if (Math.abs(x) < 60) return `${+x.toFixed(3)}s`;
    if (a < 3600) return `${sg}${Math.floor(a / 60)}:${String(a % 60).padStart(2, "0")}`;
    const m = Math.round(a / 60);
    return `${sg}${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}h`;
  }

  /** y tick text: enough digits to tell neighbouring ticks apart */
  function fmtTick(v: number): string {
    return String(+v.toPrecision(Math.max(3, Math.ceil(Math.log10(Math.abs(v) + 1)) + 3)));
  }

  /** "#338ced" → "rgba(51,140,237,a)" (band fill under the line) */
  function withAlpha(hex: string, a: number): string {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
    if (!m) return hex;
    const n = parseInt(m[1]!, 16);
    return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
  }

  /** "var(--s1)" → the colour the current theme gives it (canvas cannot read CSS variables). */
  function resolve(c: string): string {
    const m = /^var\((--[\w-]+)\)$/.exec(c);
    return m ? getComputedStyle(document.documentElement).getPropertyValue(m[1]!).trim() || "#888" : c;
  }
  function build() {
    plot?.destroy();
    const axis = resolve("var(--axis)");
    const grid = resolve("var(--grid)");
    const cs = untrack(() => colors);
    const us = untrack(() => units);
    const scaleOf = (i: number) => (us ? `u:${us[i] ?? ""}` : "y");
    const distinct = us ? [...new Set(us)] : [];
    const text = resolve("var(--text)");
    const markLine = resolve("var(--muted)");
    const spanFill = resolve("var(--span)");
    const isBand = untrack(() => band);
    const xf = untrack(() => xfmt) ?? relTime;
    const pick = untrack(() => onselect);
    const hold = untrack(() => holdY) && !us;
    yHeld = null;
    yManual = false;
    const opts: uPlot.Options = {
      width: el.clientWidth || 600,
      height,
      title: untrack(() => title),
      scales: { x: { time: false, range: (_u, min, max) => xNow ?? [min, max] }, ...(hold ? { y: { range: holdRange } } : {}) },
      legend: { show: !untrack(() => minimal), live: true },
      cursor: { drag: { x: !!pick || !untrack(() => noZoom), y: false, setScale: !pick && !untrack(() => noZoom) } },
      hooks: {
        setSelect: [
          (u: uPlot) => {
            if (!pick || u.select.width < 3) return;
            pick(u.posToVal(u.select.left, "x"), u.posToVal(u.select.left + u.select.width, "x"));
            u.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false);
          },
        ],
        setCursor: [
          (u: uPlot) => {
            const i = u.cursor.idx;
            const x = i == null ? null : (u.data[0][i] as number | undefined);
            const v = i == null ? null : (u.data[1]?.[i] as number | null | undefined);
            if (!tip) return;
            if (x == null || v == null || u.cursor.left == null || u.cursor.left < 0) return void (tip.hidden = true);
            // the cursor snaps to the nearest sample: no readout over an empty stretch
            if (Math.abs(u.valToPos(x, "x") - u.cursor.left) > 12) return void (tip.hidden = true);
            const lo = isBand ? (u.data[2]?.[i!] as number | null) : null;
            const hi = isBand ? (u.data[3]?.[i!] as number | null) : null;
            tip.textContent = `${xf(x)}  ${lo != null && hi != null && hi > lo ? `${fmt(lo)} – ${fmt(hi)}` : fmt(v)}`;
            tip.hidden = false;
            const over = u.over.getBoundingClientRect();
            const host = el.getBoundingClientRect();
            const px = over.left - host.left + u.cursor.left;
            tip.style.left = `${Math.min(px + 10, host.width - tip.offsetWidth - 4)}px`;
            tip.style.top = `${over.top - host.top + 4}px`;
          },
        ],
        draw: [
          (u: uPlot) => {
            const ctx = u.ctx;
            const { left, top, width, height: h } = u.bbox;
            ctx.save();
            ctx.font = `${Math.round(11 * devicePixelRatio)}px system-ui, sans-serif`;
            ctx.textAlign = "left";
            ctx.textBaseline = "top";
            for (const sp of spansNow) {
              const a = Math.max(left, u.valToPos(sp.x0, "x", true));
              const b = Math.min(left + width, u.valToPos(sp.x1, "x", true));
              if (b <= a) continue;
              ctx.fillStyle = spanFill;
              ctx.fillRect(a, top, b - a, h);
              const start = u.valToPos(sp.x0, "x", true);
              if (sp.label && start >= left && b - a >= 24 * devicePixelRatio) {
                ctx.fillStyle = markLine;
                ctx.fillText(sp.label, a + 4 * devicePixelRatio, top + h - 14 * devicePixelRatio);
              }
            }
            let lastEnd = -Infinity;
            let row = 0;
            for (const m of markNow) {
              const x = Math.round(u.valToPos(m.x, "x", true));
              if (x < left || x > left + width) continue;
              ctx.strokeStyle = markLine;
              ctx.setLineDash([3 * devicePixelRatio, 3 * devicePixelRatio]);
              ctx.lineWidth = devicePixelRatio;
              ctx.beginPath();
              ctx.moveTo(x, top);
              ctx.lineTo(x, top + h);
              ctx.stroke();
              // labels that would collide with the previous one move down a line
              const tw = ctx.measureText(m.label).width;
              // near the right edge the label goes on the left of its line
              const tx = x + 4 * devicePixelRatio + tw > left + width ? x - 4 * devicePixelRatio - tw : x + 4 * devicePixelRatio;
              row = tx < lastEnd ? (row + 1) % 3 : 0;
              ctx.fillStyle = text;
              ctx.fillText(m.label, tx, top + (2 + row * 14) * devicePixelRatio);
              lastEnd = Math.max(lastEnd, tx + tw + 6 * devicePixelRatio);
            }
            if (hold) {
              // newest visible value, tagged on the right axis
              const xs = u.data[0] as number[];
              const ys = u.data[1] as (number | null)[];
              const xmax = u.scales.x?.max ?? Infinity;
              let i = xs.length - 1;
              while (i >= 0 && (xs[i]! > xmax || ys[i] == null)) i--;
              if (i >= 0) {
                const v = ys[i]!;
                const y = Math.round(u.valToPos(v, "y", true));
                if (y >= top && y <= top + h) {
                  const label = fmtTick(v);
                  ctx.font = `${Math.round(11 * devicePixelRatio)}px system-ui, sans-serif`;
                  const pw = 5 * devicePixelRatio;
                  const tw = ctx.measureText(label).width;
                  const bx = left + width + 2 * devicePixelRatio;
                  const bh = 16 * devicePixelRatio;
                  ctx.fillStyle = resolve(cs[0]!);
                  ctx.beginPath();
                  ctx.roundRect(bx, y - bh / 2, tw + pw * 2, bh, 3 * devicePixelRatio);
                  ctx.fill();
                  ctx.fillStyle = "#fff";
                  ctx.textBaseline = "middle";
                  ctx.fillText(label, bx + pw, y + 0.5);
                }
              }
            }
            ctx.restore();
          },
        ],
      },
      axes: [
        { stroke: axis, grid: { stroke: grid, width: 1 }, ticks: { show: false }, size: 34, gap: 8, incrs: TIME_STEPS, values: (_u, v) => v.map(xf) },
        ...(distinct.length
          ? distinct.slice(0, 2).map((u, i) => ({ scale: `u:${u}`, side: i ? 1 : 3, stroke: axis, grid: { show: i === 0, stroke: grid, width: 1 }, ticks: { show: false }, size: 52, values: (_u: uPlot, v: number[]) => v.map((x) => `${+x.toFixed(3)}${u ? ` ${u}` : ""}`) }))
          : [
              hold
                ? { side: 1, stroke: axis, grid: { stroke: grid, width: 1 }, ticks: { show: false }, size: 64, gap: 6, values: (_u: uPlot, v: number[]) => v.map(fmtTick) }
                : { stroke: axis, grid: { stroke: grid, width: 1 }, ticks: { show: false }, label: untrack(() => (minimal ? undefined : unit)), size: untrack(() => (minimal ? 44 : 60)) },
            ]),
      ],
      series: isBand
        ? [
            { label: "t" },
            { label: untrack(() => labels)[0] ?? "", stroke: resolve(cs[0]!), width: 1.5, spanGaps: true, points: { show: false } },
            { label: "min", stroke: "transparent", width: 0, points: { show: false } },
            { label: "max", stroke: "transparent", width: 0, points: { show: false } },
          ]
        : [
            { label: "t" },
            ...untrack(() => labels).map((l, i) => ({ label: l, scale: scaleOf(i), stroke: resolve(cs[i % cs.length]!), width: 1.5, spanGaps: true, points: { show: false } })),
          ],
      ...(isBand ? { bands: [{ series: [3, 2] as [number, number], fill: withAlpha(resolve(cs[0]!), 0.28) }] } : {}),
    };
    plot = new uPlot(opts, untrack(() => data) as uPlot.AlignedData, el);
  }

  onMount(() => {
    build();
    // double-click fits the held y axis to what is on screen now
    const refitNow = () => ((yHeld = null), (yManual = false), plot?.setData(plot.data, true));
    el.addEventListener("dblclick", refitNow);
    // TradingView-style: drag the y axis up/down to stretch or squeeze it, wheel over it to zoom
    const onAxis = (e: MouseEvent) => {
      if (!holdY || !plot) return false;
      const r = plot.over.getBoundingClientRect();
      return e.clientX > r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    };
    const scaleBy = (f: number) => {
      const cur = yHeld ?? [plot!.scales.y!.min ?? 0, plot!.scales.y!.max ?? 1];
      const c = (cur[0] + cur[1]) / 2;
      const h = Math.max(((cur[1] - cur[0]) / 2) * f, 1e-9);
      yHeld = [c - h, c + h];
      yManual = true;
      plot!.setData(plot!.data, true);
    };
    let axisDrag: { y: number; h: [number, number] } | null = null;
    const down = (e: PointerEvent) => {
      if (!onAxis(e) || !yHeld) return;
      e.stopPropagation();
      e.preventDefault();
      axisDrag = { y: e.clientY, h: [...yHeld] };
      el.setPointerCapture(e.pointerId);
    };
    const move = (e: PointerEvent) => {
      el.style.cursor = axisDrag || onAxis(e) ? "ns-resize" : "";
      if (!axisDrag) return;
      e.stopPropagation();
      yHeld = axisDrag.h;
      scaleBy(Math.exp((e.clientY - axisDrag.y) / 120));
    };
    const up = (e: PointerEvent) => {
      if (!axisDrag) return;
      e.stopPropagation();
      axisDrag = null;
    };
    const wheel = (e: WheelEvent) => {
      if (!onAxis(e)) return;
      e.preventDefault();
      e.stopPropagation();
      scaleBy(Math.exp(e.deltaY / 400));
    };
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("wheel", wheel, { passive: false });
    const ro = new ResizeObserver(() => plot?.setSize({ width: el.clientWidth, height }));
    ro.observe(el);
    // follow the OS light/dark switch without a reload
    const mq = matchMedia("(prefers-color-scheme: light)");
    mq.addEventListener("change", build);
    return () => {
      ro.disconnect();
      el.removeEventListener("dblclick", refitNow);
      el.removeEventListener("pointerdown", down);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("wheel", wheel);
      mq.removeEventListener("change", build);
      plot?.destroy();
      plot = null;
    };
  });

  // picked up on the next draw (live charts redraw several times a second)
  $effect(() => {
    markNow = marks;
    xNow = xRange;
    spansNow = spans;
  });
  $effect(() => {
    const d = data;
    if (plot) plot.setData(d as uPlot.AlignedData, untrack(() => autoscale));
  });
  $effect(() => {
    if (!refit) return;
    yHeld = null;
    yManual = false;
    untrack(() => plot?.setData(plot.data, true));
  });
</script>

<div class="chart" bind:this={el} role={summary ? "img" : undefined} aria-label={summary || undefined}>
  <div class="tip mono" bind:this={tip} hidden aria-hidden="true"></div>
</div>

<style>
  .chart { width: 100%; position: relative; }
  .tip { position: absolute; z-index: 2; pointer-events: none; padding: 2px 6px; border-radius: var(--r-xs); font-size: var(--fs-xs); background: var(--panel); color: var(--text); box-shadow: var(--shadow-pop); white-space: pre; }
  .chart :global(.u-title) { font-size: var(--fs-md); font-weight: 500; color: var(--text); }
  .chart :global(.u-legend) { font-size: var(--fs-sm); color: var(--muted); }
  .chart :global(.u-select) { background: var(--select); }
</style>
