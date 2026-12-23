<script lang="ts">
  import { tr } from "../lib/i18n.svelte";
  /** First run: claim the admin token with the one-time link, register a device, wait for it. */
  import { ApiError, api, auth, enc, errText, get, setToken } from "../lib/api.svelte";
  import { route } from "../lib/router.svelte";
  import type { DeviceSummary } from "../lib/types";
  import DeviceRow from "../components/DeviceRow.svelte";
  import UsbConnect from "../components/UsbConnect.svelte";
  import LangSwitch from "../components/LangSwitch.svelte";
  import { sampleSketch } from "../lib/sample";
  import type {} from "../lib/usb";

  const code = $derived(route.query.get("code") ?? "");
  type SetupInfo = { needed: boolean; claimable: boolean; local?: boolean; device?: { port: number; path: string } | null };
  let setup = $state<SetupInfo | null>(null);
  let err = $state<unknown>("");
  let claiming = $state(false);
  const isAdmin = $derived(auth.scopes.includes("admin"));

  $effect(() => {
    fetch("/api/v1/setup")
      .then((r) => r.json())
      .then((s: SetupInfo) => (setup = s))
      .catch((e) => (err = e));
  });

  /** Ask the Hub for a token: with the link's code, or with one click on the Hub's own machine. */
  async function connect(how: "code" | "local") {
    claiming = true;
    err = "";
    try {
      const r = await fetch(how === "code" ? "/api/v1/setup/claim" : "/api/v1/setup/local", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(how === "code" ? { code } : {}),
      });
      const body = (await r.json()) as { token?: string; name?: string; error?: { code: string; message?: string } };
      // kept as an ApiError and worded when shown (errText), so it follows a language switch
      if (!r.ok || !body.token) throw new ApiError(r.status, body.error?.code ?? `http_${r.status}`, body.error?.message ?? r.statusText);
      setToken(body.token);
      Object.assign(auth, { name: body.name ?? "admin", scopes: ["admin"] });
      setup = { ...setup, needed: false, claimable: false };
    } catch (e) {
      err = e;
    } finally {
      claiming = false;
      // a used or bad code is useless: drop it from the address bar. Once connected, go to the
      // device list (this screen is only for connecting and adding devices).
      const to = auth.token ? "#/" : "#/setup";
      if (code || auth.token) {
        history.replaceState(null, "", to);
        Object.assign(route, { path: to.slice(1), query: new URLSearchParams() });
      }
    }
  }
  let manual = $state("");
  function useToken() {
    setToken(manual);
    manual = "";
  }

  // --- step 2: register a device ---
  let devId = $state("my-device-01");
  let devName = $state("");
  let created = $state<{ id: string; secret: string } | null>(null);
  let devErr = $state<unknown>("");
  async function addDevice() {
    devErr = "";
    try {
      created = (await api<{ id: string; secret: string }>("POST", "/admin/devices", { id: devId.trim(), name: devName.trim() || undefined })).data;
    } catch (e) {
      devErr = e;
    }
  }
  let devices = $state<DeviceSummary[]>([]);
  $effect(() => {
    if (!auth.token) return;
    const tick = () => get<{ devices: DeviceSummary[] }>("/devices").then((r) => (devices = r.devices)).catch(() => {});
    tick();
    const t = setInterval(tick, 1500);
    return () => clearInterval(t);
  });
  /** the device to start with: the one just registered, else the first online one */
  const ready = $derived(created ? devices.find((d) => d.id === created!.id && d.online) : devices.find((d) => d.online));
  const online = $derived(!!ready);
  let addAnother = $state(false);
  /** 1 register a device, 2 wait for it, 3 ready (only once this browser is connected) */
  const step = $derived(!created && (!devices.length || addAnother) ? 1 : !online ? 2 : 3);

  // --- optional: token for an AI agent (never admin) ---
  let agentToken = $state("");
  async function addAgent() {
    try {
      agentToken = (await api<{ token: string }>("POST", "/admin/tokens", { name: "ai-agent", scopes: ["read", "write", "execute"] })).data.token;
    } catch (e) {
      devErr = e;
    }
  }

  let copied = $state("");
  async function copy(k: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      copied = k;
      setTimeout(() => (copied = ""), 1500);
    } catch {
      /* clipboard blocked: the text is selectable */
    }
  }
  // the Hub says where devices connect; opened on localhost, the device needs this computer's LAN
  // address instead, which the browser can't know, so the sketch shows a placeholder to replace
  const devPort = $derived(setup?.device?.port ?? 7300);
  const devPath = $derived(setup?.device?.path ?? "/device/v1");
  // the in-browser demo site has no Hub at its address either
  const onLocalhost = location.hostname === "127.0.0.1" || location.hostname === "localhost" || "knobwireDemo" in window;
  const ipHint = $derived(tr("<this computer’s IP>"));
  const wsUrl = $derived(`ws://${onLocalhost ? ipHint : location.hostname}:${devPort}${devPath}`);
  const sketch = $derived(
    created
      ? `knobwire::Config cfg;\ncfg.deviceId = "${created.id}";\ncfg.secret = "${created.secret}";\nKnobwire.start(cfg, "${wsUrl}");`
      : "",
  );
  const fullSketch = $derived(created ? sampleSketch({ id: created.id, secret: created.secret, hubUrl: wsUrl }) : "");
  const mockCmd = $derived(created ? `npx tsx packages/mock-device/src/cli.ts --hub ws://127.0.0.1:${devPort}${devPath} --id ${created.id} --secret ${created.secret}` : "");
  const loginCmd = "pnpm hub login";
  const mcpCmd = $derived(agentToken ? `claude mcp add knobwire -e KNOBWIRE_TOKEN=${agentToken} -- npx tsx <knobwire>/packages/mcp/src/cli.ts` : "");
