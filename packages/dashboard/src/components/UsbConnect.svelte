<script lang="ts">
  /** Connect a device by USB (the static site only, where the Hub runs inside the page). */
  import { tr } from "../lib/i18n.svelte";
  import { enc } from "../lib/api.svelte";
  import type { UsbHost, UsbStatus } from "../lib/usb";
  import sketch from "../../../sdk-arduino/examples/Usb/Usb.ino?raw";

  let { usb }: { usb: UsbHost } = $props();
  let s = $state<UsbStatus>({ state: "idle" });
  let asked = false;
  $effect(() =>
    usb.subscribe((v) => {
      s = v;
      // straight to tuning, but only after pressing the button here, not when coming back to this page
      if (v.state === "connected" && asked) location.hash = `#/device/${enc(v.deviceId)}/tune`;
    }),
  );
  function connect() {
    asked = true;
    void usb.connect();
  }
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

<h1>{tr("Connect a Device by USB")}</h1>
<p class="lead">{tr("The device talks to this page over the USB cable. Nothing is installed, and the readings stay in this browser. They are cleared when you reload the page.")}</p>

{#if s.state === "connected"}
  <p>{tr("{id} is connected.", { id: s.deviceId })}</p>
  <div class="row"><a class="btn" href={`#/device/${enc(s.deviceId)}/tune`}>{tr("Tune")}</a><button onclick={() => usb.disconnect()}>{tr("Disconnect")}</button></div>
{:else}
  <h2>{tr("1. Add Knobwire to your sketch and flash it")}</h2>
  <pre class="mono">{lines}</pre>
  <p class="small faint">{tr("Works on ESP32 boards. If the board has native USB (ESP32-S3, C3 and others), set USB CDC On Boot to Enabled in the Arduino IDE.")} <a href="https://github.com/ie3jp/knobwire/tree/main/packages/sdk-arduino" target="_blank" rel="noopener">{tr("Arduino library")}</a></p>
  <details class="small">
    <summary>{tr("Complete Sample Sketch")}</summary>
    <div class="code">
      <button class="copy small ghost" onclick={copy}>{copied ? tr("Copied") : tr("Copy")}</button>
      <pre class="mono tall">{sketch}</pre>
    </div>
  </details>

  <h2>{tr("2. Connect the cable and choose the port")}</h2>
  {#if !usb.supported}
    <p>{tr("This browser can’t use USB devices. Open this page in Chrome, Edge or Firefox (151 or later) on a computer.")}</p>
  {:else if s.state === "opening" || s.state === "waiting"}
    <div class="row"><span class="muted">{tr("Waiting for the device to connect…")}</span><button onclick={() => usb.disconnect()} disabled={s.state === "opening"}>{tr("Cancel")}</button></div>
    {#if s.state === "waiting" && s.silent}
      <p>{tr("The port is open, but no Knobwire device has answered. Check these:")}</p>
      <ul>
        <li>{tr("You chose this board’s port")}</li>
        <li>{tr("The sketch calls Serial.begin(115200) and Knobwire.start(Serial), and loop() calls Knobwire.update()")}</li>
        <li>{tr("USB CDC On Boot is Enabled, if the board has native USB")}</li>
      </ul>
    {/if}
  {:else}
    <button class="primary" onclick={connect}>{tr("Choose Port…")}</button>
    {#if s.state === "failed"}
      <div class="err">
        {#if s.why === "busy"}{tr("Couldn’t open the port. If the Serial Monitor or another program is using it, close that and try again.")}
        {:else if s.why === "wrong_secret"}{tr("The device uses a different secret. Remove cfg.deviceId and cfg.secret from the sketch, or give the device another ID.")}
        {:else if s.why === "lost"}{tr("The connection to the device was lost. Check the cable and connect again.")}
        {:else}{tr("Couldn’t connect ({detail}).", { detail: s.detail ?? "" })}{/if}
      </div>
    {/if}
  {/if}
{/if}

<style>
  h1 { margin-bottom: 8px; }
  h2 { font-size: var(--fs-md); margin: 28px 0 10px; }
  .lead { color: var(--muted); line-height: 1.7; margin: 0 0 8px; }
  p, ul { line-height: 1.7; }
  p.small { margin: 8px 0; }
  ul { padding-left: 20px; margin: 4px 0 0; }
  .row { display: flex; align-items: center; gap: var(--sp-4); }
  .btn { display: inline-block; padding: 8px 16px; border-radius: var(--r-md); background: var(--accent-strong); color: #fff; }
  .btn:hover { text-decoration: none; }
  .err { margin-top: 12px; }
  .code { position: relative; margin-top: 8px; }
  .copy { position: absolute; top: 6px; right: 6px; }
  pre { margin: 0; padding: 12px 14px; background: var(--code-bg); border-radius: var(--r-md); overflow-x: auto; white-space: pre; font-size: var(--fs-sm); }
  pre.tall { max-height: 360px; overflow-y: auto; padding-top: 40px; }
</style>
