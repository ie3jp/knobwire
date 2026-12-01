import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { request } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startHub, type RunningHub } from "@knobwire/hub";

let hub: RunningHub | null = null;
let dir: string | null = null;
afterEach(async () => {
  await hub?.close();
  hub = null;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

async function start(setupCode?: string | false, trustLocalhost = false) {
  dir = mkdtempSync(join(tmpdir(), "knobwire-setup-"));
  hub = await startHub({ dbPath: join(dir, "hub.db"), apiPort: 0, device: { port: 0 }, dashboardDir: false, mdnsName: false, setupCode, trustLocalhost });
  const base = `http://127.0.0.1:${hub.apiPort}/api/v1`;
  const call = async (path: string, init: RequestInit & { token?: string } = {}) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (init.token) headers.authorization = `Bearer ${init.token}`;
    const r = await fetch(base + path, { ...init, headers });
    return { status: r.status, body: (await r.json()) as any };
  };
  return { call };
}

describe("first-run setup claim", () => {
  it("creates the admin token once with the right code", async () => {
    const { call } = await start("code-123");
    expect(hub!.setupCode).toBe("code-123");
    expect((await call("/setup")).body).toEqual({ needed: true, claimable: true, local: false, device: { port: hub!.devicePort, path: "/device/v1" } });

    const ok = await call("/setup/claim", { method: "POST", body: JSON.stringify({ code: "code-123" }) });
    expect(ok.status).toBe(201);
    expect(ok.body.token).toMatch(/^plt_/);
    expect((await call("/whoami", { token: ok.body.token })).body.scopes).toEqual(["admin"]);

    // second claim is refused, even with the right code
    const again = await call("/setup/claim", { method: "POST", body: JSON.stringify({ code: "code-123" }) });
    expect(again.status).toBe(409);
    expect((await call("/setup")).body).toMatchObject({ needed: false, claimable: false, local: false });
  });

  it("rejects wrong codes and locks after repeated failures", async () => {
    const { call } = await start("right-code");
    for (let i = 0; i < 10; i++) {
      const r = await call("/setup/claim", { method: "POST", body: JSON.stringify({ code: `wrong-${i}` }) });
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe("bad_setup_code");
    }
    const locked = await call("/setup/claim", { method: "POST", body: JSON.stringify({ code: "right-code" }) });
    expect(locked.status).toBe(403);
    expect(locked.body.error.code).toBe("setup_locked");
    expect((await call("/setup")).body.claimable).toBe(false);
    // a login code issued on the Hub machine still works: the lock only guards the setup code
    const fresh = hub!.hub.store.createLoginCode();
    const ok = await call("/setup/claim", { method: "POST", body: JSON.stringify({ code: fresh }) });
    expect(ok.status).toBe(201);
  });

  it("is disabled when setupCode is false, and validates the body", async () => {
    const { call } = await start(false);
    expect(hub!.setupCode).toBeNull();
    expect((await call("/setup/claim", { method: "POST", body: "{}" })).status).toBe(400);
    expect((await call("/setup/claim", { method: "POST", body: JSON.stringify({ code: "x" }) })).status).toBe(403);
  });

  it("other API routes still require a token", async () => {
    const { call } = await start("c");
    expect((await call("/devices")).status).toBe(401);
  });
});

/** raw request so the Host header can be forged (fetch does not allow it) */
function raw(port: number, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const r = request({ host: "127.0.0.1", port, path, method: "POST", headers }, (res) => (res.resume(), resolve(res.statusCode ?? 0)));
    r.on("error", reject);
    r.end();
  });
}

describe("connecting another browser", () => {
  it("accepts a one-time login code on a Hub that is already set up", async () => {
    const { call } = await start("first");
    await call("/setup/claim", { method: "POST", body: JSON.stringify({ code: "first" }) });
    const code = hub!.hub.store.createLoginCode();
    const ok = await call("/setup/claim", { method: "POST", body: JSON.stringify({ code }) });
    expect(ok.status).toBe(201);
    expect(ok.body.name).toBe("browser");
    expect((await call("/whoami", { token: ok.body.token })).body.scopes).toEqual(["admin"]);
    // single use
    const again = await call("/setup/claim", { method: "POST", body: JSON.stringify({ code }) });
    expect(again.status).toBe(403);
    expect(again.body.error.code).toBe("bad_setup_code");
  });

  it("refuses an expired login code", async () => {
    const { call } = await start(false);
    const code = hub!.hub.store.createLoginCode(-1);
    expect((await call("/setup/claim", { method: "POST", body: JSON.stringify({ code }) })).status).toBe(403);
  });

  it("one-click local connect is off by default", async () => {
    const { call } = await start(false);
    expect((await call("/setup")).body.local).toBe(false);
    const r = await call("/setup/local", { method: "POST", body: "{}" });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe("local_not_allowed");
  });

  it("one-click local connect, when enabled, refuses other sites and rebinding hosts", async () => {
    const { call } = await start(false, true);
    const port = hub!.apiPort;
    expect((await call("/setup")).body.local).toBe(true);
    const own = `http://127.0.0.1:${port}`;
    expect(await raw(port, "/api/v1/setup/local", { host: `127.0.0.1:${port}`, origin: own })).toBe(201);
    expect(await raw(port, "/api/v1/setup/local", { host: `localhost:${port}`, origin: `http://localhost:${port}` })).toBe(201);
    // a web page on another site
    expect(await raw(port, "/api/v1/setup/local", { host: `127.0.0.1:${port}`, origin: "https://evil.example" })).toBe(403);
    // DNS rebinding: the browser thinks it talks to evil.example
    expect(await raw(port, "/api/v1/setup/local", { host: `evil.example:${port}`, origin: `http://evil.example:${port}` })).toBe(403);
    // forwarded by a reverse proxy or tunnel on this machine: not local (Codex review 2026-12-01)
    expect(await raw(port, "/api/v1/setup/local", { host: `127.0.0.1:${port}`, "x-forwarded-for": "203.0.113.9" })).toBe(403);
    const ok = await call("/setup/local", { method: "POST", body: "{}" });
    expect(ok.status).toBe(201);
    expect((await call("/whoami", { token: ok.body.token })).body.scopes).toEqual(["admin"]);
  });
});
