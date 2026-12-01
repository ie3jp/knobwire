/**
 * knobwire-mock --hub ws://127.0.0.1:7300/device/v1 --id mock-01 --secret <hex> [--channels 3] [--hz 100]
 */
import { adoptLegacyEnv } from "@knobwire/protocol";
import { parseArgs } from "node:util";
import { MockDevice } from "./index.js";

adoptLegacyEnv(process.env); // PINLOOP_* → KNOBWIRE_* (renamed 2026-11-30)

const { values } = parseArgs({
  options: {
    hub: { type: "string", default: process.env.KNOBWIRE_HUB ?? "ws://127.0.0.1:7300/device/v1" },
    id: { type: "string", default: process.env.KNOBWIRE_DEVICE_ID ?? "mock-01" },
    secret: { type: "string", default: process.env.KNOBWIRE_DEVICE_SECRET },
    channels: { type: "string", default: "3" },
    hz: { type: "string", default: "100" },
  },
});
if (!values.secret) {
  console.error("--secret (or KNOBWIRE_DEVICE_SECRET) is required; create one with: knobwire-hub device add <id>");
  process.exit(1);
}
const dev = new MockDevice({
  url: values.hub!,
  deviceId: values.id!,
  secret: values.secret,
  channels: Number(values.channels),
  sampleHz: Number(values.hz),
});
dev.on("connected", () => console.log(`connected (boot ${dev.bootId})`));
dev.on("disconnected", (c: number) => console.log(`disconnected (${c}), reconnecting`));
dev.on("auth_failed", () => console.log("auth failed"));
dev.start();
const stop = () => void dev.stop().then(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
