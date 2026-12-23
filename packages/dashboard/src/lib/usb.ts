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
  /** True when a port allowed earlier can be opened again without choosing it. */
  canReconnect(): Promise<boolean>;
  /**
   * Asks the person to choose a port, so call it from a click. With `again`, opens the port used
   * before if there is exactly one candidate, and asks only when there isn't.
   */
  connect(o?: { again?: boolean }): Promise<void>;
  disconnect(): Promise<void>;
}

/** Where the page keeps its data (packages/web-demo/src/persist.ts). */
export interface PageData {
  /** false when nothing is saved: storage is blocked, or another tab of this page is saving */
  readonly saved: boolean;
  /** Deletes the saved data and reloads the page. */
  clear(): Promise<void>;
}

declare global {
  interface Window {
    knobwireData?: PageData;
    knobwireUsb?: UsbHost;
  }
}
