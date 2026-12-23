<script lang="ts">
  /**
   * On a device page of the static site: release the USB port (it must be free to flash the board),
   * or open it again.
   */
  import { tr } from "../lib/i18n.svelte";
  import type { UsbHost, UsbStatus } from "../lib/usb";

  let { usb, id, online }: { usb: UsbHost; id: string; online: boolean } = $props();
  let s = $state<UsbStatus>({ state: "idle" });
  $effect(() => usb.subscribe((v) => (s = v)));
  const mine = $derived(s.state === "connected" && s.deviceId === id);

  async function reconnect() {
    // the connect screen shows the progress, and what to check when it fails
    location.hash = "#/setup";
    if (await usb.canReconnect()) void usb.connect({ again: true });
  }
</script>

{#if mine}
  <button class="small" onclick={() => usb.disconnect()} title={tr("Frees the port so that you can flash the board.")}>{tr("Disconnect USB")}</button>
{:else if !online && s.state !== "connected"}
  <button class="small primary" onclick={reconnect}>{tr("Connect by USB")}</button>
{/if}
