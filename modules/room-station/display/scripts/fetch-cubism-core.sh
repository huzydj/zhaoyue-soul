#!/usr/bin/env bash
set -euo pipefail

# Kept for existing installations. Checks local files without downloading anything.
DIR="$(cd "$(dirname "$0")/.." && pwd)"
core="${1:-$DIR/vendor/core.js}"
adapter="${2:-$DIR/vendor/cubism.js}"
missing=0

if [[ ! -f "$core" || ! -s "$core" ]]; then
  echo "Missing room.display.cubismCore ($core)"
  echo "Obtain Core/live2dcubismcore.min.js from https://www.live2d.com/en/sdk/download/web/"
  missing=1
fi
if [[ ! -f "$adapter" || ! -s "$adapter" ]]; then
  echo "Missing room.display.cubismAdapter ($adapter)"
  echo "Use dist/cubism4.min.js from pixi-live2d-display@0.4.0."
  missing=1
fi
if (( missing )); then
  echo "See $DIR/model/README.md for licenses and installation."
  exit 1
fi
echo "[room-station] Both Cubism scripts are present."
