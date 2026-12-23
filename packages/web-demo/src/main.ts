/**
 * The static site: the real Hub, its client API and live endpoint, and a simulated device all run
 * inside this page, and a real device can be connected by USB (usb.ts).
 * Requests from the Dashboard to /api/v1 and its live WebSocket are answered in memory, so the site
 * needs no server. Records and settings are kept in this browser (persist.ts).
 */
import "./polyfill";
import initSqlJs from "sql.js";
import wasmUrl from "sql.js/dist/sql-wasm-browser.wasm?url";
import { useSqlJs } from "./shims/sqlite";
import { installNetwork } from "./bridge";
import { Saver, claimSaving, idbStore, load, setAside, type FileStore } from "./persist";
import type {} from "../../dashboard/src/lib/usb";

(window as unknown as { knobwireDemo: boolean }).knobwireDemo = true;

function keep(store: FileStore | null) {
  const saver = store && new Saver(store);
  const save = (force: boolean) => void saver?.save(force).catch((e) => console.warn("Couldn’t save.", e));
  if (saver) {
    setInterval(() => save(false), 2000);
    document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && save(true));
  }
  window.knobwireData = {
    saved: !!saver,
    clear: async () => {
      await saver?.clear();
      location.reload();
    },
  };
}

async function boot() {
  useSqlJs(await initSqlJs({ locateFile: () => wasmUrl }));
  const { startDemoHub, HUB_DB, LOGS_DB } = await import("./hub");
  const files = [HUB_DB, LOGS_DB];
  let store: FileStore | null = null;
  try {
    if (await claimSaving()) {
      store = await idbStore();
      await load(store, files);
    }
  } catch (e) {
    console.warn("Storage is not available; nothing will be saved.", e);
    store = null;
  }
  let hub;
  try {
    hub = await startDemoHub();
  } catch (e) {
    if (!store) throw e;
    console.error("The saved data could not be opened. It is kept as *.unreadable.", e);
    await setAside(store, files);
    hub = await startDemoHub();
  }
  keep(store);
  installNetwork(hub.app, hub.apiPort);
  window.knobwireUsb = hub.usb;
  try {
    localStorage.setItem("knobwire.token", hub.token);
    // first visit: show all three values side by side
    const watch = "knobwire.tune.sensor-01.watch";
    if (!localStorage.getItem(watch)) localStorage.setItem(watch, JSON.stringify(["raw", "smoothed", "out"]));
  } catch {
    /* storage blocked: the Dashboard asks for a token instead */
  }
  await import("../../dashboard/src/main");
  await import("./note");
}

boot().catch((e) => {
  document.getElementById("app")!.textContent = `The demo could not start: ${String(e)}`;
  console.error(e);
});
