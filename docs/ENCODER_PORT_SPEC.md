# BDS Encoder Rust/WASM Port Specification

Status: source audit complete; Rust encoder implementation and validation are pending.
Reference: user-supplied `bds_audio_codec_v5_5_realtime.html`.

## 1. Scope and compatibility guardrails

- Port the existing JavaScript encoder behavior before changing its DSP.
- Keep the existing Rust decoder/player path untouched.
- Keep BDS1 v1 container compatibility for the first encoder port.
- Do not claim bit-exact parity until output payload and metadata have been compared against the JavaScript reference.
- BDS4 (OSR 32x) and BDS8 (OSR 64x) are planned configurations, not implemented in this audit commit.

## 2. Input contract observed in source

- RIFF/WAVE PCM integer only (format code 1).
- Stereo, 48,000 Hz.
- 16-bit or 24-bit little-endian PCM.
- Data chunk is located by walking RIFF chunks; do not assume a fixed 44-byte WAV input header.
- Normalize signed PCM by 32768 for 16-bit and 8388608 for 24-bit.
- Source peak and RMS are measured before encoding.

## 3. Encoder DSP observed in source

Constants:
- `RATE = 48000`
- `OSR = 32`
- `GAIN = 0.4`
- `L = 4` interpolation factor for the first FIR stage
- `SUB = OSR / L = 8` ternary samples per interpolated interval
- FIR prototype: `lowpass(193, 0.5 / 4)`, with Kaiser parameter 10
- FIR half-width: 24
- Encoding chunk size: 1024 source frames

Fifth-order noise-shaper coefficients:

```text
NTF_B = [
  1.0,
  -4.9925654166329805,
  9.977706911561794,
  -9.977706911561796,
  4.992565416632981,
  -1.0000000000000002
]

NTF_A = [
  1.0,
  -3.830489365403986,
  5.977092497700529,
  -4.732568156572918,
  1.8971008835659027,
  -0.307496126870186
]
```

The source computes `b[i] - a[i]` feedback coefficients for orders 1..5. It processes channels independently with separate ten-element state arrays. For each source frame and channel it linearly interpolates between adjacent FIR-upsampled values across eight substeps, adds the fifth-order feedback term, and quantizes to -1, 0, or +1 using thresholds +0.5 and -0.5. Quantization error is clamped to [-2, +2]. Preserve the operation order and Float64 state in the first parity port.

The FIR upsampler uses a centered 193-tap prototype at 4x. Its output is multiplied by 4 and by the fixed input gain 0.4. Out-of-range source samples contribute zero.

## 4. Symbol order and packing

- Symbol mapping: ternary digit 0 -> -1, 1 -> 0, 2 -> +1.
- Interleaving order: frame, channel, phase.
- Five ternary digits are packed per byte in big-endian radix-3 place values [81, 27, 9, 3, 1].
- Valid packed byte values are 0..242.
- Unused trailing digits are padded with the zero symbol (ternary digit 1).
- Payload size is ceil((frames * 2 * OSR) / 5).

## 5. BDS1 v1 container observed in source

44-byte fixed header, little-endian numeric fields:
- bytes 0..3: ASCII `BDS1`
- u16 at 4: container version 1
- u16 at 6: header size 44
- u32 at 8: sample rate 48000
- u8 at 12: source bit depth (16 or 24)
- u8 at 13: channels (2)
- u16 at 14: OSR (32)
- u32 at 16: reserved (0)
- u64 at 20: source frame count
- u64 at 28: payload byte count
- u32 at 36: CRC32 of payload
- u32 at 40: UTF-8 JSON metadata byte count
- metadata follows header, then payload

The source limits metadata to 1 MiB. Preserve existing field meanings for the initial port.

## 6. Metadata emitted by the source

The encoder writes:
- codec: `BDS`
- codec_version: `5.3-refinement`
- symbol_mapping, packing, symbol_order
- osr, modulator, oversampling
- input_gain, decoder_filter, padding_symbol
- encoder_diagnostics: source_peak, source_rms, quantizer_peak, feedback_peak, error_clamp_count, and counts of negative/zero/positive symbols

Important naming discrepancy: the HTML title/UI calls this v5.5, while the encoder metadata identifies the stream as `5.3-refinement`. Do not silently rewrite this identifier during a parity port.

## 7. Planned Rust/WASM implementation sequence

1. Implement a Rust encoder core that consumes normalized stereo PCM and returns packed payload plus diagnostics.
2. Preserve Float64 FIR/noise-shaper arithmetic and JavaScript loop/order semantics for the parity baseline.
3. Add a Rust BDS1 v1 header/metadata writer and CRC32 implementation.
4. Expose a narrow C ABI suitable for WebAssembly; keep large audio buffers in WASM memory and process in bounded chunks where practical.
5. Build on GitHub Actions and run Rust unit tests.
6. Compare the complete encoded payload against the JavaScript output from the supplied HTML using identical input WAV data. Check header, metadata, CRC, symbol packing, and payload bytes.
7. Only after parity, add selectable BDS4 and BDS8 configurations and extend decoder support for any new OSR/container combinations.

## 8. Future format requirements (not part of the parity port)

- BDS4: OSR 32x.
- BDS8: OSR 64x.
- Support source formats including WAV, FLAC, DSF, and ALAC through browser decoding/import paths.
- Support output/resampling up to 24-bit/192 kHz where technically valid. Upsampling must not be described as creating source detail.
- Add structured metadata and embedded artwork/lyrics in a versioned container extension, without breaking legacy BDS1 v1 readers.
- Keep source-rate/source-resolution preservation distinct from optional resampling.

## 9. Explicit non-claims

This document is an audit/specification only. It does not claim the Rust encoder exists, compiles, produces a WASM artifact, matches the JavaScript encoder, or has been playback-tested.
