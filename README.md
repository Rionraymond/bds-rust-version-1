# BDS Rust/WASM Decoder — Prototype 0.1

This is the first implementation slice of the migration plan. It is a **decoder/playback prototype**, not a replacement for the existing BDS encoder and not yet a release build.

## What is implemented

- Rust decoder core for the BDS v5.5.1 realtime decode path.
- C ABI for WASM memory allocation, incremental CRC32, and chunk decoding.
- JavaScript Worker for BDS1 v1 header/metadata validation, payload CRC32, chunk scheduling, and the WASM bridge.
- AudioWorklet PCM queue with transferable-ArrayBuffer messaging.
- ScriptProcessor fallback when AudioWorklet cannot be loaded.
- Seek by decoding the requested frame range with the FIR context required around that chunk.
- Native Rust unit tests for CRC32, radix-3 mapping, FIR symmetry/normalization, and invalid chunk ranges.

## Compatibility scope

The initial compatibility target is the decoder in `bds_audio_codec_v5_5_1_compat.html`:

- BDS1 container version 1; 44-byte fixed header.
- 48 kHz, stereo, 16-bit or 24-bit PCM source metadata.
- OSR 32 and five big-endian radix-3 symbols per byte.
- Symbol map: ternary digit 0 -> -1, 1 -> 0, 2 -> +1.
- Input gain from JSON metadata.
- Two-stage Kaiser FIR reconstruction, using the same filter parameters and Float32 intermediate rounding point as the v5.5.1 realtime Worker.

The checked-in example file is `5.2-prototype`, which is explicitly accepted by the v5.5.1 Worker. Other BDS codec versions are intentionally rejected until their DSP differences are inspected.

## Build the WebAssembly module

Install Rust stable and the WASM target, then run:

```sh
./build-wasm.sh
```

The script creates `web/bds_decoder.wasm`. The binary is not included in this source package because the current authoring environment did not have `rustc` or `cargo`; do not treat this source as compiled or runtime-verified until you build it.

## Run the web prototype

From the project directory:

```sh
./serve.sh
```

Then open `http://localhost:8000` in a browser. On Windows, run `serve.bat` if Python is installed, then open the same URL. On Windows, build the module with `build-wasm.bat`; on macOS/Linux use `./build-wasm.sh`.

Do not open `web/index.html` directly through `file://`. Browsers restrict file-origin Worker/WASM loading. The ScriptProcessor fallback only covers AudioWorklet failure; it does not remove the Worker/WASM origin requirements.

## Run native Rust unit tests

```sh
cargo test --manifest-path rust/Cargo.toml
```

## Run the sample-file structural check

```sh
node tools/verify_sample.mjs \
  "/path/to/sample.bds" \
  "/path/to/reference.wav"
```

The check validates the actual BDS header, JSON metadata, payload length, radix-3 byte range, payload CRC32, padding symbols, and WAV data-frame count. It does not substitute for the Rust-vs-JavaScript PCM bit-exact comparison.

## Important engineering constraints

1. The first pass deliberately does not enable WASM threads, SharedArrayBuffer, SIMD, or a worker pool. The single-worker + transferable-buffer path works without cross-origin isolation and is easier to validate.
2. PCM is copied from WASM memory into a transferable `Float32Array` for the audio queue. This is not claimed to be zero-copy.
3. The Rust decoder uses f64 accumulators and stores the first FIR stage into f32 exactly where the existing JS code uses `Float32Array`.
4. The FIR is computed with left/right overlap for each chunk. Seeking does not reuse the previous chunk's filter state; each chunk includes the context it needs.
5. Bit-exact acceptance is still pending. It requires compiling Rust, running `cargo test`, decoding the same sample through both engines, and comparing every output float/sample. No Rust/WASM build or browser playback test has been completed in this environment.

## Next implementation gates

- Gate A: compile and pass Rust unit tests.
- Gate B: compare Rust chunk output against the v5.5.1 JavaScript reference for beginning, middle, end, and boundary-crossing chunks.
- Gate C: full-file decode comparison and playback underrun test.
- Gate D: only after the above, consider SIMD and optional SharedArrayBuffer/Atomics.

## JavaScript reference fixtures and bit-exact gate

The `tests/reference_chunks/` files are golden little-endian Float32 PCM chunks generated from the v5.5.1 realtime JavaScript algorithm. They cover the start, a chunk boundary, the middle, and the end of the supplied 3:36 sample. Their manifest is `tests/reference_chunks.json`.

To regenerate them from the original BDS file:

```sh
node tools/generate_reference_chunks.mjs sample.bds
```

After building `web/bds_decoder.wasm`, compare the Rust/WASM output byte-for-byte:

```sh
node tools/compare_wasm_fixtures.mjs web/bds_decoder.wasm sample.bds
```

The comparison is exact at the Float32 output buffer level. The JavaScript bridge generates the FIR coefficients with the same `Math.sin`/Bessel routine as v5.5.1, stores them in WASM linear memory, and passes those fixed arrays into every Rust chunk call. This avoids cross-runtime coefficient drift. The Rust core preserves the f64 accumulation and f32 intermediate storage points from the reference path.
