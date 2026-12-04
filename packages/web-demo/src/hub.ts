import { Hub } from "../../hub/src/hub.js";
import { createApi } from "../../hub/src/api.js";
import { attachLive } from "../../hub/src/live.js";
import { MockDevice } from "../../mock-device/src/index.js";
import type { DeviceSchema } from "@knobwire/protocol";
import { createServer } from "./shims/net.js";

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
    const raw = Math.min(3.3, Math.max(0, 1.65 + 0.1 * Math.sin((2 * Math.PI * t) / 120) + 0.12 * gauss()));
    filtered += alpha * (raw - filtered);
    if (!on && filtered > th) on = true;
    else if (on && filtered < th - hy) on = false;
    return { raw, smoothed: filtered, out: on ? 1 : 0 };
  };
}

export interface DemoHub {
  hub: Hub;
  app: { fetch: (req: Request) => Response | Promise<Response> };
  apiPort: number;
  token: string;
}

export async function startDemoHub(): Promise<DemoHub> {
  const hub = new Hub({ dbPath: ":memory:", device: { host: "127.0.0.1", port: DEVICE_PORT } });
  await hub.start();
  const app = createApi(hub, { device: { port: DEVICE_PORT, path: hub.devices.path } });
  const api = createServer();
  await new Promise<void>((r) => api.listen(API_PORT, "127.0.0.1", r));
  attachLive(api as never, hub);
  const { token } = hub.store.createToken("Demo browser", ["admin"]);
  const secret = hub.store.addDevice("sensor-01", "Sensor (simulated)");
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
  return { hub, app, apiPort: API_PORT, token };
}
