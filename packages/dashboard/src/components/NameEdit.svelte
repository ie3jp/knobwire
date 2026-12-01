<script lang="ts">
  import { tr } from "../lib/i18n.svelte";
  /**
   * A display name that can be renamed in place: the name is plain text, a pencil appears on hover/focus,
   * click it (or the name) to type. Enter saves, Esc cancels, empty goes back to the device's name.
   * The Hub keeps the override; the key never changes.
   */
  import { api, enc, errText } from "../lib/api.svelte";

  interface Props {
    device: string;
    kind: "param" | "metric" | "action";
    id: string;
    name?: string;
    /** set when the Hub overrides the name: the name the device itself declares (null = it declares none) */
    deviceName?: string | null;
    onsaved: () => void;
    /** extra class on the text, so callers keep their own typography */
    cls?: string;
  }
  let { device, kind, id, name, deviceName, onsaved, cls = "" }: Props = $props();

  const overridden = $derived(deviceName !== undefined);
  const original = $derived((overridden ? deviceName : name) ?? id);
  let editing = $state(false);
  let busy = $state(false);
  let err = $state<unknown>("");
  let input = $state<HTMLInputElement | null>(null);

  async function save(v: string | null) {
    busy = true;
    err = "";
    try {
      await api("PUT", `/devices/${enc(device)}/labels`, { kind, key: id, name: v });
      editing = false;
      onsaved();
    } catch (e) {
      err = e;
    } finally {
      busy = false;
    }
  }
  function done(el: HTMLInputElement) {
    if (!editing || busy) return;
    const v = el.value.trim();
    if (v === (name ?? "")) return void (editing = false);
    void save(!v || v === original ? null : v);
  }
  $effect(() => {
    if (editing && input) (input.focus(), input.select());
  });
</script>

{#if editing}
  <span class="ne editing">
    <input
      bind:this={input}
      class={cls}
      style:width={`${Math.min(28, Math.max(8, [...(name ?? original)].reduce((n, c) => n + (c.charCodeAt(0) > 0x2e7f ? 2 : 1), 0) + 3))}ch`}
      value={name ?? ""}
      placeholder={original}
      maxlength="80"
      disabled={busy}
      aria-label={tr("Display name for {name}", { name: original })}
      onblur={(e) => done(e.currentTarget)}
      onkeydown={(e) => {
        if (e.key === "Enter") done(e.currentTarget);
        if (e.key === "Escape") editing = false;
      }}
    />
    {#if overridden}<button type="button" class="reset small" onmousedown={(e) => e.preventDefault()} onclick={() => save(null)} title={tr("Go back to the device’s name \"{name}\"", { name: original })}>{tr("Reset")}</button>{/if}
  </span>
{:else}
  <span class="ne">
    <button type="button" class={`txt ${cls}`} onclick={() => (editing = true)} title={overridden ? tr("Original name: {name} ({id})", { name: original, id }) : id}>{name ?? id}</button>
    <button type="button" class="pen" onclick={() => (editing = true)} aria-label={tr("Rename {name}", { name: name ?? id })}>
      <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M11.3 1.9a1.5 1.5 0 0 1 2.1 0l.7.7a1.5 1.5 0 0 1 0 2.1L5.6 13.2 2 14l.8-3.6z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" /></svg>
    </button>
  </span>
{/if}
{#if err}<span class="err small">{errText(err)}</span>{/if}

<style>
  .ne { display: inline-flex; align-items: center; gap: var(--sp-1); min-width: 0; max-width: 100%; }
  .txt { all: unset; cursor: text; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; border-radius: var(--r-xs); }
  .txt:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .pen { all: unset; cursor: pointer; display: inline-grid; place-items: center; width: 24px; height: 24px; border-radius: var(--r-sm); color: var(--faint); opacity: 0; flex: none; }
  .ne:hover .pen, .pen:focus-visible { opacity: 1; }
  .pen:hover { color: var(--text); background: var(--line); }
  .pen:focus-visible { outline: 2px solid var(--accent); }
  @media (hover: none) { .pen { opacity: 1; } }
  .editing input { font: inherit; min-width: 0; max-width: 100%; padding: 2px 6px; margin: -3px -7px; }
  .reset { all: unset; cursor: pointer; color: var(--accent); white-space: nowrap; margin-left: 10px; font-size: var(--fs-sm); }
</style>
