# Security

## What is protected

- **Devices** authenticate with a per-device secret (32 bytes) using HMAC-SHA256
  challenge-response. The secret is never sent.
- **Clients** (Dashboard, CLI, MCP) use bearer tokens with scopes `read`, `write`, `execute` and
  `admin`. The Hub stores only their SHA-256 hashes. Revoking a token closes its open Dashboard connections.
- **The client API** listens on `127.0.0.1:7301` by default. The device endpoint listens on the
  LAN (port 7300).
- **Risky operations** (params marked `safety.confirm`, actions marked `confirm`, reboot) wait for
  an approval. Only an `admin` token can approve, and an admin may approve its own request so one
  person can use Knobwire alone. Approvals expire after 10 minutes. Exception: a command (reboot,
  or an action marked `confirm`) sent by an admin from the Dashboard runs after the Dashboard asks
  "are you sure", since that person is the one who would approve it. In the CLI, `--now` (on
  `set`, `persist`, `revert`, `rollback`, `action`, `reboot`) does the same: with an admin token,
  a person types the device id at an interactive terminal and the request is approved and run at
  once. Without a terminal, or without an admin token, the request waits for an approval as usual.
- **AI agents** must not get an `admin` token. The MCP server refuses to start with one, and
  `knobwire approve` and `--now` ask a person to type an id in a terminal. An agent with shell
  access to an admin token could still get around that (for example by faking a terminal), so
  keep admin tokens away from where agents run.
- **Audit log:** param changes, actions, reboots, approvals, device and token changes made through
  the API, and device auth failures are logged with who made them.

## What is not protected

- Traffic between devices and the Hub is plain WebSocket. After authentication it is not
  encrypted. TLS (`wss`) is planned.
- The Hub database holds the device secrets (it needs them to check HMAC). The file is created with
  mode `0600`.
- Physical safety is the device's job: limits, interlocks, emergency stop and a safe state on
  disconnect belong in the firmware. Do not rely on the Hub, the network or an AI agent for them.

For access from outside your LAN, use a tunnel with its own login (for example Cloudflare Tunnel
with Access). Do not open port 7301 to an untrusted network.

## Signing in

- **First run:** while there is no admin token, the Hub prints a one-time setup link
  (`http://127.0.0.1:7301/#/setup?code=…`). Opening it creates the admin token. After 10 wrong
  codes the link stops working until the Hub restarts.
- **Another browser:** `pnpm hub login` prints a one-time link that expires after 10 minutes.
- **Demo only:** `pnpm demo` gives an admin token to any browser on the same computer, with one
  click. Never turn this on (`trustLocalhost`) on a shared computer, a real Hub, or behind a proxy
  or tunnel on the same computer.
