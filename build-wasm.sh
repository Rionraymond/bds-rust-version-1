#!/usr/bin/env sh
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
cd "$ROOT/rust"
if ! command -v cargo >/dev/null 2>&1; then
  echo "Error: Rust/Cargo belum terpasang. Pasang toolchain Rust stable terlebih dahulu." >&2
  exit 1
fi
rustup target add wasm32-unknown-unknown
RUSTFLAGS="${RUSTFLAGS:-} -C link-arg=--export-memory" cargo build --release --target wasm32-unknown-unknown
mkdir -p "$ROOT/web"
cp "$ROOT/rust/target/wasm32-unknown-unknown/release/bds_decoder.wasm" "$ROOT/web/bds_decoder.wasm"
echo "WASM dibuat: $ROOT/web/bds_decoder.wasm"
