#pragma once
#define WIFI_SSID "your-ssid"
#define WIFI_PASS "your-password"
// The Hub's device endpoint. mDNS discovery is not implemented in the SDK yet: use the IP.
#define HUB_URL "ws://192.168.1.10:7300/device/v1"
// Printed once by `knobwire-hub device add esp32-demo`.
#define DEVICE_SECRET "paste-the-64-hex-secret-here"
