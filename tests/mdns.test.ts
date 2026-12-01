import { afterEach, describe, expect, it } from "vitest";
import { Bonjour } from "bonjour-service";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHub, type RunningHub } from "@knobwire/hub";

let hub: RunningHub | null = null;
let dir = "";
afterEach(async () => {
  await hub?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

// Multicast isn't delivered on GitHub's macOS runners, so discovery can't be observed there.
describe.skipIf(process.env.CI && process.platform === "darwin")("mDNS", () => {
  it("advertises _knobwire._tcp with the device port and path", async () => {
    dir = mkdtempSync(join(tmpdir(), "knobwire-mdns-"));
    const name = `knobwire-test-${process.pid}`;
    hub = await startHub({ dbPath: join(dir, "hub.db"), apiPort: 0, mdnsName: name, device: { host: "127.0.0.1", port: 0 } });
    const b = new Bonjour();
    try {
      const found = await new Promise<{ port: number; txt: Record<string, string> } | null>((resolve) => {
        const t = setTimeout(() => resolve(null), 4000);
        b.find({ type: "knobwire" }, (s) => {
          if (s.name === name) {
            clearTimeout(t);
            resolve({ port: s.port, txt: s.txt as Record<string, string> });
          }
        });
      });
      expect(found).not.toBeNull();
      expect(found!.port).toBe(hub.devicePort);
      expect(found!.txt).toMatchObject({ proto: "1", path: "/device/v1" });
    } finally {
      await new Promise<void>((r) => b.destroy(() => r()));
    }
  });
});
