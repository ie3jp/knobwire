import { afterEach, describe, expect, it } from "vitest";
import { parseValue, printable, run } from "@knobwire/cli";
import { setup, waitFor, type Ctx } from "./helpers.js";

let ctx: Ctx;
afterEach(async () => ctx?.close());

async function cli(token: string, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  // a person at a terminal who types the expected confirmation
  const code = await run(argv, { out: (s) => out.push(s), err: (s) => err.push(s), confirm: async (_p, e) => e === argv[1] }, { KNOBWIRE_TOKEN: token, KNOBWIRE_API_URL: `http://127.0.0.1:${ctx.hub.apiPort}` });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("CLI", () => {
  it("shows device text in a terminal without running control sequences", () => {
    expect(printable("ok\u001b]52;c;aGk=\u0007x\nfake line")).toBe("ok\\x1b]52;c;aGk=\\x07x\\nfake line");
  });

  it("revert of a param that needs approval exits with 3, like set", async () => {
    ctx = await setup();
    const d = ctx.device({ deviceId: "cli-dev" });
    d.start();
    await waitFor(() => d.connected && ctx.hub.hub.devices.sessions.get("cli-dev")?.params.gain !== undefined);
    const r = await cli(ctx.writer, "revert", "cli-dev", "motor.limit");
    expect(r.code).toBe(3);
    expect(r.out).toMatch(/approval required/);
  });

  it("--now runs a command that needs approval at once, only for an admin at a terminal", async () => {
    ctx = await setup();
    const d = ctx.device({ deviceId: "cli-dev" });
    d.start();
    await waitFor(() => d.connected && ctx.hub.hub.devices.sessions.get("cli-dev")?.params.gain !== undefined);
    const pendingCount = () => ctx.hub.hub.listApprovals().filter((a) => a.status === "pending").length;

    const ok = await cli(ctx.admin, "action", "cli-dev", "calibrate", "--now");
    expect(ok.code).toBe(0);
    expect(ok.out).toMatch(/approved/);
    expect(pendingCount()).toBe(0);

    const set = await cli(ctx.admin, "set", "cli-dev", "motor.limit=25", "--now");
    expect(set.code).toBe(0);
    expect(d.values["motor.limit"]).toBe(25);

    // no terminal (a script or an agent's shell): the request stays waiting for approval
    const out: string[] = [];
    const noTty = await run(["action", "cli-dev", "calibrate", "--now"], { out: (x) => out.push(x), err: () => {} }, { KNOBWIRE_TOKEN: ctx.admin, KNOBWIRE_API_URL: `http://127.0.0.1:${ctx.hub.apiPort}` });
    expect(noTty).toBe(3);
    expect(pendingCount()).toBe(1);

    // a non-admin token cannot approve, so --now cannot run it either
    const agent = await cli(ctx.agent, "reboot", "cli-dev", "--now");
    expect(agent.code).toBe(1);
    expect(agent.err).toMatch(/403/);
  });

  it("parses values", () => {
    expect([parseValue("1.5"), parseValue("true"), parseValue("sine"), parseValue("")]).toEqual([1.5, true, "sine", ""]);
  });

  it("lists, sets, captures, analyzes and approves", async () => {
    ctx = await setup();
    const d = ctx.device({ deviceId: "cli-dev", sampleHz: 200, channels: 1 });
    d.start();
    await waitFor(() => d.connected && ctx.hub.hub.devices.sessions.get("cli-dev")?.params.gain !== undefined);

    const devs = await cli(ctx.reader, "devices");
    expect(devs.code).toBe(0);
    expect(devs.out).toMatch(/cli-dev\s+online\s+mock-0\.1\.0/);

    expect((await cli(ctx.reader, "params", "cli-dev")).out).toMatch(/gain\s+1\s+f32\s+-\s+0\.\.10/);
    const set = await cli(ctx.writer, "set", "cli-dev", "gain=2.5", "mode=square");
    expect(set.out).toContain("gain: 1 -> 2.5");
    expect(d.values).toMatchObject({ gain: 2.5, mode: "square" });

    const bad = await cli(ctx.writer, "set", "cli-dev", "gain=99");
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/out_of_range/);
    expect((await cli(ctx.reader, "set", "cli-dev", "gain=2")).err).toMatch(/403 forbidden/);

    const start = await cli(ctx.writer, "capture", "start", "cli-dev", "--metrics", "ch.0", "--duration", "400", "--label", "t1");
    const id = /capture (\w+) started/.exec(start.out)![1]!;
    await waitFor(async () => (await cli(ctx.reader, "captures", "--device", "cli-dev")).out.includes("done"), 3000);
    const an = await cli(ctx.reader, "analyze", id);
    expect(an.out).toMatch(/ch\.0\s+\d+/);
    const csv = await cli(ctx.reader, "csv", id);
    expect(csv.out.split("\n")[0]).toBe("metric,boot,t_dev_us,value");

    const appr = await cli(ctx.agent, "action", "cli-dev", "calibrate");
    expect(appr.code).toBe(3);
    const aid = /approval required: (\w+)/.exec(appr.out)![1]!;
    expect((await cli(ctx.agent, "approve", aid)).code).toBe(1);
    expect((await cli(ctx.admin, "approve", aid)).out.split("\n").at(-1)).toBe(`approved ${aid}`);

    const json = await cli(ctx.reader, "devices", "--json");
    expect(JSON.parse(json.out).devices[0].id).toBe("cli-dev");
    expect((await cli(ctx.reader, "nope")).code).toBe(2);
  });
});
