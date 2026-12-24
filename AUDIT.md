# Audit notes — supplied BDS v5.5.1 compatibility source

## Observed source behavior

- The realtime Worker validates a 44-byte BDS1 header and JSON metadata before scheduling decode chunks.
- It validates each payload byte is in the radix-3 byte range 0..242, checks CRC32 over the payload, and checks the last-byte padding digit when present.
- The accepted metadata versions in the v5.5.1 realtime Worker are `5.2-prototype` and `5.3-refinement`.
- The realtime DSP path uses OSR 32, decodes five radix-3 symbols from each byte, and performs the two-stage Kaiser FIR reconstruction with `H1 = lowpass(225, 0.5 / 16)` and `H2 = lowpass(161, 0.25)`.
- The realtime Worker decodes each requested chunk with FIR context before and after the requested output interval. The intermediate first-stage result is stored in `Float32Array` before the second stage.
- The PCM is transferred to the AudioWorklet queue; when AudioWorklet module loading fails, the source falls back to ScriptProcessor.
- The current source creates the worklet module from a Blob URL. This can be fragile on opaque or `null` origins; the new prototype uses a normal `audio-worklet.js` URL and recommends localhost/HTTPS.

## Supplied sample file verification

The checked-in `.bds` file was read and structurally validated by `tools/verify_sample.mjs`:

- BDS1 v1, 44-byte fixed header.
- 48,000 Hz, stereo, 16-bit, OSR 32.
- 10,368,000 frames (216 seconds / 3:36).
- 132,710,400 payload bytes; 348 metadata bytes.
- Codec metadata version `5.2-prototype`, input gain `0.4`.
- Stored CRC32 `F53A86EE`; computed CRC32 `F53A86EE`.
- The paired WAV has matching sample rate, channels, bit depth, and exactly 10,368,000 data frames. Its `LIST` chunk means the PCM data does not begin at byte 44; the verification script walks RIFF chunks instead of assuming a fixed WAV header.

## Scope and limits

This audit confirms container correctness and ports the source's realtime chunk-decoder math. It does not claim that Rust has compiled, that a browser has played the new build, or that the Rust output has already passed the golden-fixture comparison. Those are explicit gates after a Rust toolchain is available.
