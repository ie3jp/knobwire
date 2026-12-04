<script lang="ts">
  import { tr } from "../lib/i18n.svelte";
  import { untrack } from "svelte";
  import { api, auth, enc, show, type Msg } from "../lib/api.svelte";
  import ValueInput from "../components/ValueInput.svelte";
  import ApprovalNote from "../components/ApprovalNote.svelte";
  import type { ActionDef, DeviceSchema, Scalar } from "../lib/types";

  let { id, schema, online, compact = false }: { id: string; schema: DeviceSchema; online: boolean; compact?: boolean } = $props();

  type Out = { ok: boolean; text: Msg; approval?: { id: string; kind: string; target: string } };
  const defaults = (a: ActionDef) => Object.fromEntries((a.args ?? []).filter((x) => x.default !== undefined).map((x) => [x.id, x.default!]));
  let args = $state<Record<string, Record<string, Scalar>>>(untrack(() => Object.fromEntries(schema.actions.map((a) => [a.id, defaults(a)]))));
  let out = $state<Record<string, Out>>({});
  let busy = $state<Record<string, boolean>>({});

  const argsOf = (a: ActionDef) => args[a.id] ?? {};
  // An admin here is the person who would approve, so a risky command only asks "are you sure"
  // on this screen and then runs (the Hub does the same check). Others request an approval.
  const isAdmin = $derived(auth.scopes.includes("admin"));
  let asking = $state<string | null>(null);

  async function invoke(key: string, path: string, body?: unknown) {
    asking = null;
    busy[key] = true;
    delete out[key];
    const t0 = performance.now();
    try {
      const r = await api<{ result?: unknown; approval?: Out["approval"] }>("POST", path, body);
      const ms = Math.round(performance.now() - t0);
      out[key] = r.data.approval
        ? { ok: true, text: "", approval: r.data.approval }
        : key === "__reboot"
          ? { ok: true, text: () => tr("Restarting the device.") }
          : { ok: true, text: `${JSON.stringify(r.data.result ?? null)}  (${ms} ms)` };
    } catch (e) {
      out[key] = { ok: false, text: e };
    } finally {
      busy[key] = false;
    }
  }
</script>

{#if !online}<div class="note">{tr("The device is offline, so this can’t run.")}</div>{/if}
<div class={compact ? "one" : "grid"}>
  {#each schema.actions as a (a.id)}
    <div class="panel" class:cmd={compact} style="margin: 0">
      <div class="row"><h2 style="margin: 0" class="mono">{a.id}</h2>{#if a.confirm && !isAdmin}<span class="badge warn">{tr("Needs approval")}</span>{/if}</div>
      {#if a.name}<div>{a.name}</div>{/if}
      {#if a.desc}<p class="muted small">{a.desc}</p>{/if}
      {#if a.preconditions}<div class="note small">{tr("Preconditions: {p}", { p: a.preconditions })}</div>{/if}
      {#each a.args ?? [] as d (d.id)}
        <div class="row small" style="margin: 6px 0">
          <span class="mono grow">{d.id}{d.unit ? ` (${d.unit})` : ""}</span>
          <ValueInput def={d} value={argsOf(a)[d.id] ?? null} onchange={(v) => (args[a.id] = { ...argsOf(a), [d.id]: v })} />
        </div>
      {/each}
      <div class="row" style="margin-top: 8px">
        {#if asking === a.id}
          <span class="small">{tr("Run {name} now?", { name: a.name ?? a.id })}</span>
          <button class="danger" disabled={!online || busy[a.id]} onclick={() => invoke(a.id, `/devices/${enc(id)}/actions/${enc(a.id)}`, { args: argsOf(a) })}>{tr("Run")}</button>
          <button class="ghost" onclick={() => (asking = null)}>{tr("Cancel")}</button>
        {:else}
          <button class={a.confirm ? "danger" : "primary"} disabled={!online || busy[a.id]} onclick={() => (a.confirm && isAdmin ? (asking = a.id) : invoke(a.id, `/devices/${enc(id)}/actions/${enc(a.id)}`, { args: argsOf(a) }))}>
            {busy[a.id] ? tr("Running…") : a.confirm && !isAdmin ? tr("Request Approval") : tr("Run")}
          </button>
        {/if}
        {#if a.timeout_ms}<span class="muted small">{tr("Timeout {ms} ms", { ms: a.timeout_ms })}</span>{/if}
      </div>
      {#if out[a.id]?.approval}<ApprovalNote approval={out[a.id]!.approval!} />
      {:else if out[a.id]}<div class={out[a.id]!.ok ? "okmsg mono" : "err"}>{show(out[a.id]!.text)}</div>{/if}
    </div>
  {/each}
  <div class="panel" class:cmd={compact} style="margin: 0">
    <div class="row"><h2 style="margin: 0">{tr("Reboot")}</h2>{#if !isAdmin}<span class="badge warn">{tr("Needs approval")}</span>{/if}</div>
    {#if isAdmin}
      <p class="muted small">{tr("Restarts the device. Values not saved to the device go back to their saved values.")}</p>
      {#if asking === "__reboot"}
        <div class="row">
          <span class="small">{tr("Restart the device now?")}</span>
          <button class="danger" disabled={!online || busy["__reboot"]} onclick={() => invoke("__reboot", `/devices/${enc(id)}/reboot`)}>{tr("Reboot")}</button>
          <button class="ghost" onclick={() => (asking = null)}>{tr("Cancel")}</button>
        </div>
      {:else}
        <button class="danger" disabled={!online || busy["__reboot"]} onclick={() => (asking = "__reboot")}>{busy["__reboot"] ? tr("Running…") : tr("Reboot")}</button>
      {/if}
    {:else}
      <p class="muted small">{tr("Reboots the device. It runs only after an admin approves it on the Approvals screen.")}</p>
      <button class="danger" disabled={!online || busy["__reboot"]} onclick={() => invoke("__reboot", `/devices/${enc(id)}/reboot`)}>{tr("Request Approval")}</button>
    {/if}
    {#if out["__reboot"]?.approval}<ApprovalNote approval={out["__reboot"]!.approval!} />
    {:else if out["__reboot"]}<div class={out["__reboot"]!.ok ? "okmsg" : "err"}>{show(out["__reboot"]!.text)}</div>{/if}
  </div>
</div>

<style>
  .one { display: grid; gap: 2px; }
  .cmd { background: transparent; border: 0; box-shadow: none; padding: 10px 10px 12px; border-radius: var(--r-md); }
  .cmd:hover { background: var(--panel3); }
  .cmd h2 { font-size: var(--fs-md); }
</style>
