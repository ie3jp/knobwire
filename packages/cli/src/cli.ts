#!/usr/bin/env -S npx tsx
import { adoptLegacyEnv } from "@knobwire/protocol";
import { createInterface } from "node:readline/promises";
import { run, type Io } from "./index.js";

adoptLegacyEnv(process.env); // PINLOOP_* → KNOBWIRE_* (renamed 2026-11-30)

const io: Io = {
  out: (s) => process.stdout.write(s + "\n"),
  err: (s) => process.stderr.write(s + "\n"),
};
// Interactive confirmation only when both ends are a terminal (not a pipe or an agent's shell).
if (process.stdin.isTTY && process.stdout.isTTY) {
  io.confirm = async (prompt, expect) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return (await rl.question(prompt)).trim() === expect;
    } finally {
      rl.close();
    }
  };
}
process.exitCode = await run(process.argv.slice(2), io);
