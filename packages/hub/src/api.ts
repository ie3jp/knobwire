/**
 * Client-facing REST API (Dashboard, CLI, MCP). Bound to 127.0.0.1 by default.
 * Auth: `Authorization: Bearer <token>`; each route requires one scope.
 * Optional `X-Knobwire-Via` header labels the interface (dashboard/cli/mcp) in the audit log.
 */
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";
import { bodyLimit } from "hono/body-limit";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Scalar } from "@knobwire/protocol";
import { HubError, type Actor, type Hub } from "./hub.js";
import { ALL_SCOPES, type Scope, type TokenRecord } from "./store.js";

type Env = { Variables: { token: TokenRecord; actor: Actor } };

const VIA = z.enum(["api", "dashboard", "cli", "mcp"]);

export interface ApiOptions {
  /**
   * One-time setup code for first run. While no admin token exists, `POST /api/v1/setup/claim`
   * with this code creates the admin token and returns it once. The code is printed only to the
   * Hub's terminal, so knowing it proves the same access as running `knobwire-hub init`.
   */
  setupCode?: string;
  /**
   * Let a browser on this same machine connect with one click (`POST /api/v1/setup/local`), without
   * a link. Off by default: any local process or OS user could then get an admin token. The demo
   * turns it on. Guarded by loopback peer address + Host + Origin checks (no CSRF / DNS rebinding).
   */
  trustLocalhost?: boolean;
  /** Where devices connect (port and WebSocket path), shown on the setup page so the sketch it generates is right. */
  device?: { port: number; path: string };
}

const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"];
const isLoopbackAddr = (a: string | undefined) => !!a && (a === "::1" || a.startsWith("127.") || a.startsWith("::ffff:127."));

const MAX_CLAIM_FAILURES = 10;

