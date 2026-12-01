/**
 * Device-specific visualizations. A plugin declares which schemas it understands and gets the
 * latest metric values. Add one by writing a Svelte component and listing it here; nothing else
 * in the Dashboard needs to change.
 */
import type { Component } from "svelte";
import type { DeviceSchema } from "../lib/types";
import { tr } from "../lib/i18n.svelte";
import Level from "./Level.svelte";

export interface VizProps {
  schema: DeviceSchema;
  latest: Record<string, number>;
}
export interface VizPlugin {
  id: string;
  /** shown as the panel heading; a function so it follows a language switch */
  name: () => string;
  matches: (schema: DeviceSchema) => boolean;
  component: Component<VizProps>;
}

const has = (s: DeviceSchema, id: string) => s.metrics.some((m) => m.id === id);

export const plugins: VizPlugin[] = [
  // Example for tilt sensors such as DATUM: needs metrics angle.pitch and angle.roll in degrees.
  { id: "level", name: () => tr("Level (pitch/roll)"), matches: (s) => has(s, "angle.pitch") && has(s, "angle.roll"), component: Level },
];

export const pluginsFor = (s: DeviceSchema) => plugins.filter((p) => p.matches(s));
