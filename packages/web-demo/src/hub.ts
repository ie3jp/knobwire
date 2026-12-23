import { Hub } from "../../hub/src/hub.js";
import { createApi } from "../../hub/src/api.js";
import { attachLive } from "../../hub/src/live.js";
import { MockDevice } from "../../mock-device/src/index.js";
import type { DeviceSchema } from "@knobwire/protocol";
import { USB_SECRET } from "@knobwire/protocol/serial";
import { connect, createServer } from "./shims/net.js";
import { UsbLink, type PortLike } from "./usb.js";

/** Databases kept between visits (persist.ts). */
export const HUB_DB = "hub.db";
export const LOGS_DB = "logs.db";
/** Long logs are held in the page's memory and saved as a whole, so far less than an installed Hub. */
const LONGLOG_MAX_BYTES = 64 * 1024 ** 2;

const DEVICE_PORT = 7300;
const API_PORT = 7301;

/** The same params and metrics as packages/sdk-arduino/examples/SensorFilter. */
export const sensorSchema: DeviceSchema = {
  params: [
    { id: "alpha", name: "Smoothing", type: "f32", default: 0.2, min: 0.01, max: 1, step: 0.01, persist: true, group: "filter" },
    { id: "threshold", name: "Threshold", type: "f32", unit: "V", default: 1.65, min: 0, max: 3.3, step: 0.01, persist: true, group: "output" },
    { id: "hysteresis", name: "Hysteresis", type: "f32", unit: "V", default: 0.02, min: 0, max: 0.5, step: 0.01, persist: true, group: "output" },
  ],
  metrics: [
    { id: "raw", name: "Sensor", type: "f32", unit: "V", rate_hz: 100 },
    { id: "smoothed", name: "Smoothed", type: "f32", unit: "V", rate_hz: 100 },
    { id: "out", name: "Output", type: "f32", rate_hz: 100 },
  ],
  actions: [],
  states: [],
};

/** The noise-free reading at `t` seconds: a 2-minute wave plus a slower drift over the hours. */
const level = (t: number) => 1.65 + 0.1 * Math.sin((2 * Math.PI * t) / 120) + 0.06 * Math.sin((2 * Math.PI * t) / 5400);

/** A sensor reading that drifts slowly around the threshold, with noise; filtered as in the sample sketch. */
function sensorModel() {
  let filtered = 1.65;
  let on = false;
  let spare: number | null = null;
  const gauss = () => {
    if (spare !== null) {
      const s = spare;
      spare = null;
      return s;
    }
    const u = Math.random() || 1e-9;
    const v = Math.random();
    const r = Math.sqrt(-2 * Math.log(u));
    spare = r * Math.sin(2 * Math.PI * v);
    return r * Math.cos(2 * Math.PI * v);
  };
  return (t: number, p: Readonly<Record<string, unknown>>) => {
    const alpha = Number(p.alpha ?? 0.2);
    const th = Number(p.threshold ?? 1.65);
    const hy = Number(p.hysteresis ?? 0.02);
    const raw = Math.min(3.3, Math.max(0, level(t) + 0.12 * gauss()));
    filtered += alpha * (raw - filtered);
    if (!on && filtered > th) on = true;
    else if (on && filtered < th - hy) on = false;
    return { raw, smoothed: filtered, out: on ? 1 : 0 };
  };
}

/** The longest chart view (6 h): the demo starts with this much history, so long views are not empty. */
const HISTORY_MS = 6 * 3600_000;

/**
 * Writes simulated past readings into the Hub's archive, as if the device had been running for
 * `ms` before the page opened. Two samples per 100 ms archive bucket keep the min-max band visible.
 */
function backfill(hub: Hub, deviceId: string, ms: number): void {
  const model = sensorModel();
  const params = { alpha: 0.2, threshold: 1.65, hysteresis: 0.02 };
  const now = Date.now();
  const stepMs = 50;
  // the live device starts at t = 0 when the page opens; history runs up to that moment
  for (let at = now - ms; at < now - 1000; at += stepMs) {
    const v = model((at - now) / 1000, params);
    for (const [m, x] of Object.entries(v)) hub.archive.add(deviceId, m, at, x);
  }
  hub.archive.flush(true);
}

export interface DemoHub {
  hub: Hub;
  app: { fetch: (req: Request) => Response | Promise<Response> };
  apiPort: number;
  token: string;
  usb: UsbLink;
}

export async function startDemoHub(): Promise<DemoHub> {
  // The archive (the charts' past, reduced) stays in memory: it would be most of the saved data.
  const hub = new Hub({
    dbPath: HUB_DB,
    archive: { path: ":memory:" },
    longlog: { path: LOGS_DB, maxBytes: LONGLOG_MAX_BYTES },
    device: { host: "127.0.0.1", port: DEVICE_PORT },
  });
  await hub.start();
  const app = createApi(hub, { device: { port: DEVICE_PORT, path: hub.devices.path } });
  const api = createServer();
  await new Promise<void>((r) => api.listen(API_PORT, "127.0.0.1", r));
  attachLive(api as never, hub);
  // the saved database keeps only the hash of the previous visit's token: replace it
  for (const t of hub.store.listTokens()) hub.store.revokeToken(t.id);
  const { token } = hub.store.createToken("This browser", ["admin"]);
  const secret = hub.store.deviceSecret("sensor-01") ?? hub.store.addDevice("sensor-01", "Sensor (simulated)");
  backfill(hub, "sensor-01", HISTORY_MS);
  const dev = new MockDevice({
    url: `ws://127.0.0.1:${DEVICE_PORT}${hub.devices.path}`,
    deviceId: "sensor-01",
    secret,
    fw: "sensor-filter-0.1.0",
    board: "simulated",
    schema: sensorSchema,
    sampleHz: 100,
    sampler: sensorModel(),
  });
  dev.start();
  const serial = (globalThis.navigator as { serial?: { requestPort(): Promise<PortLike>; getPorts(): Promise<PortLike[]> } }).serial;
  const usb = new UsbLink({
    ...(serial ? { requestPort: () => serial.requestPort(), getPorts: () => serial.getPorts() } : {}),
    dial: (id) => {
      if (!hub.store.getDevice(id)) hub.store.addDeviceWithSecret(id, USB_SECRET);
      return connect(DEVICE_PORT, hub.devices.path);
    },
  });
  return { hub, app, apiPort: API_PORT, token, usb };
}
