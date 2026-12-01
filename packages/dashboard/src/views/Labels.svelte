<script lang="ts">
  import { tr } from "../lib/i18n.svelte";
  /** Display names kept on the Hub: they win over the names the device declares (no reflash needed). */
  import NameEdit from "../components/NameEdit.svelte";
  import { groupTitle } from "../lib/labels";
  import type { DeviceSchema } from "../lib/types";

  type Kind = "param" | "metric" | "action";
  type Item = { id: string; name?: string; device_name?: string | null };
  let { id, schema, onchange, narrow = false }: { id: string; schema: DeviceSchema; onchange: () => void; narrow?: boolean } = $props();

  const groups = $derived(
    ([
      { kind: "param", items: schema.params },
      { kind: "metric", items: schema.metrics },
      { kind: "action", items: schema.actions },
    ] as { kind: Kind; items: Item[] }[]).filter((g) => g.items.length),
  );
  const changed = $derived(groups.reduce((n, g) => n + g.items.filter((x) => x.device_name !== undefined).length, 0));
</script>

<div class="labels" class:narrow>
  {#each groups as g (g.kind)}
    <h3>{groupTitle(g.kind)}</h3>
    <ul>
      {#each g.items as x (x.id)}
        <li class:changed={x.device_name !== undefined}>
          <span class="nm"><NameEdit device={id} kind={g.kind} id={x.id} name={x.name} deviceName={x.device_name} onsaved={onchange} /></span>
          <span class="key mono">{x.id}</span>
        </li>
      {/each}
    </ul>
  {/each}
  {#if changed}<p class="small faint foot">{tr("Names changed on the Hub: {n}", { n: changed })}</p>{/if}
</div>

<style>
  .labels { max-width: 720px; }
  h3 { margin: 20px 0 4px; }
  h3:first-child { margin-top: 0; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: grid; grid-template-columns: minmax(0, 1fr) 180px; gap: var(--sp-3); align-items: center; min-height: 36px; border-bottom: 1px solid var(--line); }
  li:last-child { border-bottom: 0; }
  .nm { min-width: 0; display: flex; align-items: center; gap: var(--sp-2); }
  li.changed .nm::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: var(--accent); flex: none; margin-left: -12px; margin-right: -2px; }
  .key { font-size: var(--fs-sm); color: var(--faint); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; text-align: right; }
  .foot { margin: var(--sp-3) 0 0; }
  .narrow li { grid-template-columns: minmax(0, 1fr); gap: 0; padding: var(--sp-1) 0; min-height: 0; border-bottom: 0; }
  .narrow .key { text-align: left; font-size: var(--fs-xs); }
  .narrow h3 { margin-top: var(--sp-4); }
  @media (max-width: 600px) {
    li { grid-template-columns: minmax(0, 1fr) auto; padding: 6px 0; }
    .key { grid-column: 1 / -1; margin-top: -6px; text-align: left; }
  }
</style>
