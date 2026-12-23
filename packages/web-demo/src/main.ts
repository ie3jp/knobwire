/**
 * The static site: the real Hub, its client API and live endpoint, and a simulated device all run
 * inside this page, and a real device can be connected by USB (usb.ts). Requests from the Dashboard to /api/v1 and its live WebSocket are answered
 * in memory, so the site needs no server. Nothing is stored: reloading starts fresh.
 */
import "./polyfill";
import initSqlJs from "sql.js";
import wasmUrl from "sql.js/dist/sql-wasm-browser.wasm?url";
import { useSqlJs } from "./shims/sqlite";
import { installNetwork } from "./bridge";
import type {} from "../../dashboard/src/lib/usb";

(window as unknown as { knobwireDemo: boolean }).knobwireDemo = true;

async function boot() {
  useSqlJs(await initSqlJs({ locateFile: () => wasmUrl }));
  const { startDemoHub } = await import("./hub");
  const hub = await startDemoHub();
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
