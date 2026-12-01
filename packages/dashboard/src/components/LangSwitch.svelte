<script lang="ts">
  import { i18n, setLang, type Lang } from "../lib/i18n.svelte";
  const LANGS: [Lang, string][] = [
    ["en", "English"],
    ["ja", "日本語"],
  ];
</script>

<div class="seg" role="radiogroup" aria-label="Language / 言語">
  {#each LANGS as [l, name] (l)}
    <button role="radio" aria-checked={i18n.lang === l} class:on={i18n.lang === l} onclick={() => setLang(l)} lang={l}>{name}</button>
  {/each}
</div>

<style>
  .seg { display: inline-flex; gap: 2px; padding: 2px; border-radius: var(--r-md); background: var(--fill); }
  .seg button { border: 0; border-radius: var(--r-sm); background: transparent; color: var(--muted); padding: 4px 10px; font-size: var(--fs-sm); }
  .seg button.on { background: var(--panel); color: var(--text); }
</style>
