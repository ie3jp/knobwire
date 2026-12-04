/**
 * knobwire CLI — a thin client of the Hub REST API.
 * `run(argv, io)` is exported so it can be tested without spawning processes.
 */
import { HubApiError, HubClient } from "@knobwire/client";

export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
  /**
   * Asks a human to confirm an approval interactively. Undefined when there is no terminal
   * (scripts, AI agents): `approve` then refuses. See docs/security.md.
   */
  confirm?: (prompt: string, expect: string) => Promise<boolean>;
}

export const USAGE = `usage: knobwire <command> [args] [--json]

  devices                                 list devices
  device <id>                             device details
  schema <id>                             params, metrics, actions
  params <id>                             current param values
  set <id> <param>=<value> ...            change params (RAM only)
  persist <id> <param> | revert <id> <param>
  history <id>                            param change history
  rollback <id> <history-id>              restore the value before a change
  action <id> <action> [<arg>=<value> ...]
  reboot <id>
  logs <id> [--limit N]
  capture start <id> [--metrics a,b] [--duration ms] [--label text]
  capture stop <capture-id>
  captures [--device id]
  analyze <capture-id> [--metrics a,b]
  compare <capture-a> <capture-b> [--metrics a,b]
  csv <capture-id> [--metrics a,b]        CSV to stdout
  approvals                               pending and past approvals
  approve <approval-id> | reject <approval-id>   (needs an admin token)

  --now   with set, persist, revert, rollback, action or reboot: if the Hub asks for an
          approval, approve it here and run at once. Needs an admin token and a person at
          an interactive terminal, who types the device id to confirm.

env: KNOBWIRE_API_URL (default http://127.0.0.1:7301), KNOBWIRE_TOKEN`;

/** "1.5" → 1.5, "true" → true, anything else stays a string. */
export function parseValue(s: string): number | boolean | string {
  if (s === "true") return true;
  if (s === "false") return false;
  if (s.trim() !== "" && Number.isFinite(Number(s))) return Number(s);
  return s;
}

function parseAssignments(items: string[]): Record<string, number | boolean | string> {
  const out: Record<string, number | boolean | string> = {};
  for (const it of items) {
    const i = it.indexOf("=");
    if (i <= 0) throw new UsageError(`expected key=value, got '${it}'`);
    out[it.slice(0, i)] = parseValue(it.slice(i + 1));
  }
  return out;
}

class UsageError extends Error {}

function splitFlags(argv: string[]): { pos: string[]; flags: Record<string, string | true> } {
  const pos: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (k === "json" || k === "now" || next === undefined || next.startsWith("--")) flags[k] = true;
      else {
        flags[k] = next;
        i++;
      }
    } else pos.push(a);
  }
  return { pos, flags };
}

function table(rows: Record<string, unknown>[], cols: string[]): string {
  const cell = (v: unknown) => (v === null || v === undefined ? "-" : typeof v === "object" ? JSON.stringify(v) : String(v));
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => cell(r[c]).length)));
  const line = (vals: string[]) => vals.map((v, i) => v.padEnd(w[i]!)).join("  ").trimEnd();
  return [line(cols), ...rows.map((r) => line(cols.map((c) => cell(r[c]))))].join("\n");
}

