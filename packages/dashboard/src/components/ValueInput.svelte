<script lang="ts">
  import type { ParamDef, Scalar } from "../lib/types";

  interface Props {
    def: Pick<ParamDef, "id" | "type" | "min" | "max" | "step" | "options" | "readonly" | "name">;
    value: Scalar | null;
    onchange: (v: Scalar) => void;
  }
  let { def, value, onchange }: Props = $props();
  const label = $derived(def.name ?? def.id);
</script>

{#if def.type === "bool"}
  <input type="checkbox" aria-label={label} checked={value === true} disabled={def.readonly} onchange={(e) => onchange(e.currentTarget.checked)} />
{:else if def.type === "enum"}
  <select aria-label={label} value={value ?? ""} disabled={def.readonly} onchange={(e) => onchange(e.currentTarget.value)}>
    {#each def.options ?? [] as o (o)}<option value={o}>{o}</option>{/each}
  </select>
{:else if def.type === "string"}
  <input type="text" aria-label={label} value={value ?? ""} disabled={def.readonly} onchange={(e) => onchange(e.currentTarget.value)} />
{:else}
  <input
    type="number"
    aria-label={label}
    style="width: 120px"
    value={value ?? ""}
    min={def.min}
    max={def.max}
    step={def.step ?? (def.type === "i32" ? 1 : "any")}
    disabled={def.readonly}
    onchange={(e) => {
      const n = e.currentTarget.valueAsNumber;
      if (Number.isFinite(n)) onchange(n);
    }}
  />
{/if}
