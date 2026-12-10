#!/usr/bin/env bash
# Serve the browser demo at http://localhost:8765 (browsers refuse to load
# WebAssembly from file:// URLs, so a local web server is required).
set -euo pipefail
cd "$(dirname "$0")/../web"
if [ ! -f pkg/quanta_wasm_bg.wasm ]; then
  echo "web/pkg is missing: run ./scripts/build-wasm.sh first" >&2
  exit 1
fi
PORT="${1:-8765}"
echo "Quanta demo: http://localhost:$PORT"
exec python3 -m http.server "$PORT"
