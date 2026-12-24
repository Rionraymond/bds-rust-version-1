# GitHub Actions build setup

This package adds `.github/workflows/build-wasm.yml`.

## What it does

- Runs native Rust unit tests on an Ubuntu GitHub-hosted runner.
- Checks JavaScript syntax with Node.js.
- Compiles `rust/` for `wasm32-unknown-unknown` directly with Cargo.
- Uploads `web/bds_decoder.wasm` as an Actions artifact named `bds-decoder-wasm`.

## Why no wasm-pack is required

The Rust crate uses a plain C ABI (`#[no_mangle]` exports) and the browser code loads the module with `WebAssembly.instantiate`. It does not use `wasm-bindgen` or `wasm-pack` bindings, so Cargo can produce the `.wasm` module directly.

## How to use

1. Extract this ZIP.
2. Create a new GitHub repository (or use a private repository).
3. Upload/push the contents of the extracted project to the repository root.
4. Open the repository's **Actions** tab.
5. Select **BDS Rust-WASM build** and run it with **Run workflow**, or push a commit.
6. When the workflow succeeds, open its run and download the `bds-decoder-wasm` artifact.

## Important validation limitation

The uploaded source archive does not contain the original `.bds` sample file. Therefore this workflow does **not** run `tools/compare_wasm_fixtures.mjs`, which requires both the built WASM file and the matching original BDS sample. The checked-in golden Float32 fixtures are present, but they cannot be exercised by that script without the corresponding sample file.

A successful workflow will establish that Rust tests pass, JS files parse, and a WASM binary is produced. It will **not** establish bit-exact Rust-vs-JavaScript parity or successful browser playback. Those remain separate validation gates.
