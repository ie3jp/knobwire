/**
 * Connecting a device by USB from the browser. Only the static site (packages/web-demo), where the
 * Hub runs inside the page, provides this. With an installed Hub `window.knobwireUsb` is absent.
 */
export type UsbStatus =
  | { state: "idle" }
  | { state: "opening" }
  /** the port is open; `silent` once a device should have answered by now */
  | { state: "waiting"; silent: boolean }
  | { state: "connected"; deviceId: string }
  | { state: "failed"; why: "busy" | "wrong_secret" | "lost" | "other"; detail?: string };

export interface UsbHost {
  /** false when this browser has no Web Serial */
  readonly supported: boolean;
  /** Calls `fn` now and on every change; returns the unsubscribe function. */
  subscribe(fn: (s: UsbStatus) => void): () => void;
  /** Asks the person to choose a port, so call it from a click. */
  connect(): Promise<void>;
  disconnect(): Promise<void>;
}

declare global {
  interface Window {
    knobwireUsb?: UsbHost;
  }
}
