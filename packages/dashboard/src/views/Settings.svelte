<script lang="ts">
  import { api, auth, errText, get, setToken } from "../lib/api.svelte";
  import { listOf, tr } from "../lib/i18n.svelte";
  import { scopeLabel } from "../lib/labels";
  import type {} from "../lib/usb";
  import LangSwitch from "../components/LangSwitch.svelte";

  /** the static site: the Hub is this page, so there is nothing to disconnect from or give access to */
  const page = window.knobwireData;
  let asking = $state(false);
  let input = $state(auth.token);
  // kept untranslated and worded when shown, so it follows a language switch
  let status = $state<{ ok: true; name: string; scopes: string[] } | { ok: false; error: unknown } | null>(null);
  let tokens = $state<{ id: string; name: string; scopes: string[] }[] | null>(null);
  let newName = $state("");
  let newScopes = $state<string[]>(["read"]);
  let created = $state<{ id: string; token: string } | null>(null);
  let err = $state<unknown>("");
  const isAdmin = $derived(auth.scopes.includes("admin"));

  async function save() {
    setToken(input);
    try {
      const w = await get<{ name: string; scopes: string[] }>("/whoami");
      Object.assign(auth, w);
      status = { ok: true, name: w.name, scopes: w.scopes };
    } catch (e) {
      status = { ok: false, error: e };
    }
  }
  function disconnect() {
    setToken("");
    Object.assign(auth, { name: "", scopes: [] });
    location.hash = "#/";
  }
  const roleLabel = (sc: string[]) => (sc.includes("admin") ? tr("Admin") : sc.includes("execute") ? tr("Operate and run") : sc.includes("write") ? tr("Change") : tr("View only"));
  async function loadTokens() {
    try {
      tokens = (await get<{ tokens: { id: string; name: string; scopes: string[] }[] }>("/admin/tokens")).tokens;
    } catch (e) {
      err = e;
    }
  }
  $effect(() => {
    if (isAdmin) void loadTokens();
  });
  async function createToken() {
    err = "";
    try {
      created = (await api<{ id: string; token: string }>("POST", "/admin/tokens", { name: newName, scopes: newScopes })).data;
      newName = "";
      void loadTokens();
    } catch (e) {
      err = e;
    }
  }
  async function revoke(id: string) {
    try {
      await api("DELETE", `/admin/tokens/${encodeURIComponent(id)}`);
    } catch (e) {
      err = e;
    }
    void loadTokens();
  }
</script>

<h1>{tr("Settings")}</h1>
<div class="panel">
  <h2>{tr("This Browser")}</h2>
  {#if !page}
  <div class="row">
    <span class="dot on"></span>
    <span class="grow">{tr("Connected to the Hub at {host}", { host: location.host })} · {roleLabel(auth.scopes)}</span>
    <button class="small" onclick={disconnect}>{tr("Disconnect")}</button>
  </div>
  {/if}
  <div class="row" style="margin-top: 12px">
    <span class="grow">{tr("Language")}</span>
    <LangSwitch />
  </div>
  {#if page}
    <div class="row" style="margin-top: 12px">
      <span class="saved">{page.saved ? tr("Records and settings are saved in this browser. The charts’ past readings are not.") : tr("Records and settings in this tab are not saved.")}</span>
      {#if page.saved}<button onclick={() => (asking = true)}>{tr("Delete Saved Data…")}</button>{/if}
    </div>
    {#if asking}
      <div class="row" style="margin-top: 12px" role="group" aria-label={tr("Delete Saved Data…")}>
        <span class="saved">{tr("Delete all records, change history and device names from this browser? This can’t be undone.")}</span>
        <button onclick={() => (asking = false)}>{tr("Cancel")}</button>
        <button class="danger" onclick={() => page.clear()}>{tr("Delete")}</button>
      </div>
    {/if}
  {:else}
  <details class="small" style="margin-top: 12px">
    <summary>{tr("Switch Access Token")}</summary>
    <div class="row" style="margin-top: 8px">
      <input class="grow mono" type="password" bind:value={input} placeholder="plt_…" aria-label={tr("Access token")} autocomplete="off" />
      <button onclick={save}>{tr("Switch")}</button>
    </div>
    {#if status}<div class={status.ok ? "okmsg" : "err"}>{status.ok ? tr("Connected as {name} ({scopes})", { name: status.name, scopes: listOf(status.scopes.map(scopeLabel)) }) : errText(status.error)}</div>{/if}
  </details>
  {/if}
</div>

{#if isAdmin && !page}
  <details class="panel">
    <summary><h2 style="display:inline">{tr("Access for Other Tools and Browsers")}</h2></summary>
    <p class="muted small">{tr("Access tokens used by the CLI, AI agents and others. Revoke a token you no longer need and it stops working.")}</p>
    {#if err}<div class="err">{errText(err)}</div>{/if}
    <table>
      <thead><tr><th>{tr("Name")}</th><th>{tr("Permissions")}</th><th></th></tr></thead>
      <tbody>
        {#each tokens ?? [] as t (t.id)}
          <tr><td>{t.name} <span class="faint mono small">{t.id}</span></td><td title={listOf(t.scopes.map(scopeLabel))}>{roleLabel(t.scopes)}</td><td><button class="danger small" onclick={() => revoke(t.id)}>{tr("Revoke")}</button></td></tr>
        {/each}
      </tbody>
    </table>
    <div class="row" style="margin-top: 10px">
      <input bind:value={newName} placeholder={tr("Name (e.g. claude-code)")} aria-label={tr("Token Name")} />
      {#each ["read", "write", "execute", "admin"] as s (s)}<label class="row small" style="gap: 4px" title={s}><input type="checkbox" bind:group={newScopes} value={s} />{scopeLabel(s)}</label>{/each}
      <button onclick={createToken} disabled={!newName || newScopes.length === 0}>{tr("Create")}</button>
    </div>
    {#if created}<div class="okmsg">{tr("Created. This value will not be shown again:")} <code>{created.token}</code></div>{/if}
  </details>
{/if}

<style>
  .saved { flex: 1 1 260px; }
</style>
