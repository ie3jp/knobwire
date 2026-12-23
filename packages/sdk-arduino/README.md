# Knobwire Arduino library

Connects an ESP32 to Knobwire, by USB or over Wi-Fi. See [docs/sdk.md](../../docs/sdk.md) for the API,
threading model and what has been verified. Examples: `examples/Usb` (USB cable, no
sensor or Wi-Fi needed), `examples/Basic` (no sensor needed) and
`examples/SensorFilter` (smooths a sensor and switches an output with a threshold).

Install for Arduino IDE: copy or symlink this folder into your Arduino `libraries` folder as
`Knobwire`, then open File → Examples → Knobwire → Basic. Copy `secrets.example.h` to `secrets.h`.

Host build (PC, for tests): `host/build.sh build/host_device`.