/** Device text shown in a terminal: control characters (ESC, OSC…) are made visible, never run. */
export const printable = (s: string) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`).replace(/\n/g, "\\n");

const fmtTime = (ms: unknown) => (typeof ms === "number" ? new Date(ms).toISOString().replace("T", " ").slice(0, 19) : "-");

export async function run(argv: string[], io: Io, env: Record<string, string | undefined> = process.env): Promise<number> {
  const { pos, flags } = splitFlags(argv);
  const [cmd, ...args] = pos;
  if (!cmd || cmd === "help" || flags.help) {
    io.out(USAGE);
    return cmd ? 0 : 2;
  }
  const token = env.KNOBWIRE_TOKEN;
  if (!token) {
    io.err("KNOBWIRE_TOKEN is not set");
    return 2;
  }
  const c = new HubClient(env.KNOBWIRE_API_URL ?? "http://127.0.0.1:7301", token, "cli");
  const enc = encodeURIComponent;
  const json = flags.json === true;
  const metricsQ = (prefix: "?" | "&") => (typeof flags.metrics === "string" ? `${prefix}metrics=${enc(flags.metrics)}` : "");
  const need = (n: number) => {
    if (args.length < n) throw new UsageError(`'${cmd}' needs ${n} argument(s)\n\n${USAGE}`);
  };
  const print = (data: unknown, human?: () => string) => io.out(json || !human ? JSON.stringify(data, null, 2) : human());
  /** Every command that can wait for approval ends the same way: exit code 3, JSON with --json. */
  const pending = async (data: { approval?: { id: string; kind?: string; target?: string } | null }): Promise<number | null> => {
    if (!data.approval) return null;
    const a = data.approval;
    if (flags.now === true) {
      // Same rule as `approve`: a person at a terminal confirms, so an agent's shell cannot use --now.
      if (!io.confirm) io.err("--now needs an interactive terminal (a person must confirm); the request is waiting for approval instead.");
      else {
        const dev = args[0]!;
        io.out(`${a.kind ?? "request"} ${a.target ?? ""} on ${dev} needs an approval.`);
        if (!(await io.confirm(`type the device id (${dev}) to run it now: `, dev))) {
          await c.req("POST", `/approvals/${enc(a.id)}/reject`).catch(() => {});
          io.err("not run (request rejected)");
          return 1;
        }
        const r = (await c.req<{ status: string; result?: unknown; error?: unknown }>("POST", `/approvals/${enc(a.id)}/approve`)).data;
        print(r, () => `${r.status}: ${JSON.stringify(r.result ?? r.error ?? null)}`);
        return r.status === "approved" ? 0 : 1;
      }
    }
    if (json) io.out(JSON.stringify(data, null, 2));
    else io.out(`approval required: ${a.id} (not run yet; approve with: knobwire approve ${a.id})`);
    return 3;
  };

  try {
    switch (cmd) {
      case "devices": {
        const { data } = await c.req<{ devices: Record<string, unknown>[] }>("GET", "/devices");
        print(data, () =>
          table(data.devices.map((d) => ({ ...d, online: d.online ? "online" : "offline", last_seen: fmtTime(d.last_seen) })), ["id", "online", "fw", "board", "last_seen"]),
        );
        return 0;
      }
      case "device":
        need(1);
        print((await c.req("GET", `/devices/${enc(args[0]!)}`)).data);
        return 0;
      case "schema":
        need(1);
        print((await c.req("GET", `/devices/${enc(args[0]!)}/schema`)).data);
        return 0;
      case "params": {
        need(1);
        const { data } = await c.req<{ params: Record<string, unknown>[] }>("GET", `/devices/${enc(args[0]!)}/params`);
        print(data, () =>
          table(data.params.map((p) => ({ ...p, range: p.min !== undefined || p.max !== undefined ? `${p.min ?? ""}..${p.max ?? ""}` : (p.options as string[] | undefined)?.join("|") ?? "", flags: [p.readonly ? "ro" : "", p.persist ? "persist" : "", (p.safety as { confirm?: boolean } | undefined)?.confirm ? "confirm" : ""].filter(Boolean).join(",") })), ["id", "value", "type", "unit", "range", "flags"]),
        );
        return 0;
      }
      case "set": {
        need(2);
        const { data } = await c.req<{ applied: Record<string, { prev: unknown; value: unknown }>; approval?: { id: string } }>("PUT", `/devices/${enc(args[0]!)}/params`, { values: parseAssignments(args.slice(1)) });
        const waitS = await pending(data);
        if (waitS !== null) return waitS;
        print(data, () => Object.entries(data.applied).map(([k, v]) => `${k}: ${JSON.stringify(v.prev)} -> ${JSON.stringify(v.value)}`).join("\n"));
        return 0;
      }
      case "persist":
      case "revert": {
        need(2);
        const { data } = await c.req<{ approval?: { id: string } }>("POST", `/devices/${enc(args[0]!)}/params/${enc(args[1]!)}/${cmd}`);
        const waitR = await pending(data);
        if (waitR !== null) return waitR;
        print(data);
        return 0;
      }
      case "history": {
        need(1);
        const { data } = await c.req<{ history: Record<string, unknown>[] }>("GET", `/devices/${enc(args[0]!)}/history`);
        print(data, () => table(data.history.map((h) => ({ ...h, ts: fmtTime(h.ts), ok: h.ok ? "ok" : `FAIL ${h.error}` })), ["id", "ts", "param_id", "op", "prev", "next", "actor", "via", "ok"]));
        return 0;
      }
      case "rollback": {
        need(2);
        const { data } = await c.req<{ approval?: { id: string } }>("POST", `/devices/${enc(args[0]!)}/history/${enc(args[1]!)}/rollback`);
        const waitB = await pending(data);
        if (waitB !== null) return waitB;
        print(data);
        return 0;
      }
      case "action": {
        need(2);
        const { data } = await c.req<{ approval?: { id: string } }>("POST", `/devices/${enc(args[0]!)}/actions/${enc(args[1]!)}`, { args: parseAssignments(args.slice(2)) });
        const waitA = await pending(data);
        if (waitA !== null) return waitA;
        print(data);
        return 0;
      }
      case "reboot": {
        need(1);
        const { data } = await c.req<{ approval?: { id: string }; result?: unknown }>("POST", `/devices/${enc(args[0]!)}/reboot`);
        const waitR2 = await pending(data);
        if (waitR2 !== null) return waitR2;
        print(data, () => "rebooting");
        return 0;
      }
      case "logs": {
        need(1);
        const limit = typeof flags.limit === "string" ? flags.limit : "50";
        const { data } = await c.req<{ logs: { hub_ms: number; level: string; msg: string }[] }>("GET", `/devices/${enc(args[0]!)}/logs?limit=${enc(limit)}`);
        print(data, () => data.logs.map((l) => `${fmtTime(l.hub_ms)} ${l.level.padEnd(5)} ${printable(l.msg)}`).join("\n"));
        return 0;
      }
      case "capture": {
        const sub = args[0];
        if (sub === "start") {
          if (!args[1]) throw new UsageError(USAGE);
          const body: Record<string, unknown> = {};
          if (typeof flags.metrics === "string") body.metrics = flags.metrics.split(",");
          if (typeof flags.duration === "string") body.duration_ms = Number(flags.duration);
          if (typeof flags.label === "string") body.label = flags.label;
          const { data } = await c.req<{ id: string }>("POST", `/devices/${enc(args[1])}/captures`, body);
          print(data, () => `capture ${data.id} started`);
          return 0;
        }
        if (sub === "stop") {
          if (!args[1]) throw new UsageError(USAGE);
          const { data } = await c.req<{ id: string; status: string; meta: { samples?: number } }>("POST", `/captures/${enc(args[1])}/stop`);
          print(data, () => `capture ${data.id} ${data.status} (${data.meta.samples ?? 0} samples)`);
          return 0;
        }
        throw new UsageError(USAGE);
      }
      case "captures": {
        const q = typeof flags.device === "string" ? `?device=${enc(flags.device)}` : "";
        const { data } = await c.req<{ captures: Record<string, unknown>[] }>("GET", `/captures${q}`);
        print(data, () => table(data.captures.map((x) => ({ ...x, started_at: fmtTime(x.started_at), samples: (x.meta as { samples?: number }).samples })), ["id", "device_id", "label", "status", "started_at", "samples"]));
        return 0;
      }
      case "analyze": {
        need(1);
        const { data } = await c.req<{ stats: Record<string, Record<string, unknown>> }>("GET", `/captures/${enc(args[0]!)}/analysis${metricsQ("?")}`);
        const f = (v: unknown) => (typeof v === "number" ? Number(v.toPrecision(5)) : v);
        print(data, () => table(Object.entries(data.stats).map(([m, s]) => ({ metric: m, n: s.count, mean: f(s.mean), std: f(s.std), rms: f(s.rms), min: f(s.min), max: f(s.max), rate_hz: f(s.sample_rate_hz), missing: s.missing_samples })), ["metric", "n", "mean", "std", "rms", "min", "max", "rate_hz", "missing"]));
        return 0;
      }
      case "compare": {
        need(2);
        const { data } = await c.req<{ param_changes: Record<string, { a: unknown; b: unknown }>; metrics: Record<string, Record<string, { a: number | null; b: number | null; ratio: number | null }>>; warnings: string[] }>(
          "GET", `/captures/compare?a=${enc(args[0]!)}&b=${enc(args[1]!)}${metricsQ("&")}`);
        print(data, () => {
          const f = (v: number | null) => (v === null ? "-" : String(Number(v.toPrecision(4))));
          const p = Object.entries(data.param_changes).map(([k, v]) => `  ${k}: ${JSON.stringify(v.a)} -> ${JSON.stringify(v.b)}`);
          const rows = Object.entries(data.metrics).map(([m, s]) => ({ metric: m, mean: `${f(s.mean!.a)} -> ${f(s.mean!.b)}`, std: `${f(s.std!.a)} -> ${f(s.std!.b)}`, std_ratio: f(s.std!.ratio) }));
          return [`params changed:${p.length ? "" : " none"}`, ...p, "", table(rows, ["metric", "mean", "std", "std_ratio"]), ...data.warnings.map((w) => `warning: ${w}`)].join("\n");
        });
        return 0;
      }
      case "csv": {
        need(1);
        const { data } = await c.req<string>("GET", `/captures/${enc(args[0]!)}/csv${metricsQ("?")}`);
        io.out(String(data).trimEnd());
        return 0;
      }
      case "approvals": {
        const { data } = await c.req<{ approvals: Record<string, unknown>[] }>("GET", "/approvals");
        print(data, () => table(data.approvals.map((a) => ({ ...a, created_at: fmtTime(a.created_at), by: (a.requested_by as { name: string; via: string }).name + "/" + (a.requested_by as { via: string }).via })), ["id", "status", "device_id", "kind", "target", "args", "by", "created_at"]));
        return 0;
      }
      case "approve":
      case "reject": {
        need(1);
        const aid = args[0]!;
        if (cmd === "approve") {
          // Approving runs a safety-critical operation. Require a person at a terminal so an AI
          // agent that can run shell commands cannot approve its own request with this CLI.
          if (!io.confirm) {
            io.err("approve needs an interactive terminal (a person must confirm). Use the Dashboard, or run it in a terminal.");
            return 2;
          }
          const list = (await c.req<{ approvals: { id: string; kind: string; target: string; device_id: string; args: unknown; requested_by: { name: string; via: string } }[] }>("GET", "/approvals")).data.approvals;
          const a = list.find((x) => x.id === aid);
          if (a) io.out(`${a.kind} ${a.target} on ${a.device_id} ${JSON.stringify(a.args)} requested by ${a.requested_by.name} via ${a.requested_by.via}`);
          if (!(await io.confirm(`type the approval id (${aid}) to approve: `, aid))) {
            io.err("not approved");
            return 1;
          }
        }
        const r = (await c.req<{ status: string }>("POST", `/approvals/${enc(aid)}/${cmd}`)).data;
        print(r, () => `${cmd}d ${aid}`);
        return 0;
      }
      default:
        throw new UsageError(`unknown command '${cmd}'\n\n${USAGE}`);
    }
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(e.message);
      return 2;
    }
    if (e instanceof HubApiError) {
      io.err(`error ${e.status} ${e.code}: ${printable(e.message)}`);
      // per-param outcome of a failed set (what was applied, rolled back, or could not be put back)
      const details = (e.body as { error?: { details?: { results?: Record<string, { status: string; value?: unknown }> } } } | null)?.error?.details;
      if (details?.results) {
        if (json) io.err(JSON.stringify(details, null, 2));
        else for (const [pid, r] of Object.entries(details.results)) io.err(`  ${pid}: ${r.status}${r.value !== undefined ? ` (now ${JSON.stringify(r.value)})` : ""}`);
      }
      return 1;
    }
    io.err(`error: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}
