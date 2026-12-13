#!/usr/bin/env bash
# fetch-s3-firmware.sh — download the Arduino UNO R4 WiFi ESP32-S3
# coprocessor firmware (release 0.6.1) and unpack its build artifacts
# (app ELF + bootloader/partitions/app bins + full-flash image).
#
# Destination defaults to /tmp/opencode/ble-fw-artifacts (never the
# repo: binaries are >1MB and not committed; see BLE-ARTIFACT.md §5).
# Override with OUT_DIR / BLE_FW_ZIP_URL. Idempotent.
set -euo pipefail

VERSION="${BLE_FW_VERSION:-0.6.1}"
OUT_DIR="${OUT_DIR:-/tmp/opencode/ble-fw-artifacts}"
ZIP="$OUT_DIR/unor4wifi-$VERSION-release.zip"
URL="${BLE_FW_ZIP_URL:-https://github.com/arduino/uno-r4-wifi-usb-bridge/releases/download/$VERSION/unor4wifi-$VERSION-release.zip}"
# sha256 of the 0.6.1 release zip (BLE-ARTIFACT.md §5.2)
ZIP_SHA256="874b10713b53657e52db0e4a7d4597f63f86476cbb34ca15ba4a7f6a580bc7c2"

mkdir -p "$OUT_DIR"
if [ ! -f "$ZIP" ]; then
  echo "downloading $URL -> $ZIP"
  curl -sL -o "$ZIP.tmp" "$URL"
  mv "$ZIP.tmp" "$ZIP"
fi
echo "$ZIP_SHA256  $ZIP" | sha256sum -c -
python3 - "$ZIP" "$OUT_DIR" <<'PY'
import sys, zipfile
zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])
PY
BUILD="$OUT_DIR/UNOR4USBBridge/build/esp32-patched.esp32.arduino_unor4wifi_usb_bridge"
ls -la "$BUILD"
echo "ELF: $BUILD/UNOR4USBBridge.ino.elf"
echo "Use as: BLE_FW_ELF=$BUILD/UNOR4USBBridge.ino.elf (see npm/test/ble.test.mjs)"
