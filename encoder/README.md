# BDS Rust/WASM Encoder — Prototype 0.1

This crate ports the encoder path from the supplied BDS v5.5 realtime HTML into Rust and exposes a small C ABI for WebAssembly.

## Current scope

- Interleaved stereo `f32` input normalized to roughly `[-1.0, 1.0]`.
- 48 kHz source rate.
- 16-bit or 24-bit source depth recorded in the BDS1 v1 header.
- BDS4 at OSR 32, using the v5.5 realtime encoder metadata version `5.3-refinement`.
- Experimental BDS8 at OSR 64, marked `0.1-bds8-osr64-prototype` in metadata.
- 4x Kaiser FIR interpolation, linear interpolation to the selected OSR, fifth-order noise shaping, ternary quantization, radix-3 packing, and payload CRC32.

This first slice does not decode or play BDS8. The existing decoder in this repository supports OSR 32 only. Input file parsing (WAV, FLAC, DSF, ALAC), other sample rates, metadata artwork/lyrics, and browser UI integration are not included.

## Native build and tests

```sh
cargo test --manifest-path encoder/Cargo.toml
```

## Build WebAssembly

```sh
rustup target add wasm32-unknown-unknown
cargo build --release --target wasm32-unknown-unknown --manifest-path encoder/Cargo.toml
```

GitHub Actions runs those tests and compiles `encoder/` to a WASM artifact named `bds-encoder-wasm`.

## C ABI

- `bds_encoder_alloc_f32(len)` allocates interleaved input sample storage.
- `bds_encoder_encode(input_ptr, frames, bits, osr, &out_ptr, &out_len)` creates a full BDS1 file.
- `bds_encoder_free_bytes(out_ptr, out_len)` releases encoded bytes.
- `bds_encoder_free_f32(input_ptr, len)` releases input storage.

The port has not yet passed a Rust-versus-JavaScript bit-exact comparison or browser playback validation. A successful Actions run confirms compilation and the included structural/unit checks only.

