/** Turning Hub and device errors into plain words (no Svelte state, so it is testable). */
import type { Text } from "./i18n-core.js";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: unknown = null,
  ) {
    super(message);
  }
}

/**
 * Plain-language error text: what happened and what to do (HIG Writing, Nielsen #9).
 * Keyed by the Hub's error code; a device's own code arrives as `device_<code>` and uses the
 * same text. The raw message stays available as detail.
 */
export const PLAIN: Record<string, string> = {
  unauthorized: "This browser is no longer connected. Reload the page and connect again.",
  forbidden: "You don’t have permission for this. Do it from an admin browser.",
  device_offline: "The device is not connected. Check its power and Wi-Fi.",
  not_connected: "The device is not connected. Check its power and Wi-Fi.",
  disconnected: "The device disconnected partway through. Try again once it is back.",
  device_timeout: "The device did not answer, so it is unknown whether the change took effect. Check the value, then try again.",
  timeout: "The device did not answer. Try again.",
  device_busy: "The device is busy with something else. Wait a moment and try again.",
  backpressure: "The device is busy with something else. Wait a moment and try again.",
  out_of_range: "That value is not allowed: it is outside the range, or it changes too much at once. Try a smaller step.",
  invalid_type: "That value has the wrong type for this setting. Check the input.",
  read_only: "This value is read-only and can’t be changed.",
  unknown_device: "This device is not registered.",
  unknown_param: "The device has no such parameter. Its firmware may have changed.",
  unknown_action: "The device has no such command. Its firmware may have changed.",
  unknown_metric: "The device has no such value. Its firmware may have changed.",
  no_schema: "The device’s list of settings hasn’t arrived yet. Check that it is connected, then wait for the list.",
  device_error: "An error happened on the device.",
  precondition_failed: "The device isn’t ready to run this command. Check the conditions shown with the command.",
  unsupported: "The device doesn’t support this.",
  already_recording: "This device is already recording a long log.",
  storage_full: "Log storage is full. Delete old logs.",
  device_exists: "This device ID is already registered. Use a different ID.",
  invalid_request: "Some of the input isn’t valid. Check it and try again.",
  invalid_args: "Some of the input isn’t valid. Check it and try again.",
  param_conflict: "Someone else changed this value. Check the current value, then try again.",
  too_many_approvals: "Too many requests are waiting for this device. Approve or reject some first.",
  too_many_captures: "The recording limit has been reached. Stop a recording, then try again.",
  no_previous_value: "There is no earlier value to go back to.",
  archive_disabled: "Saving values on the Hub is turned off.",
  payload_too_large: "The request is too large.",
  bad_setup_code: "This link can’t be used (already used, expired, or mistyped).",
  setup_done: "This link has already been used.",
  setup_locked: "Paused after repeated failures. Restart the Hub.",
  local_not_allowed: "This way isn’t available. Get a link with the steps below.",
};
const plainFor = (code: string) => PLAIN[code] ?? (code.startsWith("device_") ? PLAIN[code.slice(7)] : undefined);
/** Codes whose message from the device or Hub adds something the plain text lacks. */
const WITH_DETAIL = new Set(["device_error", "invalid_request", "invalid_args", "unsupported", "precondition_failed"]);

/** What to tell the person about an error (any thrown value), before it is put into a language. */
export function describeError(e: unknown): Text {
  if (e instanceof ApiError) {
    const base = e.code.startsWith("device_") ? e.code.slice(7) : e.code;
    const plain = plainFor(e.code);
    const detail = e.message && e.message !== e.code ? e.message : "";
    if (plain && detail && (WITH_DETAIL.has(e.code) || WITH_DETAIL.has(base))) return { key: "{text} ({detail})", vars: { text: plain, detail } };
    if (plain) return { key: plain };
    return { key: "The operation couldn’t be completed ({detail}).", vars: { detail: detail || e.code } };
  }
  if (e instanceof TypeError) return { key: "Couldn’t reach the Hub. Check that the Hub is running." };
  if (e === null || e === undefined) return { raw: "" };
  return { raw: e instanceof Error ? e.message : String(e) };
}
