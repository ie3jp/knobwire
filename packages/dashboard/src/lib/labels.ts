/**
 * Words for values the Hub sends as identifiers (statuses, kinds, scopes, quality keys).
 * The wire value stays as is; only what is shown is translated. Each label is a literal tr()
 * call so the i18n test can check that it has a translation. Unknown values are shown as sent.
 */
import { tr } from "./i18n.svelte";

const pick = (table: Record<string, string>, key: string) => table[key] ?? key;

export const approvalKindLabel = (k: string) =>
  pick({ "param.set": tr("Change Parameter"), "param.persist": tr("Save to Device"), "param.revert": tr("Revert to Saved Value"), "action.invoke": tr("Run Command"), "device.reboot": tr("Reboot") }, k);

export const approvalStatusLabel = (s: string) =>
  pick({ pending: tr("Waiting"), executing: tr("Running"), approved: tr("Ran"), rejected: tr("Rejected"), expired: tr("Expired"), failed: tr("Failed") }, s);

/** short recordings and long logs */
export const recordStatusLabel = (s: string) => pick({ recording: tr("Recording"), done: tr("Done"), stopped: tr("Stopped"), truncated: tr("Cut short") }, s);

export const scopeLabel = (s: string) => pick({ read: tr("View only"), write: tr("Change Parameters"), execute: tr("Run Commands"), admin: tr("Admin") }, s);

export const logLevelLabel = (l: string) => pick({ all: tr("All Levels"), debug: tr("Debug"), info: tr("Info"), warn: tr("Warning"), error: tr("Error") }, l);

export const statLabel = (k: string) => pick({ mean: tr("Mean"), std: tr("Std Dev"), min: tr("Min"), max: tr("Max"), p05: "p05", p95: "p95" }, k);

/** keys of a recording's data-quality summary (packages/hub/src/captures.ts) */
export const qualityLabel = (k: string) =>
  pick(
    {
      nominal_rate_hz: tr("Declared rate (Hz)"),
      boot_at_start: tr("Boot ID at start"),
      start_t_dev_us_est: tr("Start time on the device (estimated, µs)"),
      samples: tr("Samples"),
      missing_batches: tr("Missing batches"),
      device_dropped: tr("Dropped on the device"),
      out_of_order: tr("Out of order"),
      reboots: tr("Reboots"),
      params_changed: tr("Parameters changed while recording"),
    },
    k,
  );

/** sections of the display-name editor */
export const groupTitle = (kind: "param" | "metric" | "action") => ({ param: tr("Tuning"), metric: tr("Values"), action: tr("Commands") })[kind];
