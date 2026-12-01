/**
 * mDNS / DNS-SD advertisement so devices can find the Hub without a fixed IP.
 * Service type `_knobwire._tcp`, TXT: proto (supported versions), path (WS path).
 */
import { Bonjour, type Service } from "bonjour-service";

export const MDNS_SERVICE_TYPE = "knobwire";

export interface MdnsAdvert {
  stop: () => Promise<void>;
}

export function advertiseHub(opts: { name: string; port: number; path: string }): MdnsAdvert {
  const bonjour = new Bonjour();
  const svc: Service = bonjour.publish({
    name: opts.name,
    type: MDNS_SERVICE_TYPE,
    protocol: "tcp",
    port: opts.port,
    txt: { proto: "1", path: opts.path },
  });
  return {
    stop: () =>
      new Promise<void>((resolve) => {
        svc.stop?.(() => bonjour.destroy(() => resolve()));
        if (!svc.stop) bonjour.destroy(() => resolve());
      }),
  };
}
