#!/usr/bin/env bash
# Run every test suite: Rust (both feature sets), clippy, WebAssembly (Node),
# Python, and — if Playwright is installed — the browser end-to-end test.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== Rust"
cargo fmt --all --check
cargo clippy --all-targets -- -D warnings
cargo test --release
cargo test --release --no-default-features

echo "== WebAssembly"
./scripts/build-wasm.sh
tmp="$(mktemp -d)"
cargo run -q --release --example quickstart -- "$tmp/native.qdb" >/dev/null
QUANTA_NATIVE_FILE="$tmp/native.qdb" node --test crates/quanta-wasm/tests/wasm.test.mjs

echo "== Python"
if [ -z "${VIRTUAL_ENV:-}" ]; then
  python3 -m venv "$tmp/venv"
  # shellcheck disable=SC1091
  . "$tmp/venv/bin/activate"
fi
python -m pip install -q maturin numpy pytest
(cd crates/quanta-python && maturin develop --release -q && python -m pytest -q tests)
python scripts/scenarios.py "$tmp/scenarios"

echo "== Browser"
if node -e "require('playwright')" 2>/dev/null; then
  (cd web && python3 -m http.server 8765 >/dev/null 2>&1) &
  server=$!
  trap 'kill $server' EXIT
  sleep 1
  node scripts/e2e-web.mjs http://127.0.0.1:8765 "$tmp/screenshots" "$tmp/native.qdb"
else
  echo "Playwright not installed; skipping (npm install playwright && npx playwright install chromium)"
fi
echo "All test suites passed."
