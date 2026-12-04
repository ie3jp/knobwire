// Node globals the Hub code expects. Imported first, before any Hub module runs.
import { Buffer } from "buffer";

const g = globalThis as unknown as { Buffer?: typeof Buffer; process?: unknown };
g.Buffer ??= Buffer;
g.process ??= { env: {}, argv: [], cwd: () => "/", platform: "browser" };
