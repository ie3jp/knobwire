<script lang="ts">
  import { tr } from "../lib/i18n.svelte";
  import { api, auth, enc, get, show } from "../lib/api.svelte";
  import { poll } from "../lib/poll.svelte";
  import { dateTime } from "../lib/format";
  import type { Approval } from "../lib/types";
  import { approvalKindLabel, approvalStatusLabel } from "../lib/labels";

  const list = poll(() => get<{ approvals: Approval[] }>("/approvals").then((r) => r.approvals), 2000);
  let msg = $state<Record<string, unknown>>({});
  const isAdmin = $derived(auth.scopes.includes("admin"));

  async function decide(a: Approval, d: "approve" | "reject") {
    try {
      const r = await api<{ status: string; result?: unknown }>("POST", `/approvals/${enc(a.id)}/${d}`);
      // the status in words; the command's raw result stays in the tooltip
      const result = r.data.result !== undefined ? JSON.stringify(r.data.result) : "";
      msg[a.id] = Object.assign(() => approvalStatusLabel(r.data.status), { result });
    } catch (e) {
      msg[a.id] = e;
    }
    void list.refresh();
  }
</script>

<h1>{tr("Approvals")}</h1>
<p class="muted">{tr("When an AI agent or another client tries a change that needs care (a reboot, or a parameter or command marked as needing approval), it waits here. Nothing runs until you click Approve and Run. Requests expire after 10 minutes.")}</p>
{#if !isAdmin}<div class="note">{tr("Only an admin can approve. Approve from an admin browser.")}</div>{/if}
{#if list.error}<div class="err">{list.error}</div>{/if}
{#if list.data && list.data.length === 0}
<div class="panel"><p class="muted" style="margin:0">{tr("No requests are waiting.")}</p></div>
{:else}
<div class="panel">
  <table>
    <thead><tr><th>{tr("Time")}</th><th>{tr("Kind")}</th><th>{tr("Device")}</th><th>{tr("Target")}</th><th>{tr("Details")}</th><th>{tr("Requested By")}</th><th>{tr("Status")}</th><th></th></tr></thead>
    <tbody>
      {#each list.data ?? [] as a (a.id)}
        <tr>
          <td class="small">{dateTime(a.created_at)}</td>
          <td>{approvalKindLabel(a.kind)}</td>
          <td class="mono">{a.device_id}</td>
          <td class="mono">{a.target}</td>
          <td class="mono small">{JSON.stringify(a.args)}</td>
          <td class="small">{a.requested_by.name} <span class="muted">{tr("via {via}", { via: a.requested_by.via })}</span></td>
          <td><span class="badge" class:warn={a.status === "pending"} class:ok={a.status === "approved"} class:bad={a.status === "rejected" || a.status === "failed"} title={a.error ? `${a.error.code}: ${a.error.message}` : ""}>{approvalStatusLabel(a.status)}</span></td>
          <td class="row" style="flex-wrap: nowrap">
            {#if a.status === "pending"}
              <button class="primary small" disabled={!isAdmin} onclick={() => decide(a, "approve")}>{tr("Approve and Run")}</button>
              <button class="small" disabled={!isAdmin} onclick={() => decide(a, "reject")}>{tr("Reject")}</button>
            {/if}
            {#if msg[a.id]}<span class="small" title={(msg[a.id] as { result?: string }).result ?? ""}>{show(msg[a.id])}</span>{/if}
          </td>
        </tr>
      {/each}
    </tbody>
  </table>
</div>
{/if}