export function createApi(hub: Hub, opts: ApiOptions = {}): Hono<Env> {
  const app = new Hono<Env>();
  // Bodies are size-checked while they stream in, before auth and JSON parsing: a huge body must
  // not cost memory (setup routes are unauthenticated). Codex review 2026-12-01.
  const tooLarge = (c: Context<Env>) => c.json({ error: { code: "payload_too_large", message: "request body too large" } }, 413);
  app.use("/api/v1/setup/*", bodyLimit({ maxSize: 4 * 1024, onError: tooLarge }));
  app.use("/api/*", bodyLimit({ maxSize: 1024 * 1024, onError: tooLarge }));

  app.onError((err, c) => {
    if (err instanceof HubError) {
      return c.json({ error: { code: err.code, message: err.message, details: err.details ?? null } }, err.status);
    }
    if (err instanceof z.ZodError) {
      return c.json({ error: { code: "invalid_request", message: z.prettifyError(err) } }, 400);
    }
    console.error(err);
    return c.json({ error: { code: "internal", message: "internal error" } }, 500);
  });

  app.get("/healthz", (c) => c.json({ ok: true }));

  const auth: MiddlewareHandler<Env> = async (c, next) => {
    const h = c.req.header("authorization") ?? "";
    const m = /^Bearer\s+(\S+)$/i.exec(h);
    const token = m ? hub.store.verifyToken(m[1]!) : null;
    if (!token) return c.json({ error: { code: "unauthorized" } }, 401);
    const via = VIA.safeParse(c.req.header("x-knobwire-via") ?? c.req.header("x-pinloop-via") ?? "api"); // old clients still send X-Pinloop-Via
    c.set("token", token);
    c.set("actor", { id: token.id, name: token.name, via: via.success ? via.data : "api", admin: token.scopes.includes("admin") });
    await next();
  };
  const need =
    (scope: Scope): MiddlewareHandler<Env> =>
    async (c, next) => {
      const t = c.get("token");
      if (!t.scopes.includes(scope) && !t.scopes.includes("admin"))
        return c.json({ error: { code: "forbidden", message: `requires scope '${scope}'` } }, 403);
      await next();
    };

  // --- connecting a browser (no token yet, so these routes are outside `auth`) -------------
  // Three ways in: the first-run setup code (printed by `serve`), a one-time login code
  // (`knobwire-hub login`, works on a Hub that is already set up), or one click from this machine
  // when `trustLocalhost` is on. Each creates a fresh admin token for this browser.
  const hasAdmin = () => hub.store.listTokens().some((t) => t.scopes.includes("admin"));
  let claimFailures = 0;
  const localOk = (c: Context<Env>): boolean => {
    if (!opts.trustLocalhost) return false;
    let addr: string | undefined;
    try {
      addr = getConnInfo(c).remote.address;
    } catch {
      return false;
    }
    if (!isLoopbackAddr(addr)) return false;
    // A reverse proxy or tunnel on this machine also connects from loopback: a request it forwards
    // is not local. Refuse when a forwarding header is present (proxies that add none must not
    // forward /api/v1/setup at all; docs/security.md). Codex review 2026-12-01.
    if (["forwarded", "x-forwarded-for", "x-forwarded-host", "x-real-ip", "cf-connecting-ip"].some((h) => c.req.header(h) !== undefined)) return false;
    const host = c.req.header("host") ?? "";
    const hostname = host.replace(/:\d+$/, "");
    if (!LOOPBACK_HOSTS.includes(hostname)) return false; // DNS rebinding: evil.example → 127.0.0.1
    const origin = c.req.header("origin");
    return origin === undefined || origin === `http://${host}`; // a page on another site cannot use it
  };
  app.get("/api/v1/setup", (c) =>
    c.json({
      needed: !hasAdmin(),
      claimable: !!opts.setupCode && !hasAdmin() && claimFailures < MAX_CLAIM_FAILURES,
      local: localOk(c),
      // not secret (mDNS advertises it too); lets the setup page write the real port into the sketch
      device: opts.device ?? null,
    }),
  );
  const issue = (c: Context<Env>, how: string, name: string) => {
    const t = hub.store.createToken(name, ["admin"]);
    hub.store.addAudit({ actor: "setup", via: "dashboard", device_id: null, op: how, args: { id: t.id }, ok: true, result: null });
    return c.json({ ...t, name, scopes: ["admin"] }, 201);
  };
  app.post("/api/v1/setup/claim", async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      raw = {};
    }
    const { code } = z.object({ code: z.string().min(1).max(200) }).parse(raw);
    // Login codes (`knobwire-hub login`) are 128-bit, single use and expire in 10 min, so guessing is
    // hopeless; they are checked before the lock, so wrong guesses by anyone cannot stop the owner
    // from connecting with a fresh one (review 2026-11-28 #19). The lock protects the setup code.
    if (hub.store.consumeLoginCode(code)) return issue(c, "admin.login_claim", "browser");
    if (claimFailures >= MAX_CLAIM_FAILURES) throw new HubError(403, "setup_locked", "too many wrong codes; restart the Hub");
    const a = Buffer.from(code);
    const b = Buffer.from(opts.setupCode ?? "");
    const isSetup = !!opts.setupCode && a.length === b.length && timingSafeEqual(a, b);
    if (isSetup && hasAdmin()) throw new HubError(409, "setup_done", "this setup link was already used; run `knobwire-hub login` for a new link");
    if (!isSetup) {
      claimFailures++;
      hub.store.addAudit({ actor: "setup", via: "api", device_id: null, op: "admin.setup_claim", args: {}, ok: false, result: null });
      throw new HubError(403, "bad_setup_code", "this link is wrong, expired or already used");
    }
    return issue(c, "admin.setup_claim", "admin");
  });
  app.post("/api/v1/setup/local", (c) => {
    if (!localOk(c)) throw new HubError(403, "local_not_allowed", "one-click connect is only available on the Hub's own machine when enabled");
    return issue(c, "admin.local_claim", "browser (this PC)");
  });

  const api = new Hono<Env>();
  api.use("*", auth);

  const body = async <T extends z.ZodType>(c: Context<Env>, schema: T): Promise<z.infer<T>> => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      raw = {};
    }
    return schema.parse(raw);
  };
  const intParam = (v: string | undefined, def: number, max: number) => {
    const n = v === undefined ? def : Number(v);
    if (!Number.isInteger(n) || n <= 0) throw new HubError(400, "invalid_request", "limit must be a positive integer");
    return Math.min(n, max);
  };

  api.get("/whoami", (c) => c.json({ id: c.get("token").id, name: c.get("token").name, scopes: c.get("token").scopes }));
  api.get("/devices", need("read"), (c) => c.json({ devices: hub.listDevices() }));
  api.get("/devices/:id", need("read"), (c) => c.json(hub.getDevice(c.req.param("id"))));
  api.get("/devices/:id/schema", need("read"), (c) => c.json(hub.getSchema(c.req.param("id"))));
  // Display names kept on the Hub (win over the names the device declares). name null/"" = remove.
  api.put("/devices/:id/labels", need("write"), async (c) => {
    const b = await body(c, z.object({ kind: z.enum(["param", "metric", "action", "state"]), key: z.string().min(1).max(128), name: z.string().max(80).nullable() }));
    return c.json(hub.setLabel(c.req.param("id"), b.kind, b.key, b.name, c.get("actor")));
  });
  api.get("/devices/:id/params", need("read"), (c) => c.json({ params: hub.getParams(c.req.param("id")) }));
  api.get("/devices/:id/metrics", need("read"), (c) => {
    const ids = c.req.query("ids")?.split(",").filter(Boolean);
    return c.json(hub.getMetrics(c.req.param("id"), ids, intParam(c.req.query("limit"), 500, 20000)));
  });
  // Reduced telemetry kept on disk: from/to are Hub times (ms since epoch), default the last 10 min.
  api.get("/devices/:id/telemetry", need("read"), (c) => {
    const now = Date.now();
    const to = Number(c.req.query("to") ?? now);
    const from = Number(c.req.query("from") ?? to - 600_000);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) throw new HubError(400, "invalid_args", "from < to (ms)");
    const ids = c.req.query("metrics")?.split(",").filter(Boolean);
    return c.json(hub.getArchive(c.req.param("id"), ids, from, to, intParam(c.req.query("max_points"), 1000, 5000)));
  });
  api.get("/devices/:id/logs", need("read"), (c) =>
    c.json(hub.getLogs(c.req.param("id"), intParam(c.req.query("limit"), 200, 1000))),
  );
  api.get("/devices/:id/history", need("read"), (c) =>
    c.json({ history: hub.history(c.req.param("id"), intParam(c.req.query("limit"), 200, 5000)) }),
  );

  api.put("/devices/:id/params", need("write"), async (c) => {
    // `expect`: the values the client edited from. If any differs from the device's current value,
    // nothing is sent and the reply is 409 param_conflict (someone else changed it meanwhile).
    const b = await body(c, z.object({ values: z.record(z.string(), z.unknown()), expect: z.record(z.string(), z.unknown()).optional() }));
    const r = await hub.setParams(c.req.param("id"), b.values, c.get("actor"), { expect: b.expect as Record<string, Scalar> | undefined });
    return c.json(r, r.approval ? 202 : 200);
  });
  api.post("/devices/:id/params/:pid/persist", need("write"), async (c) => {
    // optional {"expect": value}: refuse (409) if the current value is not what the caller saw
    const body = (await c.req.json().catch(() => ({}))) as { expect?: unknown };
    const ex = body && typeof body === "object" && ["number", "string", "boolean"].includes(typeof body.expect) ? (body.expect as Scalar) : undefined;
    return c.json(await hub.persistOrRevert(c.req.param("id"), c.req.param("pid"), "persist", c.get("actor"), ex === undefined ? {} : { expect: ex }));
  });
  api.post("/devices/:id/params/:pid/revert", need("write"), async (c) => {
    const r = await hub.persistOrRevert(c.req.param("id"), c.req.param("pid"), "revert", c.get("actor"));
    return c.json(r, "approval" in r && r.approval ? 202 : 200);
  });
  api.post("/devices/:id/history/:hid/rollback", need("write"), async (c) => {
    const hid = Number(c.req.param("hid"));
    if (!Number.isInteger(hid)) throw new HubError(400, "invalid_request");
    const r = await hub.rollback(c.req.param("id"), hid, c.get("actor"));
    return c.json(r, r.approval ? 202 : 200);
  });
  api.post("/devices/:id/actions/:aid", need("execute"), async (c) => {
    const b = await body(c, z.object({ args: z.record(z.string(), z.unknown()).default({}) }));
    const r = await hub.invokeAction(c.req.param("id"), c.req.param("aid"), b.args, c.get("actor"));
    return c.json(r, r.approval ? 202 : 200);
  });
  api.post("/devices/:id/reboot", need("execute"), async (c) => {
    const r = await hub.reboot(c.req.param("id"), c.get("actor"));
    return c.json(r, r.approval ? 202 : 200);
  });

  // --- long logs ---------------------------------------------------------------
  const numQ = (v: string | undefined) => (v === undefined || v === "" || !Number.isFinite(Number(v)) ? undefined : Number(v));
  api.post("/devices/:id/longlogs", need("write"), async (c) => {
    const b = await body(c, z.object({
      metrics: z.array(z.string()).max(256).optional(),
      duration_ms: z.number().int().positive().max(366 * 24 * 3600_000).optional(),
      label: z.string().max(200).optional(),
    }));
    return c.json(hub.startLongLog(c.req.param("id"), b, c.get("actor")), 201);
  });
  api.get("/longlogs", need("read"), (c) => c.json(hub.listLongLogs(c.req.query("device"))));
  api.get("/longlogs/:lid", need("read"), (c) => c.json(hub.getLongLogDetail(c.req.param("lid"))));
  api.post("/longlogs/:lid/stop", need("write"), (c) => c.json(hub.stopLongLog(c.req.param("lid"), c.get("actor"))));
  api.delete("/longlogs/:lid", need("write"), (c) => {
    hub.deleteLongLog(c.req.param("lid"), c.get("actor"));
    return c.json({ ok: true });
  });
  api.get("/longlogs/:lid/series", need("read"), (c) =>
    c.json(hub.longLogSeries(c.req.param("lid"), c.req.query("metrics")?.split(",").filter(Boolean), numQ(c.req.query("from")), numQ(c.req.query("to")), intParam(c.req.query("max_points"), 2000, 20_000))),
  );
  api.get("/longlogs/:lid/csv", need("read"), (c) => {
    const lid = c.req.param("lid");
    const gen = hub.longLogCsv(lid, c.req.query("metrics")?.split(",").filter(Boolean));
    const stream = new ReadableStream<Uint8Array>({
      pull(ctl) {
        const enc = new TextEncoder();
        const r = gen.next();
        if (r.done) ctl.close();
        else ctl.enqueue(enc.encode(r.value));
      },
    });
    return new Response(stream, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="longlog-${lid}.csv"` } });
  });

  // --- captures ----------------------------------------------------------------
  const metricsQ = (c: Context<Env>) => c.req.query("metrics")?.split(",").filter(Boolean);
  api.post("/devices/:id/captures", need("write"), async (c) => {
    const b = await body(c, z.object({
      metrics: z.array(z.string()).max(256).optional(),
      duration_ms: z.number().int().positive().max(24 * 3600_000).optional(),
      label: z.string().max(200).optional(),
    }));
    return c.json(hub.startCapture(c.req.param("id"), b, c.get("actor")), 201);
  });
  api.get("/captures", need("read"), (c) =>
    c.json({ captures: hub.store.listCaptures(c.req.query("device"), intParam(c.req.query("limit"), 100, 1000)) }),
  );
  api.get("/captures/compare", need("read"), (c) => {
    const a = c.req.query("a");
    const b = c.req.query("b");
    if (!a || !b) throw new HubError(400, "invalid_request", "a and b are required");
    return c.json(hub.compareCaptures(a, b, metricsQ(c)));
  });
  api.get("/captures/:cid", need("read"), (c) => c.json(hub.getCapture(c.req.param("cid"))));
  api.post("/captures/:cid/stop", need("write"), (c) => c.json(hub.stopCapture(c.req.param("cid"), c.get("actor"))));
  api.get("/captures/:cid/series", need("read"), (c) =>
    c.json(hub.captureSeries(c.req.param("cid"), metricsQ(c), intParam(c.req.query("max_points"), 2000, 100_000))),
  );
  api.get("/captures/:cid/analysis", need("read"), (c) => c.json(hub.analyzeCapture(c.req.param("cid"), metricsQ(c))));
  api.get("/captures/:cid/csv", need("read"), (c) => {
    const csv = hub.captureCsv(c.req.param("cid"), metricsQ(c));
    return c.body(csv, 200, { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="capture-${c.req.param("cid")}.csv"` });
  });

  api.get("/approvals", need("read"), (c) => c.json({ approvals: hub.listApprovals() }));
  api.post("/approvals/:aid/:decision{approve|reject}", need("admin"), async (c) => {
    const decision = c.req.param("decision") as "approve" | "reject";
    return c.json(await hub.decideApproval(c.req.param("aid"), decision, c.get("actor")));
  });

  api.get("/audit", need("admin"), (c) => c.json({ audit: hub.store.audit(intParam(c.req.query("limit"), 200, 5000)) }));

  // --- admin -----------------------------------------------------------------
  api.post("/admin/devices", need("admin"), async (c) => {
    const b = await body(c, z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/).max(64), name: z.string().max(100).optional() }));
    if (hub.store.getDevice(b.id)) throw new HubError(409, "device_exists");
    const secret = hub.store.addDevice(b.id, b.name);
    hub.store.addAudit({ actor: c.get("actor").name, via: c.get("actor").via, device_id: b.id, op: "admin.device_add", args: { id: b.id }, ok: true, result: null });
    return c.json({ id: b.id, secret }, 201);
  });
  api.delete("/admin/devices/:id", need("admin"), (c) => {
    hub.removeDevice(c.req.param("id"), c.get("actor"));
    return c.json({ ok: true });
  });
  api.post("/admin/tokens", need("admin"), async (c) => {
    const b = await body(c, z.object({ name: z.string().min(1).max(100), scopes: z.array(z.enum(ALL_SCOPES as [Scope, ...Scope[]])).min(1) }));
    const t = hub.store.createToken(b.name, b.scopes);
    const a = c.get("actor");
    hub.store.addAudit({ actor: a.name, via: a.via, device_id: null, op: "admin.token_create", args: { id: t.id, name: b.name, scopes: b.scopes }, ok: true, result: null });
    return c.json(t, 201);
  });
  api.get("/admin/tokens", need("admin"), (c) => c.json({ tokens: hub.store.listTokens() }));
  api.delete("/admin/tokens/:tid", need("admin"), (c) => {
    if (!hub.store.revokeToken(c.req.param("tid"))) throw new HubError(404, "unknown_token");
    const a = c.get("actor");
    hub.store.addAudit({ actor: a.name, via: a.via, device_id: null, op: "admin.token_revoke", args: { id: c.req.param("tid") }, ok: true, result: null });
    hub.revokeLiveSessions(c.req.param("tid"));
    return c.json({ ok: true });
  });

  app.route("/api/v1", api);
  return app;
}