</script>

<div class="wrap" class:wide={!!auth.token && !!window.knobwireUsb}>
  {#if !auth.token}
    <!-- Not connected: say what this is and give one way in. -->
    <section class="connect">
      <div class="lang"><LangSwitch /></div>
      {#if setup?.needed}
        <h1>{tr("Get Started with Knobwire")}</h1>
        <p class="lead">{tr("First, connect this browser to the Knobwire Hub. You only need to do this once.")}</p>
      {:else}
        <h1>{tr("This Browser Isn’t Connected Yet")}</h1>
        <p class="lead">{tr("To see and tune devices, connect this browser to the Knobwire Hub. You only need to do this once.")}</p>
      {/if}

      {#if !setup}
        <p class="muted">{tr("Checking…")}</p>
      {:else if code}
        <button class="primary big" onclick={() => connect("code")} disabled={claiming}>{tr("Connect")}</button>
      {:else if setup.local}
        <button class="primary big" onclick={() => connect("local")} disabled={claiming}>{tr("Connect Browser")}</button>
      {:else}
        <div class="how">
          <p>{tr("In a terminal on the computer running the Hub, run this command. Open the link it prints in this browser to connect.")}</p>
          <div class="code">
            <button class="copy small ghost" onclick={() => copy("login", loginCmd)}>{copied === "login" ? tr("Copied") : tr("Copy")}</button>
            <pre class="mono">{loginCmd}</pre>
          </div>
          {#if setup.needed && !setup.claimable}<p class="small faint">{tr("The first time, you can also use the link the Hub printed in the terminal when it started.")}</p>{/if}
        </div>
      {/if}
      {#if err}<div class="err">{errText(err)}</div>{/if}

      <details class="small alt">
        <summary>{tr("I Have an Access Token")}</summary>
        <form class="row" onsubmit={(e) => (e.preventDefault(), useToken())}>
          <input class="mono" type="password" bind:value={manual} placeholder="plt_…" aria-label={tr("Access token")} />
          <button type="submit" disabled={!manual.trim()}>{tr("Use")}</button>
        </form>
      </details>
    </section>
  {:else if window.knobwireUsb}
    <UsbConnect usb={window.knobwireUsb} />
  {:else}
    <div class="hero">
      <h1>{step === 3 ? tr("All set") : tr("Connect a Device")}</h1>
      {#if step !== 3}<p class="muted">{tr("Register the device you want to tune and connect it to Knobwire.")}</p>{/if}
    </div>

    {#if step === 3 && ready}
      <DeviceRow d={ready} />
      <p class="small links"><a href="#/">{tr("All Devices")}</a><button class="linkish" onclick={() => (addAnother = true)}>{tr("+ Register Another Device")}</button></p>
    {:else}
      <ol class="steps">
        <li class:done={step > 1} class:now={step === 1}>
          <span class="n">{step > 1 ? "✓" : "1"}</span>
          <div class="body">
            <div class="t">{tr("Register the Device")}{#if step > 1}<span class="faint"> · {created?.id ?? devices.map((d) => d.id).join(", ")}</span>{/if}</div>
            {#if step === 1}
              <div class="row">
                <input class="mono" bind:value={devId} aria-label={tr("Device ID")} placeholder="device-01" />
                <button class="primary" onclick={addDevice} disabled={!devId.trim()}>{tr("Register")}</button>
              </div>
              <p class="small faint">{tr("Device ID. Use the same ID in the firmware. Use 1–64 lowercase letters, digits, dots, hyphens or underscores, starting with a letter or digit.")}</p>
              {#if devErr}<div class="err">{errText(devErr)}</div>{/if}
            {/if}
          </div>
        </li>

        <li class:now={step === 2}>
          <span class="n">2</span>
          <div class="body">
            <div class="t">{tr("Connect the Device")}</div>
            {#if step === 2}
              {#if created}
                <p class="muted">{tr("Paste these 4 lines into your sketch and flash the device.")} <b>{tr("This secret is shown only on this screen.")}</b></p>
                <div class="code">
                  <button class="copy small ghost" onclick={() => copy("sk", sketch)}>{copied === "sk" ? tr("Copied") : tr("Copy")}</button>
                  <pre class="mono">{sketch}</pre>
                </div>
                {#if onLocalhost}<p class="small faint">{tr("Replace {placeholder} with this computer’s IP address on your network (the device can’t reach 127.0.0.1).", { placeholder: ipHint })}</p>{/if}
                <details class="small">
                  <summary>{tr("Complete Sample Sketch")}</summary>
                  <p class="faint">{tr("This device’s ID, secret and the Hub address are filled in. Add your Wi-Fi name and password.")} <a href="#/sample">{tr("About the sample")}</a></p>
                  <div class="code">
                    <button class="copy small ghost" onclick={() => copy("full", fullSketch)}>{copied === "full" ? tr("Copied") : tr("Copy")}</button>
                    <pre class="mono tall">{fullSketch}</pre>
                  </div>
                </details>
                <details class="small">
                  <summary>{tr("Try the Simulator")}</summary>
                  <div class="code">
                    <button class="copy small ghost" onclick={() => copy("mk", mockCmd)}>{copied === "mk" ? tr("Copied") : tr("Copy")}</button>
                    <pre class="mono">{mockCmd}</pre>
                  </div>
                </details>
              {/if}
              <p class="muted waiting"><span class="pulse"></span>{tr("Waiting for the device to connect…")}</p>
            {/if}
          </div>
        </li>
      </ol>
    {/if}

    {#if isAdmin}
      <details class="extra">
        <summary>{tr("Connect an AI Agent (Optional)")}</summary>
        <p class="muted small">{tr("Creates a token for AI. It has no admin rights, and changes that need a safety check don’t run until a person allows them on the Approvals screen.")}</p>
        {#if agentToken}
          <div class="code">
            <button class="copy small ghost" onclick={() => copy("mcp", mcpCmd)}>{copied === "mcp" ? tr("Copied") : tr("Copy")}</button>
            <pre class="mono">{mcpCmd}</pre>
          </div>
        {:else}
          <button class="small" onclick={addAgent}>{tr("Create Token")}</button>
        {/if}
      </details>
    {/if}
  {/if}
</div>

<style>
  .lang { display: flex; justify-content: flex-end; margin-bottom: var(--sp-3, 12px); }
  .wrap { max-width: 560px; margin: 40px auto; }
  .wrap.wide { max-width: none; margin: 0; }
  @media (max-width: 600px) { .wrap { margin-top: 8px; } .connect { margin-top: 16px; } }
  .connect { margin-top: 48px; }
  .connect h1 { font-size: var(--fs-xl); margin-bottom: 10px; }
  .lead { color: var(--muted); line-height: 1.7; margin: 0 0 24px; }
  .big { padding: 10px 22px; font-size: var(--fs-base); }
  .how p { margin: 0; line-height: 1.7; }
  .how > :global(* + *) { margin-top: 10px; }
  .connect .err { margin-top: 14px; }
  .alt { margin-top: 32px; color: var(--muted); }
  .alt form { margin-top: 10px; }
  .row { display: flex; gap: var(--sp-2); }
  .row input { flex: 1; }
  .hero { margin-bottom: 32px; }
  .hero h1 { font-size: var(--fs-2xl); margin-bottom: 6px; }
  .hero p { margin: 0; }
  .links { display: flex; gap: var(--sp-4); margin: 14px 0 28px; }
  .linkish { border: 0; background: none; padding: 0; color: var(--accent); font: inherit; }
  .linkish:hover { text-decoration: underline; }
  .steps { list-style: none; padding: 0; margin: 0; }
  .steps li { display: grid; grid-template-columns: 28px 1fr; gap: var(--sp-4); padding: 14px 0; border-top: 1px solid var(--line); color: var(--faint); }
  .steps li.done { color: var(--muted); }
  .steps li.now { color: var(--text); }
  .n { width: 24px; height: 24px; border-radius: 50%; display: grid; place-items: center; font-size: var(--fs-sm); font-weight: 600; background: var(--panel2); }
  li.done .n { background: transparent; color: var(--ok); }
  li.now .n { background: var(--accent-strong); color: #fff; }
  .body { min-width: 0; }
  .t { font-weight: 500; line-height: 24px; }
  .body > :global(*:not(.t)) { margin-top: 10px; }
  .body p { margin-bottom: 0; }
  .code { position: relative; margin-top: 8px; }
  .copy { position: absolute; top: 6px; right: 6px; }
  pre { margin: 0; padding: 12px 14px; background: var(--code-bg); border-radius: var(--r-md); overflow-x: auto; white-space: pre; font-size: var(--fs-sm); }
  pre.tall { max-height: 360px; overflow-y: auto; padding-top: 40px; }
  .waiting { display: flex; align-items: center; }
  .pulse { display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: var(--warn); margin-right: 8px; animation: p 1.2s ease-in-out infinite; }
  @keyframes p { 50% { opacity: 0.25; } }
  .extra { margin-top: 28px; padding-top: 14px; border-top: 1px solid var(--line); }
  .extra summary { font-size: var(--fs-md); }
  .extra > :global(*:not(summary)) { margin-top: 10px; }
</style>
