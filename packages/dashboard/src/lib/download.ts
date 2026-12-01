import { ApiError, api, auth } from "./api.svelte";

export async function downloadCsv(captureId: string): Promise<void> {
  const r = await api<string>("GET", `/captures/${encodeURIComponent(captureId)}/csv`);
  save(new Blob([r.data], { type: "text/csv" }), `${captureId}.csv`);
}

/** Download an API file (sent with this browser's token, never in the URL). */
export async function downloadFile(path: string, name: string): Promise<void> {
  const r = await fetch(`/api/v1${path}`, { headers: { authorization: `Bearer ${auth.token}` } });
  if (!r.ok) {
    // same error shape as api(), so the message is the plain one for that code
    const e = ((await r.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null)?.error;
    throw new ApiError(r.status, e?.code ?? `http_${r.status}`, e?.message ?? r.statusText);
  }
  save(await r.blob(), name);
}

function save(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
