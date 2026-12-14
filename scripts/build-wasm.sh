#!/usr/bin/env bash
# Build the WebAssembly package into web/pkg (browser) and pkg-node (Node.js).
#
# Requirements:
#   rustup target add wasm32-unknown-unknown
#   cargo install wasm-bindgen-cli --version 0.2.130   # must match Cargo.toml
set -euo pipefail
cd "$(dirname "$0")/.."

# SIMD128 is supported by every current browser (Chrome 91+, Firefox 89+, Safari 16.4+) and Node 16+.
export RUSTFLAGS="${RUSTFLAGS:-} -C target-feature=+simd128"
cargo build -p quanta-wasm --release --target wasm32-unknown-unknown

WASM=target/wasm32-unknown-unknown/release/quanta_wasm.wasm
wasm-bindgen "$WASM" --target web --out-dir web/pkg
wasm-bindgen "$WASM" --target nodejs --out-dir target/pkg-node
# The JavaScript SDK ships the same module (web target loads in browsers, Node and bundlers).
wasm-bindgen "$WASM" --target web --out-dir packages/sdk-js/wasm

# Optional size optimisation when binaryen's wasm-opt is installed.
if command -v wasm-opt >/dev/null 2>&1; then
  wasm-opt -O3 --enable-simd --enable-bulk-memory --enable-nontrapping-float-to-int \
    web/pkg/quanta_wasm_bg.wasm -o web/pkg/quanta_wasm_bg.wasm
  cp web/pkg/quanta_wasm_bg.wasm packages/sdk-js/wasm/quanta_wasm_bg.wasm
fi

ls -lh web/pkg/quanta_wasm_bg.wasm
