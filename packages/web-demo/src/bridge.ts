/** Route the Dashboard's /api/v1 requests and live WebSocket to the in-page Hub. */
import { connect, type FakeSocket } from "./shims/net";

interface FetchApp {
  fetch: (req: Request) => Response | Promise<Response>;
}

const isApi = (u: URL) => u.origin === location.origin && u.pathname.startsWith("/api/v1") || u.pathname.includes("/api/v1/");

export function installNetwork(app: FetchApp, apiPort: number): void {
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (!isApi(url)) return realFetch(input, init);
    const path = url.pathname.slice(url.pathname.indexOf("/api/v1"));
    const req = new Request(`http://127.0.0.1:${apiPort}${path}${url.search}`, input instanceof Request ? input : init);
    return app.fetch(req);
  };

  const RealWS = window.WebSocket;
  class DemoWebSocket extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    onopen: ((e: Event) => void) | null = null;
    onmessage: ((e: MessageEvent) => void) | null = null;
    onclose: ((e: CloseEvent) => void) | null = null;
    onerror: ((e: Event) => void) | null = null;
    readonly url: string;
    private s: FakeSocket;
    constructor(url: string) {
      super();
      this.url = url;
      const u = new URL(url, location.href);
      this.s = connect(apiPort, u.pathname.slice(u.pathname.indexOf("/api/v1")));
      this.s.on("open", () => this.fire("open", new Event("open")));
      this.s.on("message", (d: Uint8Array) => this.fire("message", new MessageEvent("message", { data: new TextDecoder().decode(d) })));
      this.s.on("error", () => this.fire("error", new Event("error")));
      this.s.on("close", (code: number, reason: Uint8Array) =>
        this.fire("close", new CloseEvent("close", { code, reason: new TextDecoder().decode(reason), wasClean: code === 1000 })),
      );
    }
    get readyState() {
      return this.s.readyState;
    }
    get bufferedAmount() {
      return 0;
    }
    send(data: string) {
      this.s.send(data);
    }
    close(code?: number, reason?: string) {
      this.s.close(code ?? 1000, reason ?? "");
    }
    private fire(type: "open" | "message" | "close" | "error", e: Event) {
      this.dispatchEvent(e);
      const h = this[`on${type}`] as ((e: Event) => void) | null;
      h?.call(this, e);
    }
  }
  window.WebSocket = new Proxy(RealWS, {
    construct(target, args: [string, (string | string[])?]) {
      const u = new URL(String(args[0]), location.href);
      if (u.pathname.includes("/api/v1/")) return new DemoWebSocket(String(args[0])) as unknown as WebSocket;
      return new target(...args);
    },
  });
}
