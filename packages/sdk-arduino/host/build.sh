#!/bin/sh
# Builds the host device used by tests: host/build.sh <output>
set -e
cd "$(dirname "$0")/.."
OUT=${1:-build/host_device}
mkdir -p "$(dirname "$OUT")"
${CXX:-g++} -std=c++17 -O2 -Wall -Wextra -Werror -pthread -o "$OUT" \
  host/host_device.cpp host/ws_client.cpp src/knobwire/core.cpp src/knobwire/json.cpp src/knobwire/sha256.cpp src/knobwire/serial_link.cpp
