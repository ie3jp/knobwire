/** Typed-enough HTTP client for the Hub REST API, shared by CLI, MCP and tests. */
export class HubApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly body: unknown) {
    super(message);
  }
}

export class HubClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly via: "api" | "cli" | "mcp" | "dashboard" = "api",
  ) {}

  async req<T = unknown>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
    const res = await fetch(`${this.baseUrl.replace(/\/$/, "")}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json", "x-knobwire-via": this.via },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data: unknown = text;
    try {
      data = JSON.parse(text);
    } catch {
      /* keep text */
    }
    if (!res.ok) {
      const err = (data as { error?: { code?: string; message?: string } })?.error;
      throw new HubApiError(res.status, err?.code ?? `http_${res.status}`, err?.message ?? text, data);
    }
    return { status: res.status, data: data as T };
  }
}
