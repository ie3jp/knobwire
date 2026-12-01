import { tr } from "./i18n.svelte";
import { ApiError, describeError } from "./errors";

export { ApiError };
const KEY = "knobwire.token";

function load(): string {
  try {
    // pinloop.token: the same Hub token, saved before the rename (2026-11-30)
    return localStorage.getItem(KEY) ?? localStorage.getItem("pinloop.token") ?? "";
  } catch {
    return "";
  }
}

/** The API token lives only in this browser (localStorage). */
export const auth = $state({ token: load(), name: "", scopes: [] as string[] });

export function setToken(t: string): void {
  auth.token = t.trim();
  try {
    localStorage.setItem(KEY, auth.token);
  } catch {
    /* private mode: token lasts for this tab only */
  }
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { authorization: `Bearer ${auth.token}`, "x-knobwire-via": "dashboard" };
  if (body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(`/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* CSV or plain text */
  }
  if (!r.ok) {
    const e = (data as { error?: { code?: string; message?: string; details?: unknown } } | null)?.error;
    throw new ApiError(r.status, e?.code ?? `http_${r.status}`, e?.message ?? e?.code ?? r.statusText, e?.details ?? null);
  }
  return { status: r.status, data: data as T };
}

export const get = async <T>(path: string): Promise<T> => (await api<T>("GET", path)).data;

/** Plain words for an error, in the current language (see errors.ts). */
export function errText(e: unknown): string {
  const t = describeError(e);
  // the plain text inside "{text} ({detail})" is itself a key
  if ("key" in t && t.vars && typeof t.vars.text === "string") return tr(t.key, { ...t.vars, text: tr(t.vars.text) });
  return "raw" in t ? t.raw : tr(t.key, t.vars);
}

/**
 * A message kept in component state and translated when it is shown, so it follows a language
 * switch: an error (any value errText understands), or a function that returns translated text.
 */
export type Msg = unknown;
export const show = (m: Msg): string => (typeof m === "function" ? String((m as () => unknown)()) : errText(m));

export const enc = encodeURIComponent;
