<script lang="ts">
  import { tr } from "../lib/i18n.svelte";
  import { SAMPLE_PATH, sampleSketch } from "../lib/sample";

  const code = sampleSketch();
  let copied = $state(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      copied = true;
      setTimeout(() => (copied = false), 1500);
    } catch {
      /* clipboard blocked: the text can still be selected */
    }
  }
</script>

<div class="wrap">
  <h1>{tr("Sample Code")}</h1>
  <p class="muted">{tr("A complete sketch for an ESP32. It smooths a sensor reading and turns an output on above a threshold. From Knobwire you can change the smoothing, the threshold and the hysteresis while it runs, and compare the readings before and after each change.")}</p>

  <h2>{tr("What You Need")}</h2>
  <ul>
    <li>{tr("An ESP32 board, with arduino-esp32 2.0.x in the Arduino IDE")}</li>
    <li>{tr("The Knobwire library ({path} in the repository)", { path: "packages/sdk-arduino" })}</li>
    <li>{tr("A sensor or a potentiometer on GPIO 34 (any 0–3.3 V signal)")}</li>
  </ul>

  <h2>{tr("Steps")}</h2>
  <ol>
    <li>{tr("Register the device on the Hub and copy the secret it shows.")} <a href="#/setup">{tr("Add Device")}</a></li>
    <li>{tr("Fill in the five settings at the top of the sketch: Wi-Fi name and password, the Hub address, the device ID and the secret.")}</li>
    <li>{tr("Flash the board. The device appears on the Devices screen when it connects.")}</li>
  </ol>

  <div class="code">
    <div class="bar">
      <span class="mono small faint">{SAMPLE_PATH}</span>
      <button class="small ghost" onclick={copy}>{copied ? tr("Copied") : tr("Copy")}</button>
    </div>
    <pre class="mono">{code}</pre>
  </div>
</div>

<style>
  .wrap { max-width: 860px; }
  h1 { margin-bottom: 8px; }
  h2 { font-size: var(--fs-md); margin: 24px 0 8px; }
  p { line-height: 1.7; margin: 0; }
  ul, ol { margin: 0; padding-left: 20px; line-height: 1.8; }
  .code { margin-top: 24px; border-radius: var(--r-md); background: var(--code-bg); overflow: hidden; }
  .bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 6px 6px 14px; border-bottom: 1px solid var(--line); }
  .bar span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  pre { margin: 0; padding: 12px 14px; overflow-x: auto; white-space: pre; font-size: var(--fs-sm); line-height: 1.55; }
</style>
