<script lang="ts">
  /** Connect a device by USB (the static site only, where the Hub runs inside the page). */
  import { tr } from "../lib/i18n.svelte";
  import { enc } from "../lib/api.svelte";
  import type { UsbHost, UsbStatus } from "../lib/usb";
  import sketch from "../../../sdk-arduino/examples/Usb/Usb.ino?raw";

  let { usb }: { usb: UsbHost } = $props();
  let s = $state<UsbStatus>({ state: "idle" });
  let again = $state(false);
  let shown = false;
  $effect(() =>
    usb.subscribe((v) => {
      // straight to tuning when a device connects here, but not when coming back to this page
      if (shown && v.state === "connected" && s.state !== "connected") location.hash = `#/device/${enc(v.deviceId)}/tune`;
      shown = true;
      s = v;
      if (v.state === "idle" || v.state === "failed") void usb.canReconnect().then((y) => (again = y));
    }),
  );
  const lines = `#include <Knobwire.h>\n\n// setup()\nSerial.begin(115200);\nKnobwire.param("alpha", &alpha).range(0, 1);\nsmoothed = &Knobwire.metric("smoothed").rate(100);\nKnobwire.start(Serial);\n\n// loop()\nsmoothed->push(filtered);\nKnobwire.update();`;
  let copied = $state(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(sketch);
      copied = true;
      setTimeout(() => (copied = false), 1500);
    } catch {
      /* clipboard blocked: the text is selectable */
    }
  }
</script>

<h1>{tr("Connect by USB")}</h1>
<div class="split">
  <aside class="pane" aria-label={tr("Connection")}>
    {#if s.state === "connected"}
      <p class="st"><span class="dot on"></span>{tr("{id} is connected.", { id: s.deviceId })}</p>
      <div class="acts"><a class="btn primary" href={`#/device/${enc(s.deviceId)}/tune`}>{tr("Tune")}</a><button onclick={() => usb.disconnect()}>{tr("Disconnect USB")}</button></div>
      <p class="small faint">{tr("To flash the board, disconnect first so that the port is free.")}</p>
    {:else if !usb.supported}
      <p>{tr("This browser can’t use USB devices. Open this page in Chrome, Edge or Firefox (151 or later) on a computer.")}</p>
    {:else if s.state === "opening" || s.state === "waiting"}
      <p role="status">{tr("Waiting for the device to connect…")}</p>
      <div class="acts"><button onclick={() => usb.disconnect()} disabled={s.state === "opening"}>{tr("Cancel")}</button></div>
      {#if s.state === "waiting" && s.silent}
        <p>{tr("The port is open, but no Knobwire device has answered. Check these:")}</p>
        <ul>
          <li>{tr("You chose this board’s port")}</li>
          <li>{tr("The sketch calls Serial.begin(115200) and Knobwire.start(Serial), and loop() calls Knobwire.update()")}</li>
          <li>{tr("USB CDC On Boot is Enabled, if the board has native USB")}</li>
        </ul>
      {/if}
    {:else}
      {#if s.state === "failed"}
        <div class="err" role="alert">
          {#if s.why === "busy"}{tr("Couldn’t open the port. If the Serial Monitor or another program is using it, close that and try again.")}
          {:else if s.why === "wrong_secret"}{tr("The device uses a different secret. Remove cfg.deviceId and cfg.secret from the sketch, or give the device another ID.")}
          {:else if s.why === "lost"}{tr("The connection to the device was lost. Check the cable and connect again.")}
          {:else}{tr("Couldn’t connect ({detail}).", { detail: s.detail ?? "" })}{/if}
        </div>
      {:else}
        <p>{tr("Connect a board running Knobwire to this computer with a USB cable.")}</p>
      {/if}
      <div class="acts">
        {#if again}
          <button class="primary" onclick={() => usb.connect({ again: true })}>{tr("Reconnect")}</button>
          <button onclick={() => usb.connect()}>{tr("Choose Another Port…")}</button>
        {:else}
          <button class="primary" onclick={() => usb.connect()}>{tr("Choose Port…")}</button>
        {/if}
      </div>
    {/if}
    <p class="small faint">{tr("Nothing is installed, and the readings stay in this browser.")}</p>
  </aside>

  <section class="main">
    <h2>{tr("If the board doesn’t have Knobwire yet")}</h2>
    <p>{tr("Add these lines to your sketch and flash the board.")} <a href="https://github.com/ie3jp/knobwire/tree/main/packages/sdk-arduino" target="_blank" rel="noopener">{tr("Get the Arduino library")}</a></p>
    <pre class="mono">{lines}</pre>
    <details>
      <summary>{tr("Complete Sample Sketch")}</summary>
      <div class="code">
        <button class="copy small" onclick={copy}>{copied ? tr("Copied") : tr("Copy")}</button>
        <pre class="mono tall">{sketch}</pre>
      </div>
    </details>
    <p class="small faint">{tr("Works on ESP32 boards. If the board has native USB (ESP32-S3, C3 and others), set USB CDC On Boot to Enabled in the Arduino IDE.")}</p>
  </section>
</div>

<style>
  h1 { margin-bottom: var(--sp-5); }
  .main { min-width: 0; max-width: 720px; }
  .main h2 { margin: var(--sp-5) 0 var(--sp-1); }
  p, ul { line-height: 1.7; margin: 0 0 var(--sp-3); }
  ul { padding-left: var(--sp-5); }
  .pane > :last-child { margin: var(--sp-5) 0 0; }
  .st { overflow-wrap: anywhere; }
  .acts { display: flex; flex-wrap: wrap; gap: var(--sp-2); margin: var(--sp-4) 0; }
  .btn:hover { text-decoration: none; }
  .err { line-height: 1.7; }
  details { margin: var(--sp-3) 0; }
  .code { position: relative; margin-top: var(--sp-2); }
  .copy { position: absolute; top: var(--sp-2); right: var(--sp-2); }
  pre { margin: 0; padding: var(--sp-4); background: var(--code-bg); border-radius: var(--r-md); overflow-x: auto; white-space: pre; font-size: var(--fs-sm); }
  pre.tall { max-height: 420px; overflow-y: auto; }
</style>
