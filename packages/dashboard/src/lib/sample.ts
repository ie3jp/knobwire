// The sample sketch shipped with the Arduino library (packages/sdk-arduino/examples/SensorFilter),
// built into the Dashboard so it can be copied from here with this Hub's details filled in.
import sketch from "../../../sdk-arduino/examples/SensorFilter/SensorFilter.ino?raw";

export const SAMPLE_PATH = "packages/sdk-arduino/examples/SensorFilter/SensorFilter.ino";

/** The sketch with the given settings filled in (others keep their placeholders). */
export function sampleSketch(v: { id?: string; secret?: string; hubUrl?: string } = {}): string {
  const set = (src: string, name: string, value: string | undefined) =>
    value === undefined ? src : src.replace(new RegExp(`(#define ${name} )"[^"]*"`), `$1${JSON.stringify(value)}`);
  let s = set(sketch, "DEVICE_ID", v.id);
  s = set(s, "DEVICE_SECRET", v.secret);
  s = set(s, "HUB_URL", v.hubUrl);
  return s;
}
