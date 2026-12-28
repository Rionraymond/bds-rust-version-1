# BDS Container Format v2 — Draft Engineering Specification

Status: architecture draft for the requested BDS4/BDS8 family. This is not yet a released or validated format.

## 1. Design goals
- Preserve BDS1 v1 and its decoder compatibility.
- Define a versioned BDS2 container.
- Provide BDS4 (OSR32) and BDS8 (OSR64) in one application.
- Separate native source properties from decoded PCM output properties.
- Support metadata, embedded artwork, plain lyrics, and timestamped lyrics.
- Prioritize fidelity and robust playback over aggressive compression.

## 2. Terminology
- source_sample_rate: PCM rate presented to the encoder after source decoding; this remains the stream's native nominal rate.
- source_bit_depth: source integer precision where known; record source encoding separately for float/DSD sources.
- osr: ternary symbol rate multiplier relative to source_sample_rate.
- output_sample_rate: requested PCM playback/export rate, independent of native source rate.
- output_bit_depth: requested PCM output precision; it cannot recover information absent from the source.
- If 48 kHz audio is rendered at 192 kHz, metadata and UI must still identify the native source as 48 kHz.

## 3. Profiles
| Profile | OSR | Intended use |
|---|---:|---|
| BDS4 | 32x | Standard/high-quality profile and legacy-compatible algorithm path |
| BDS8 | 64x | Higher oversampling profile requiring an OSR64-aware decoder |

Both profiles share the container, metadata model, channel order, and radix-3 convention. DSP filters and decimator settings are profile-specific and versioned in metadata. BDS8 is not BDS4 with only a changed header value. First prove OSR32 parity with the supplied JavaScript source; validate OSR64 independently.

## 4. BDS2 fixed header (64 bytes)
All integers are little-endian; offsets are zero-based.

| Offset | Size | Type | Meaning |
|---:|---:|---|---|
| 0 | 4 | bytes | ASCII magic BDS2 |
| 4 | 2 | u16 | Container version, exactly 2 |
| 6 | 2 | u16 | Header size, exactly 64 |
| 8 | 4 | u32 | Native/source sample rate in Hz |
| 12 | 1 | u8 | Source bit depth; 0 means unknown/not applicable |
| 13 | 1 | u8 | Channel count; initial encoder target is stereo (2) |
| 14 | 2 | u16 | OSR: 32 or 64 |
| 16 | 2 | u16 | Profile ID: 4 for BDS4, 8 for BDS8 |
| 18 | 2 | u16 | Header flags; zero in initial v2 |
| 20 | 8 | u64 | Source PCM frame count |
| 28 | 4 | u32 | Metadata section length in bytes |
| 32 | 8 | u64 | Packed radix-3 payload length in bytes |
| 40 | 4 | u32 | CRC32 of payload bytes |
| 44 | 4 | u32 | CRC32 of metadata section bytes |
| 48 | 16 | bytes | Reserved; all zero in v2 |

File layout: 64-byte header, metadata section, packed payload. Readers reject non-zero reserved bytes and unsupported profile/OSR combinations. Length arithmetic must be checked before allocation/slicing. Metadata limit: 16 MiB.

## 5. Payload packing
- Symbol alphabet: -1, 0, +1.
- Radix-3 digit mapping: 0 -> -1, 1 -> 0, 2 -> +1.
- Five digits per byte, big-endian place weights [81, 27, 9, 3, 1].
- Valid byte values: 0 through 242.
- Interleave order: source frame, channel, OSR phase.
- Payload length: ceil(frame_count * channel_count * OSR / 5).
- Unused trailing digits are padded with zero symbol (digit 1).
- Payload CRC32 includes the final padded byte.

BDS1 v1 mapping/packing remains unchanged. BDS2 metadata identifies encoder algorithm and parameters; readers must not assume every BDS2 stream uses the v5.3 noise shaper.

## 6. Metadata section: TLV records
Metadata is a sequence of records. Each record has an 8-byte header followed by its payload:

| Record offset | Size | Type | Meaning |
|---:|---:|---|---|
| 0 | 2 | u16 | Record type |
| 2 | 2 | u16 | Record flags; zero initially |
| 4 | 4 | u32 | Payload length |
| 8 | length | bytes | Payload |

Records are bounds-checked. Unknown optional records may be skipped; unknown required records cause a clear unsupported-feature error. Duplicate singleton records are invalid.

