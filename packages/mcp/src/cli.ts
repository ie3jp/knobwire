#!/usr/bin/env -S npx tsx
/**
 * knobwire-mcp — stdio MCP server for Claude Code, Codex and other MCP clients.
 * Env: KNOBWIRE_API_URL (default http://127.0.0.1:7301), KNOBWIRE_TOKEN (required; read,write,execute only, never admin).
 *      KNOBWIRE_MCP_READONLY=1 registers only the read tools (tools the token cannot use are never registered).
 *
 *   claude mcp add knobwire -e KNOBWIRE_TOKEN=plt_... -- npx tsx /path/to/knobwire/packages/mcp/src/cli.ts
 */
import { adoptLegacyEnv } from "@knobwire/protocol";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { assertAgentToken, createMcpServer, HubClient } from "./index.js";

adoptLegacyEnv(process.env); // PINLOOP_* → KNOBWIRE_* (renamed 2026-11-30)

const token = process.env.KNOBWIRE_TOKEN;
if (!token) {
  console.error("KNOBWIRE_TOKEN is required (create one with: knobwire-hub token add mcp read,write,execute)");
  process.exit(1);
}
const client = new HubClient(process.env.KNOBWIRE_API_URL ?? "http://127.0.0.1:7301", token, "mcp");
let scopes: string[];
try {
  scopes = (await assertAgentToken(client)).scopes;
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}
// KNOBWIRE_MCP_READONLY=1 exposes only read tools even if the token could write.
if (process.env.KNOBWIRE_MCP_READONLY === "1") scopes = scopes.filter((s) => s === "read");
const server = createMcpServer(client, { scopes });
await server.connect(new StdioServerTransport());
