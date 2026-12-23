<h1><picture><source media="(prefers-color-scheme: dark)" srcset="docs/brand/knobwire-mark-white.svg"><img src="docs/brand/knobwire-mark-black.svg" width="36" height="36" alt="" align="absmiddle"></picture> Knobwire</h1>

[English](README.md) · [日本語](README.ja.md)

Knobwire is a local tool for tuning embedded devices while they run. You change parameters from a
browser, and Knobwire measures the device before and after each change so you can compare the two
and keep or undo the change. You don't rebuild or reflash the firmware.

To use it, add a few lines to your firmware that declare params (values you can change) and
metrics (values the device measures). Then connect the board by USB and open
[ie3jp.github.io/knobwire](https://ie3jp.github.io/knobwire/): the page shows a control for each
param and a live chart for each metric. Nothing is installed on the computer, there is no account,
and the readings stay in your browser.

> **Status: early.** Automated tests run against a simulated device. The USB connection has been
> tested with the C++ library running on a PC, not on a real board yet. Over Wi-Fi, Knobwire has
> been used on one ESP32-S3 board ([details](docs/sdk.md)). The Dashboard is in English and Japanese.

![Change Frequency from 1 to 3 Hz, apply it, see the Before and After spans on the chart, then undo it](docs/images/demo-en.gif)

*Recorded with the simulated device from `pnpm demo`: Frequency is changed from 1 to 3 Hz, the
chart marks the Before and After spans, and the change is undone.*

## Start with a USB cable

You need an ESP32 board and Chrome, Edge or Firefox (151 or later) on a computer. Without a board,
open the page and try the simulated device.

1. Install the Arduino library from [`packages/sdk-arduino`](packages/sdk-arduino).
2. Flash [`examples/Usb`](packages/sdk-arduino/examples/Usb/Usb.ino), or add Knobwire to your own
   sketch as below. If the board has native USB (ESP32-S3, C3 and others), set **USB CDC On Boot**
   to Enabled first.
3. Close the Serial Monitor, open [the page](https://ie3jp.github.io/knobwire/#/setup) and choose
   the board's port.

```cpp
#include <Knobwire.h>

float alpha = 0.2f;         // a param: you change it from the browser
knobwire::Metric* smoothed; // a metric: the device reports it
float filtered = 0;

void setup() {
  Serial.begin(115200);
  Knobwire.param("alpha", &alpha).name("Smoothing").range(0.01, 1);
  smoothed = &Knobwire.metric("smoothed").unit("V").rate(100);
  Knobwire.start(Serial);
}

void loop() {
  filtered += alpha * (analogReadMilliVolts(34) / 1000.0f - filtered);
  smoothed->push(filtered);
  Knobwire.update();         // sends the readings and applies changed values
  delay(10);
}
```

The page then shows a control for Smoothing and a live chart for `smoothed`. Your loop keeps using
`alpha` as an ordinary variable.

Records, change history and settings are saved in the browser. The charts' past readings are not,
and clearing the site's data in the browser deletes everything. To flash the board again,
disconnect it on the page first so that the port is free.

## USB or an installed Hub

The Hub is the part of Knobwire that talks to the device and keeps the records. In the USB version
it runs inside the page. For the following, install it on a computer instead:

| | Page + USB | Installed Hub |
|---|---|---|
| Install | nothing | Node.js and pnpm |
| Connection | USB cable, one device | Wi-Fi, several devices |
| Long-running logs | up to 64 MB, while the page is open | up to 5 GB, while the Hub is running |
| CLI and AI agents (MCP) | no | yes |

## Why

- Changing a constant in firmware usually means editing, rebuilding, reflashing and waiting
  before you can see the result.
- A serial plotter shows values from the device but can't send values to it.
- Hosted IoT dashboards are designed to manage many devices. Knobwire is for tuning one device
  on your desk.

## Features

- **Tune:** each param in the device's schema gets a control. You can edit several params and
  apply them together as one change.
- **Compare:** for each change you apply, Knobwire measures the metrics you chose before and after
  the change.
- **Several values side by side:** pick the metrics to show under View. Each one gets its own
  chart, all charts share one time axis, and every change is marked on every chart, so you can see
  how one change affects each value.
- **Undo:** every change is kept in a history, and you can return to any earlier set of values.
- **Record:** take short recordings or long-running logs and export them as CSV.
- **CLI and MCP (installed Hub):** scripts and AI agents (Claude Code, Codex) use the same Hub API. You can
  require a person to approve changes that an agent makes.
- **Schema-driven:** the Hub, Dashboard and MCP contain no device-specific code.

| Three values after one change (mode sine → square) | Device status: received and lost data, firmware |
|---|---|
| ![Tune screen with charts for ch.0, ch.1 and ch.2; each chart marks the change from sine to square with Before and After spans](docs/images/multi-en.png) | ![Device screen with counts of received and lost data, firmware, board and SDK](docs/images/device-en.png) |

## Install the Hub (try it with a simulated device)

Requires Node.js 22.12 or later (or 24+) and pnpm. Building the Hub's database driver may need a
C++ toolchain; see [CONTRIBUTING.md](CONTRIBUTING.md).

```sh
pnpm install
pnpm demo        # Hub + simulated device + Dashboard, all on 127.0.0.1 only
```

Open the link it prints and click once to make this browser the admin. The demo listens only on
127.0.0.1, so a real device on your network can't connect to it. To use a real device, follow the
steps below.

## Connect a device over Wi-Fi

1. Build the Dashboard and start the Hub:
   ```sh
   pnpm install
   pnpm build       # builds the Dashboard the Hub serves
   pnpm hub         # first run prints a one-time setup link
   ```
2. Open the setup link, then **Add Device**. The page shows the four lines to paste into your
   sketch, and a complete sample sketch, with this device's ID and secret and this Hub's device
   port filled in.
3. Install the Arduino library from [`packages/sdk-arduino`](packages/sdk-arduino) (arduino-esp32
   2.0.x) and flash either `examples/Basic` (no sensor needed) or the sample
   [`examples/SensorFilter`](packages/sdk-arduino/examples/SensorFilter/SensorFilter.ino), which
   smooths a sensor on GPIO 34 and switches an output with a threshold. The Dashboard also shows
   the sample under **Devices → Sample Code**.

Ports and addresses:

| Port | Listens on | Used by | Change with |
|---|---|---|---|
| 7300 (TCP, WebSocket) | all interfaces | devices on your LAN | `KNOBWIRE_DEVICE_PORT`, `KNOBWIRE_DEVICE_HOST` |
| 7301 (HTTP) | 127.0.0.1 | Dashboard, CLI, MCP on this computer | `KNOBWIRE_API_PORT`, `KNOBWIRE_API_HOST` |

Devices connect to this computer's LAN IP address, not 127.0.0.1. Allow incoming connections on
port 7300: on macOS, accept the prompt for Node (or add it under System Settings → Network →
Firewall); on Linux, open the port in your firewall, for example `sudo ufw allow 7300/tcp`.
Keep 7301 on 127.0.0.1 unless you put an authenticating proxy in front of it
([docs/security.md](docs/security.md)).

Started with `pnpm hub`, the Hub keeps its data in `packages/hub/knobwire.db` (set `KNOBWIRE_DB`
to an absolute path to move it). Other commands:
`pnpm hub login` (one-time link for another browser), `pnpm hub device add <id>`,
`pnpm hub token add <name> <scopes>`.

## Use it from an AI agent (MCP)

`pnpm hub token add` writes to the same database as `pnpm hub`. The demo keeps its own database:
there, create the token in the Dashboard under Settings → Access for Other Tools and Browsers.

```sh
pnpm hub token add mcp read,write,execute   # never give MCP the admin scope
claude mcp add knobwire -e KNOBWIRE_TOKEN=plt_... -- npx tsx /path/to/knobwire/packages/mcp/src/cli.ts
```

## Safety

The Hub and AI agents must never be the only safety layer. Limits, interlocks and safe
behavior on disconnect belong in the device firmware. See [docs/security.md](docs/security.md).

## License

- Everything except the Arduino SDK: [Apache License 2.0](LICENSE)
- `packages/sdk-arduino`: [MIT](packages/sdk-arduino/LICENSE), a permissive license, so the SDK can be built into closed-source firmware

Contributions are welcome under the [Developer Certificate of Origin](CONTRIBUTING.md).
