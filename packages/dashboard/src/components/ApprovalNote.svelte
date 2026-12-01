<script lang="ts">
  import { tr } from "../lib/i18n.svelte";
  import { approvalKindLabel } from "../lib/labels";
  let { approval }: { approval: { id: string; kind: string; target: string } } = $props();
  // One sentence per key so each language keeps its own word order and punctuation; the
  // screen name is cut out of the translated text and shown as a link.
  const LINK = "{approvals}";
  const parts = $derived(tr("It runs after an admin approves it on the {approvals} screen (ID {id}).", { id: approval.id }).split(LINK));
</script>

<div class="note">
  {tr("Waiting for approval: this operation ({kind}, {target}) needs a safety check, so it hasn’t run yet.", { kind: approvalKindLabel(approval.kind), target: approval.target })}
  {parts[0]}<a href="#/approvals">{tr("Approvals")}</a>{parts[1] ?? ""}
</div>