| Type | Name | Payload |
|---:|---|---|
| 1 | CORE_JSON | UTF-8 JSON for profile, codec, source, algorithm, and common tags |
| 2 | COVER_ART | Raw image bytes; MIME type and dimensions in CORE_JSON |
| 3 | LYRICS_TEXT | UTF-8 plain lyrics |
| 4 | LYRICS_SYNCED | UTF-8 timestamped LRC text |
| 5 | TAGS_JSON | UTF-8 JSON for extensible tags |
| 6 | SOURCE_INFO | UTF-8 JSON for original container and decoder provenance |

Required CORE_JSON fields: codec=BDS; container_version=2; profile=BDS4 or BDS8; osr=32 or 64; encoder_name, encoder_version, encoder_algorithm; source_sample_rate, source_bit_depth, source_channels, source_format; symbol_mapping, packing, symbol_order; input_gain; filter_profile and filter_coefficients_id; decoder_compatibility; native_resolution_preserved (boolean). output_sample_rate_default is optional and is only a preferred output setting.

Recommended tags: title, artist, album, album_artist, genre, year/date, track_number, track_total, disc_number, composer, comment, and ISRC where available. Artwork stays as raw bytes, not Base64 in JSON. Plain and synchronized lyrics use separate records; lyrics are inert metadata, never executable markup.

## 7. Input source formats
The application uses input adapters to convert supported lossless sources to normalized PCM before modulation:
- WAV: integer PCM and IEEE float with validated RIFF chunk parsing.
- FLAC.
- ALAC, commonly in MP4/M4A.
- DSF/DSD, using a validated DSD-to-PCM stage before BDS modulation.

Record original format, source precision/DSD mode, sample rate, channels, and any conversion/resampling in SOURCE_INFO. Do not silently downmix, resample, reorder channels, or use a lossy fallback. Browser/runtime support must be tested per adapter; an extension alone does not prove a decoder is available.

## 8. PCM output and playback
Decoder target: floating-point internal PCM plus explicit PCM export paths. Target formats are 16-bit integer, 24-bit integer, and optionally 32-bit float. Target output rates extend up to 192 kHz, including 44.1, 48, 88.2, 96, 176.4, and 192 kHz where the selected output path supports them.

Sample-rate conversion uses documented high-quality filters and reports the selected rate. Native decoded rate remains the default. Never claim that 24-bit/192 kHz output increases source fidelity when the original source was lower resolution.

## 9. Backward compatibility
- Existing BDS1 v1 files remain valid and are not rewritten.
- Keep the existing tested BDS1 OSR32 decoder as an independent legacy path.
- BDS2 has magic BDS2 and container version 2; it is never guessed from metadata or parsed as BDS1.
- BDS1 readers reject BDS2 cleanly.
- Browser player routes by magic/version to the appropriate parser and decoder.
- Optional BDS1 export from BDS4 is allowed only when legacy rate/channel/bit-depth restrictions are met and the user explicitly selects it.

## 10. Release validation
1. Rust tests for header, TLV bounds, metadata/payload CRC, malformed/truncated input.
2. Golden BDS4 fixtures from the supplied JavaScript reference.
3. Full payload byte-for-byte comparison, not only sampled chunks.
4. Independent BDS8 fixtures and full payload comparison.
5. Decoder tests: impulse, silence, low-level tone, multitone, sweep, stereo separation, near-full-scale.
6. Measure response, passband ripple, noise floor, alias rejection, clipping, and error-clamp diagnostics.
7. Long-file browser tests for memory, underruns, seeking, pause/resume, and EOF.
8. Corrupt-file tests for header, TLV, CRC, digit range, and padding.
9. Confirm unchanged BDS1 files still play.

Do not label the codec lossless or bit-perfect merely because the source is lossless. BDS is a modulated representation; decoded output must be measured against the source.

## 11. Implementation status
- BDS1 v1 decoder/player: existing separate baseline; preserve it.
- BDS4 encoder: initial Rust algorithm port exists in the feature branch; parity not established.
- BDS8 encoder: dedicated algorithm validation/reference fixtures outstanding.
- BDS2 header/TLV reader-writer: not implemented.
- FLAC/ALAC/DSF import adapters: not implemented.
- 24-bit/192 kHz output path: not implemented.
- Artwork and lyrics embedding: specified, not implemented.

This document is an engineering specification, not a claim that the complete format or player is released.