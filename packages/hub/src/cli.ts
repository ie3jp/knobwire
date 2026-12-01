#!/usr/bin/env -S npx tsx
/**
 * knobwire-hub
 *   serve                       start the Hub (device WS + client API)
 *   init                        create the first admin token (prints it once)
 *   login                       print a one-time link (10 min) that connects a browser to this Hub
 *   device add <id> [name]      register a device, print its secret
 *   device list
 *   token add <name> <scopes>   e.g. token add mcp read,write,execute
 *
 * Env: KNOBWIRE_DB (default ./knobwire.db), KNOBWIRE_DEVICE_HOST (0.0.0.0), KNOBWIRE_DEVICE_PORT (7300),
 *      KNOBWIRE_API_HOST (127.0.0.1), KNOBWIRE_API_PORT (7301), KNOBWIRE_MDNS=0 to disable mDNS,
 *      KNOBWIRE_MDNS_NAME (knobwire-hub)
 */
import { existsSync } from "node:fs";
import { adoptLegacyEnv } from "@knobwire/protocol";
import { startHub } from "./index.js";
import { Store, ALL_SCOPES, type Scope } from "./store.js";

adoptLegacyEnv(process.env); // PINLOOP_* → KNOBWIRE_* (renamed 2026-11-30)

const env = process.env;
// Before the rename the default file was ./pinloop.db: keep using it when it is the only one, so an
// upgraded Hub does not start empty (its -telemetry/-logs files follow the same name).
const dbPath = env.KNOBWIRE_DB ?? (!existsSync("./knobwire.db") && existsSync("./pinloop.db") ? "./pinloop.db" : "./knobwire.db");
if (!env.KNOBWIRE_DB && dbPath === "./pinloop.db") console.warn("using ./pinloop.db (the database from before the rename); set KNOBWIRE_DB to choose explicitly");
const [cmd = "serve", sub, ...rest] = process.argv.slice(2);

function die(msg: string): never {
  console.error(msg);
  process.exit(1);
}

async function main(): Promise<void> {
  if (cmd === "serve") {
    const h = await startHub({
      dbPath,
      apiHost: env.KNOBWIRE_API_HOST ?? "127.0.0.1",
      apiPort: Number(env.KNOBWIRE_API_PORT ?? 7301),
      mdnsName: env.KNOBWIRE_MDNS === "0" ? false : (env.KNOBWIRE_MDNS_NAME ?? "knobwire-hub"),
      device: { host: env.KNOBWIRE_DEVICE_HOST ?? "0.0.0.0", port: Number(env.KNOBWIRE_DEVICE_PORT ?? 7300) },
    });
    const base = `http://${env.KNOBWIRE_API_HOST ?? "127.0.0.1"}:${h.apiPort}`;
    console.log(`knobwire hub: devices ws://<host>:${h.devicePort}/device/v1, api ${base}/api/v1`);
    if (h.setupCode) {
      console.log(`\nFirst run: open this link once to finish setup in the Dashboard (creates the admin token):`);
      console.log(`  ${base}/#/setup?code=${h.setupCode}\n`);
    } else console.log(`dashboard: ${base}/   (new browser? run \`knobwire-hub login\` for a one-time link)`);
    const shutdown = () => void h.close().then(() => process.exit(0));
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }
  const store = new Store(dbPath);
  try {
    if (cmd === "login") {
      const code = store.createLoginCode();
      const host = env.KNOBWIRE_API_HOST && env.KNOBWIRE_API_HOST !== "0.0.0.0" ? env.KNOBWIRE_API_HOST : "127.0.0.1";
      console.log(`Open this link in the browser you want to connect (one use, valid 10 minutes):`);
      console.log(`  http://${host}:${env.KNOBWIRE_API_PORT ?? 7301}/#/setup?code=${code}`);
    } else if (cmd === "init") {
      if (store.listTokens().some((t) => t.scopes.includes("admin"))) die("an admin token already exists");
      const t = store.createToken("admin", ["admin"]);
      console.log(`admin token (shown once): ${t.token}`);
    } else if (cmd === "device" && sub === "add") {
      const [id, name] = rest;
      if (!id) die("usage: device add <id> [name]");
      console.log(`device ${id} secret (shown once): ${store.addDevice(id, name)}`);
    } else if (cmd === "device" && sub === "list") {
      for (const d of store.listDevices()) console.log(`${d.id}\tfw=${d.fw ?? "-"}\tlast_seen=${d.last_seen ? new Date(d.last_seen).toISOString() : "-"}`);
    } else if (cmd === "token" && sub === "add") {
      const [name, scopes] = rest;
      const list = (scopes ?? "").split(",").filter(Boolean) as Scope[];
      if (!name || !list.length || list.some((s) => !ALL_SCOPES.includes(s))) die(`usage: token add <name> <${ALL_SCOPES.join("|")},...>`);
      console.log(`token (shown once): ${store.createToken(name, list).token}`);
    } else die("unknown command");
  } finally {
    store.close();
  }
}

main().catch((e: unknown) => die(String(e)));
