<script lang="ts">
  import { tr } from "./lib/i18n.svelte";
  import { route } from "./lib/router.svelte";
  import { ApiError, auth, get, setToken } from "./lib/api.svelte";
  import Devices from "./views/Devices.svelte";
  import Device from "./views/Device.svelte";
  import Captures from "./views/Captures.svelte";
  import CaptureDetail from "./views/CaptureDetail.svelte";
  import Compare from "./views/Compare.svelte";
  import Approvals from "./views/Approvals.svelte";
  import Settings from "./views/Settings.svelte";
  import Setup from "./views/Setup.svelte";
  import LongLogView from "./views/LongLogView.svelte";
  import Sample from "./views/Sample.svelte";

  const parts = $derived(route.path.split("/").filter(Boolean).map(decodeURIComponent));
  const section = $derived(parts[0] ?? "devices");

  $effect(() => {
    if (!auth.token) return;
    get<{ name: string; scopes: string[] }>("/whoami")
      .then((w) => Object.assign(auth, { name: w.name, scopes: w.scopes }))
      .catch((e) => {
        Object.assign(auth, { name: "", scopes: [] });
        // the Hub no longer knows this token (revoked, or a fresh demo database): connect again
        if (e instanceof ApiError && e.status === 401) setToken("");
      });
  });

  let pending = $state(0);
  $effect(() => {
    if (!auth.token) return;
    const tick = () =>
      get<{ approvals: { status: string }[] }>("/approvals")
        .then((r) => (pending = r.approvals.filter((a) => a.status === "pending").length))
        .catch(() => {});
    tick();
    const t = setInterval(tick, 3000);
    return () => clearInterval(t);
  });

  const nav = [
    ["devices", "Devices"],
    ["captures", "Records"],
    ["approvals", "Approvals"],
  ] as const;
</script>

<header>
  <a class="logo" href="#/">Knobwire</a>
  {#if auth.token}
  <nav>
    {#each nav as [k, label] (k)}
      <a href={`#/${k}`} class:active={section === k || (k === "devices" && (section === "device" || section === "longlog")) || (k === "captures" && (section === "capture" || section === "compare"))}>
        {tr(label)}{#if k === "approvals" && pending > 0}<span class="badge warn" style="margin-left:6px">{pending}</span>{/if}
      </a>
    {/each}
  </nav>
  <span class="grow"></span>
  <a class="settings" href="#/settings" class:active={section === "settings"} title={auth.name ? `${auth.name} (${auth.scopes.join(", ")})` : tr("Settings")}>{tr("Settings")}</a>
  {/if}
</header>

<main>
  {#if section === "setup" || !auth.token}
    <Setup />
  {:else if section === "device" && parts[1]}
    {#key parts[1]}<Device id={parts[1]} tab={parts[2] ?? "tune"} />{/key}
  {:else if section === "longlog" && parts[1]}
    {#key parts[1]}<LongLogView id={parts[1]} />{/key}
  {:else if section === "captures"}
    <Captures />
  {:else if section === "capture" && parts[1]}
    {#key parts[1]}<CaptureDetail id={parts[1]} />{/key}
  {:else if section === "compare"}
    <Compare />
  {:else if section === "approvals"}
    <Approvals />
  {:else if section === "settings"}
    <Settings />
  {:else if section === "sample"}
    <Sample />
  {:else}
    <Devices />
  {/if}
</main>

<style>
  header { display: flex; align-items: center; gap: var(--sp-4); padding: 0 max(var(--sp-6), calc((100% - 1200px) / 2)); height: 52px; background: var(--header); backdrop-filter: blur(12px); border-bottom: 1px solid transparent; position: sticky; top: 0; z-index: 10; }
  .logo { font-weight: 600; letter-spacing: 0.14em; font-size: var(--fs-md); color: var(--text); }
  .settings { color: var(--muted); font-size: var(--fs-md); }
  .settings.active, .settings:hover { color: var(--text); text-decoration: none; }
  nav { display: flex; gap: var(--sp-1); }
  nav a { padding: 5px 10px; border-radius: var(--r-md); color: var(--muted); }
  nav a.active { color: var(--text); background: var(--fill-on); font-weight: 500; }
  nav a:hover { text-decoration: none; color: var(--text); }
  main { max-width: 1264px; margin: 0 auto; padding: var(--sp-6) var(--sp-8) 60px; }
  nav a, .settings { white-space: nowrap; }
  @media (max-width: 600px) {
    header { padding: 0 16px; gap: var(--sp-2); }
    .logo { letter-spacing: 0.06em; }
    nav { gap: 0; }
    nav a { padding: 6px; }
    main { padding: 20px 16px 48px; }
  }
</style>
