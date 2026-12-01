<script lang="ts">
  import type { VizProps } from "./index";
  import { num } from "../lib/format";
  import { tr } from "../lib/i18n.svelte";

  let { latest }: VizProps = $props();
  const R = 80;
  const RANGE = 10; // degrees at the rim
  const pitch = $derived(latest["angle.pitch"] ?? 0);
  const roll = $derived(latest["angle.roll"] ?? 0);
  const clamp = (v: number) => Math.max(-1, Math.min(1, v / RANGE));
  const x = $derived(clamp(roll) * (R - 10));
  const y = $derived(clamp(pitch) * (R - 10));
  const level = $derived(Math.hypot(pitch, roll) < 0.5);
</script>

<div class="row">
  <svg width={R * 2 + 4} height={R * 2 + 4} viewBox={`${-R - 2} ${-R - 2} ${R * 2 + 4} ${R * 2 + 4}`} role="img" aria-label={tr("Tilt")}>
    <circle r={R} fill="var(--panel2)" stroke="var(--line2)" />
    <circle r={R / 2} fill="none" stroke="var(--line)" />
    <line x1={-R} x2={R} y1="0" y2="0" stroke="var(--line)" />
    <line y1={-R} y2={R} x1="0" x2="0" stroke="var(--line)" />
    <circle cx={x} cy={y} r="9" fill={level ? "var(--ok)" : "var(--accent)"} opacity="0.85" />
  </svg>
  <dl class="kv mono">
    <dt>{tr("Pitch")}</dt><dd>{num(pitch, 3)}°</dd>
    <dt>{tr("Roll")}</dt><dd>{num(roll, 3)}°</dd>
    <dt class="small">{tr("Angle at Rim")}</dt><dd class="small muted">±{RANGE}°</dd>
  </dl>
</div>
