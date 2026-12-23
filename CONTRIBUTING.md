# Contributing

Thanks for helping. Small, focused pull requests are easiest to review.

## Before you open a pull request

```sh
pnpm install
pnpm typecheck
pnpm test
```

Prerequisites: Node.js 22.12+ (or 24+), pnpm, and a C++ compiler.
- macOS: `xcode-select --install`. Linux: `build-essential` (Debian/Ubuntu) or `gcc-c++ make`.
- `better-sqlite3` downloads a prebuilt binary for common platforms and compiles from source
  (with that compiler and Python 3) when there is none.
- The SDK tests (`tests/sdk-host.test.ts`) build the C++ core with `g++` (or `$CXX`). Without a
  compiler they are **skipped, not failed**: check the test summary for skipped tests before you
  report that everything passed.
- Building for an ESP32 needs Arduino IDE or arduino-cli with arduino-esp32 2.0.x; see docs/sdk.md.

## Rules

These apply to people and AI agents alike.

- Every behavior change needs a test, including failure paths (disconnects, timeouts, invalid
  input, auth failures).
- Knobwire is general-purpose: no code, names or charts specific to one device or product.
- TypeScript `strict` everywhere; no `any` in library code.
- `packages/protocol` defines every message shape. Change it first, then the Hub and the Mock
  Device.
- Business logic lives in the Hub (`packages/hub/src/hub.ts`). The Dashboard, CLI and MCP only
  call the REST API.
- Only claim that something works when a test or a run on real hardware shows it, and say which.
- Safety of physical devices (limits, interlocks, behavior on disconnect) belongs in the device
  firmware. The Hub and AI agents must never be the only safety layer.
- Do not copy code from GPL or proprietary projects. Check the license of any new dependency;
  runtime dependencies must be permissive (MIT, BSD, ISC, Apache-2.0).

## How the code is organized

```text
Human ── Dashboard / CLI ─┐            ┌─ MCP / API ── AI agent
                          └── REST API ┘   (127.0.0.1:7301 by default, bearer tokens)
                                │
                           Knobwire Hub  (hub.ts: the only business logic)
                                │
                     Device WebSocket endpoint  (0.0.0.0:7300/device/v1, HMAC auth)
                                │
                     Knobwire SDK / Mock Device
```

Packages:

```
packages/
  protocol/      message schemas for device protocol v1 (single source of truth)
  hub/           device endpoint, registry, telemetry, params, approvals, REST API
  dashboard/     Svelte 5 + uPlot web UI, served by the Hub
  cli/           command-line client
  mcp/           MCP server (stdio), a thin client of the Hub API
  client/        typed REST client shared by the CLI and MCP
  mock-device/   simulated device for tests and the demo
  web-demo/      static site: the Dashboard with the Hub in the browser, a simulated device, and USB devices
  sdk-arduino/   Arduino library (C++) for ESP32
docs/            SDK, device protocol, security
```

## Sign your commits (DCO)

By contributing you certify the [Developer Certificate of Origin 1.1](https://developercertificate.org/):
that you wrote the change or have the right to submit it under this project's licenses.
Add a sign-off line to each commit:

```sh
git commit -s
```

This adds `Signed-off-by: Your Name <you@example.com>`.

## Releasing the Arduino library

1. Raise `version` in `packages/sdk-arduino/library.properties` and merge it to `main`.
2. On `main`, run `scripts/arduino-library.sh --tag`, then push the tag it names.

The first time only, add `https://github.com/ie3jp/knobwire` to `repositories.txt` in
[arduino/library-registry](https://github.com/arduino/library-registry) with a pull request. The
newest tag of this repository must be an `arduino-` tag then. Library Manager picks up later tags by
itself. The library's name can't be changed after that.

## Licenses of contributions

Contributions to `packages/sdk-arduino` are licensed under MIT. All other contributions are
licensed under Apache-2.0.
