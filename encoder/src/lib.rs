//! Experimental port of the BDS v5.5 realtime encoder path.
//!
//! Input samples are interleaved stereo `f32` values normalized to roughly
//! `[-1.0, 1.0]`. The first port keeps the source's 48 kHz, 4x Kaiser FIR,
//! linear interpolation, fifth-order noise shaper, ternary quantizer, and
//! radix-3 packing order. OSR 64 is exposed as the BDS8 experiment; the
//! existing decoder only supports OSR 32.

use core::slice;

const RATE: u32 = 48_000;
const HEADER_SIZE: usize = 44;
const GAIN: f64 = 0.4;
const L: usize = 4;
const HALF: isize = 24;
const NTF_B: [f64; 6] = [
    1.0,
    -4.9925654166329805,
    9.977706911561794,
    -9.977706911561796,
    4.992565416632981,
    -1.0000000000000002,
];
const NTF_A: [f64; 6] = [
    1.0,
    -3.830489365403986,
    5.977092497700529,
    -4.732568156572918,
    1.8971008835659027,
    -0.307496126870186,
];
const RADIX_WEIGHTS: [u8; 5] = [81, 27, 9, 3, 1];

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Diagnostics {
    pub source_peak: f64,
    pub source_rms: f64,
    pub quantizer_peak: f64,
    pub feedback_peak: f64,
    pub error_clamp_count: u64,
    pub symbol_counts: [u64; 3],
}

#[derive(Clone, Debug, PartialEq)]
pub struct EncodedBds {
    pub bytes: Vec<u8>,
    pub diagnostics: Diagnostics,
}

/// Encode interleaved stereo `f32` samples into a complete BDS1 v1 file.
///
/// `bits` is the source bit depth recorded in the container (16 or 24).
/// `osr` must be 32 (BDS4) or 64 (experimental BDS8).
pub fn encode_interleaved(input: &[f32], bits: u8, osr: u16) -> Result<EncodedBds, &'static str> {
    if input.len() % 2 != 0 {
        return Err("stereo input must contain an even number of samples");
    }
    if !matches!(bits, 16 | 24) {
        return Err("bit depth must be 16 or 24");
    }
    if !matches!(osr, 32 | 64) {
        return Err("OSR must be 32 or 64");
    }
    if input.iter().any(|sample| !sample.is_finite()) {
        return Err("input contains a non-finite sample");
    }

    let frames = input.len() / 2;
    let mut left = Vec::with_capacity(frames);
    let mut right = Vec::with_capacity(frames);
    let mut source_peak = 0.0_f64;
    let mut source_sum_sq = 0.0_f64;
    for frame in input.chunks_exact(2) {
        let l = frame[0] as f64;
        let r = frame[1] as f64;
        source_peak = source_peak.max(l.abs()).max(r.abs());
        source_sum_sq += l * l + r * r;
        left.push(l);
        right.push(r);
    }

    let total_symbols = frames
        .checked_mul(2)
        .and_then(|n| n.checked_mul(osr as usize))
        .ok_or("symbol count overflow")?;
    let payload_len = total_symbols
        .checked_add(4)
        .ok_or("payload size overflow")?
        / 5;
    let mut payload = vec![0_u8; payload_len];
    let proto = lowpass(2 * HALF as usize * L + 1, 0.5 / L as f64);
    let sub = osr as usize / L;
    let mut states = [[0.0_f64; 10]; 2];
    let mut next = [up(&left, 0, &proto), up(&right, 0, &proto)];
    let b = [
        0.0,
        NTF_B[1] - NTF_A[1],
        NTF_B[2] - NTF_A[2],
        NTF_B[3] - NTF_A[3],
        NTF_B[4] - NTF_A[4],
        NTF_B[5] - NTF_A[5],
    ];
    let a = NTF_A;
    let mut diagnostics = Diagnostics {
        source_peak,
        source_rms: if frames == 0 {
            0.0
        } else {
            (source_sum_sq / (frames * 2) as f64).sqrt()
        },
        ..Diagnostics::default()
    };

    for i in 0..frames {
        for q in 0..L {
            for ch in 0..2 {
                let samples = if ch == 0 { &left } else { &right };
                let x0 = next[ch];
                let x1 = up(samples, i * L + q + 1, &proto);
                next[ch] = x1;

                for p in 0..sub {
                    let s = &mut states[ch];
                    let h = b[1] * s[0]
                        + b[2] * s[1]
                        + b[3] * s[2]
                        + b[4] * s[3]
                        + b[5] * s[4]
                        - a[1] * s[5]
                        - a[2] * s[6]
                        - a[3] * s[7]
                        - a[4] * s[8]
                        - a[5] * s[9];
                    let v = x0 + (x1 - x0) * (p as f64 / sub as f64) + h;
                    let symbol: i8 = if v > 0.5 { 1 } else if v < -0.5 { -1 } else { 0 };
                    diagnostics.quantizer_peak = diagnostics.quantizer_peak.max(v.abs());
                    diagnostics.feedback_peak = diagnostics.feedback_peak.max(h.abs());

                    let mut error = symbol as f64 - v;
                    if error > 2.0 {
                        error = 2.0;
                        diagnostics.error_clamp_count += 1;
                    } else if error < -2.0 {
                        error = -2.0;
                        diagnostics.error_clamp_count += 1;
                    }
                    diagnostics.symbol_counts[(symbol + 1) as usize] += 1;

                    s[4] = s[3];
                    s[3] = s[2];
                    s[2] = s[1];
                    s[1] = s[0];
                    s[0] = error;
                    s[9] = s[8];
                    s[8] = s[7];
                    s[7] = s[6];
                    s[6] = s[5];
                    s[5] = h;

                    let index = (i * 2 + ch) * osr as usize + q * sub + p;
                    payload[index / 5] += (symbol + 1) as u8 * RADIX_WEIGHTS[index % 5];
                }
            }
        }
    }

    // Unused base-3 digits in the last byte represent the zero symbol.
    for index in total_symbols..payload.len() * 5 {
        payload[index / 5] += RADIX_WEIGHTS[index % 5];
    }

    let metadata = make_metadata(osr, &diagnostics);
    let metadata_bytes = metadata.as_bytes();
    if metadata_bytes.len() > 1_048_576 {
        return Err("metadata exceeds the BDS1 v1 limit");
    }
    let full_len = HEADER_SIZE
        .checked_add(metadata_bytes.len())
        .and_then(|n| n.checked_add(payload.len()))
        .ok_or("file size overflow")?;
    let mut bytes = Vec::with_capacity(full_len);
    bytes.extend_from_slice(b"BDS1");
    push_u16(&mut bytes, 1);
    push_u16(&mut bytes, HEADER_SIZE as u16);
    push_u32(&mut bytes, RATE);
    bytes.push(bits);
    bytes.push(2);
    push_u16(&mut bytes, osr);
    push_u32(&mut bytes, 0);
    push_u64(&mut bytes, frames as u64);
    push_u64(&mut bytes, payload.len() as u64);
    push_u32(&mut bytes, crc32(&payload));
    push_u32(&mut bytes, metadata_bytes.len() as u32);
    debug_assert_eq!(bytes.len(), HEADER_SIZE);
    bytes.extend_from_slice(metadata_bytes);
    bytes.extend_from_slice(&payload);

    Ok(EncodedBds { bytes, diagnostics })
}

fn up(samples: &[f64], n: usize, proto: &[f64]) -> f64 {
    let c = n % L;
    let i = (n - c) / L;
    let mut sum = 0.0;
    for k in -HALF..=HALF {
        let j = i as isize + k;
        let t = c as isize - k * L as isize + HALF * L as isize;
        if j >= 0 && j < samples.len() as isize && t >= 0 && (t as usize) < proto.len() {
            sum += samples[j as usize] * proto[t as usize];
        }
    }
    sum * L as f64 * GAIN
}

fn bessel(x: f64) -> f64 {
    let mut sum = 1.0;
    let mut term = 1.0;
    for k in 1..50 {
        let divisor = (2 * k) as f64;
        term *= (x / divisor) * (x / divisor);
        sum += term;
    }
    sum
}

fn lowpass(n: usize, cutoff: f64) -> Vec<f64> {
    let mut h = vec![0.0; n];
    let m = (n - 1) as f64 / 2.0;
    let mut sum = 0.0;
    let i0 = bessel(10.0);
    for (i, value) in h.iter_mut().enumerate() {
        let x = i as f64 - m;
        let r = x / m;
        let sinc = if x == 0.0 {
            2.0 * cutoff
        } else {
            (2.0 * core::f64::consts::PI * cutoff * x).sin() / (core::f64::consts::PI * x)
        };
        *value = sinc * bessel(10.0 * (1.0 - r * r).max(0.0).sqrt()) / i0;
        sum += *value;
    }
    for value in &mut h {
        *value /= sum;
    }
    h
}

fn make_metadata(osr: u16, d: &Diagnostics) -> String {
    let version = if osr == 32 {
        "5.3-refinement"
    } else {
        "0.1-bds8-osr64-prototype"
    };
    format!(
        concat!(
            "{{\"codec\":\"BDS\",\"codec_version\":\"{}\",",
            "\"symbol_mapping\":{{\"0\":-1,\"1\":0,\"2\":1}},",
            "\"packing\":\"5 ternary symbols per byte, big-endian radix-3 digits\",",
            "\"symbol_order\":\"frame-channel-phase\",\"osr\":{},",
            "\"modulator\":\"fifth-order noise shaper\",",
            "\"oversampling\":\"4x FIR + linear interpolation\",",
            "\"input_gain\":0.4,\"decoder_filter\":\"two-stage Kaiser FIR\",",
            "\"padding_symbol\":0,\"encoder_diagnostics\":{{",
            "\"source_peak\":{},\"source_rms\":{},",
            "\"quantizer_peak\":{},\"feedback_peak\":{},",
            "\"error_clamp_count\":{},\"symbol_counts\":{{",
            "\"negative\":{},\"zero\":{},\"positive\":{}}}}}}}"
        ),
        version,
        osr,
        json_number(d.source_peak),
        json_number(d.source_rms),
        json_number(d.quantizer_peak),
        json_number(d.feedback_peak),
        d.error_clamp_count,
        d.symbol_counts[0],
        d.symbol_counts[1],
        d.symbol_counts[2]
    )
}

fn json_number(value: f64) -> String {
    if value.is_finite() {
        format!("{value:.12}")
    } else {
        "null".to_owned()
    }
}

fn push_u16(out: &mut Vec<u8>, value: u16) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn push_u32(out: &mut Vec<u8>, value: u32) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn push_u64(out: &mut Vec<u8>, value: u64) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = 0xffff_ffff_u32;
    for byte in bytes {
        crc ^= *byte as u32;
        for _ in 0..8 {
            crc = if crc & 1 == 1 {
                (crc >> 1) ^ 0xedb8_8320
            } else {
                crc >> 1
            };
        }
    }
    crc ^ 0xffff_ffff
}

/// Allocate space for `len` interleaved input samples in WASM memory.
#[no_mangle]
pub extern "C" fn bds_encoder_alloc_f32(len: usize) -> *mut f32 {
    if len == 0 {
        return core::ptr::null_mut();
    }
    let values = vec![0.0_f32; len].into_boxed_slice();
    Box::into_raw(values) as *mut f32
}

/// Release a buffer previously returned by `bds_encoder_alloc_f32`.
#[no_mangle]
pub unsafe extern "C" fn bds_encoder_free_f32(ptr: *mut f32, len: usize) {
    if !ptr.is_null() && len > 0 {
        drop(Box::from_raw(core::ptr::slice_from_raw_parts_mut(ptr, len)));
    }
}

/// Encode interleaved stereo samples and return an owned BDS byte buffer.
///
/// Return codes: 0 success, -1 invalid output pointers, -2 invalid input
/// pointer/length, and -3 unsupported encoder parameters or samples.
#[no_mangle]
pub unsafe extern "C" fn bds_encoder_encode(
    input_ptr: *const f32,
    frames: usize,
    bits: u8,
    osr: u16,
    out_ptr: *mut *mut u8,
    out_len: *mut usize,
) -> i32 {
    if out_ptr.is_null() || out_len.is_null() {
        return -1;
    }
    *out_ptr = core::ptr::null_mut();
    *out_len = 0;
    let Some(sample_len) = frames.checked_mul(2) else {
        return -2;
    };
    if sample_len > 0 && input_ptr.is_null() {
        return -2;
    }
    let input = if sample_len == 0 {
        &[]
    } else {
        slice::from_raw_parts(input_ptr, sample_len)
    };
    let Ok(encoded) = encode_interleaved(input, bits, osr) else {
        return -3;
    };
    let boxed = encoded.bytes.into_boxed_slice();
    let len = boxed.len();
    *out_ptr = Box::into_raw(boxed) as *mut u8;
    *out_len = len;
    0
}

/// Release a BDS byte buffer returned by `bds_encoder_encode`.
#[no_mangle]
pub unsafe extern "C" fn bds_encoder_free_bytes(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        drop(Box::from_raw(core::ptr::slice_from_raw_parts_mut(ptr, len)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_u16(bytes: &[u8], offset: usize) -> u16 {
        u16::from_le_bytes([bytes[offset], bytes[offset + 1]])
    }

    fn read_u32(bytes: &[u8], offset: usize) -> u32 {
        u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap())
    }

    fn read_u64(bytes: &[u8], offset: usize) -> u64 {
        u64::from_le_bytes(bytes[offset..offset + 8].try_into().unwrap())
    }

    #[test]
    fn zero_signal_builds_valid_bds4_container_and_padding() {
        let encoded = encode_interleaved(&vec![0.0; 14], 16, 32).unwrap();
        let bytes = &encoded.bytes;
        assert_eq!(&bytes[..4], b"BDS1");
        assert_eq!(read_u16(bytes, 4), 1);
        assert_eq!(read_u16(bytes, 6) as usize, HEADER_SIZE);
        assert_eq!(read_u32(bytes, 8), RATE);
        assert_eq!(bytes[12], 16);
        assert_eq!(bytes[13], 2);
        assert_eq!(read_u16(bytes, 14), 32);
        assert_eq!(read_u64(bytes, 20), 7);

        let payload_len = read_u64(bytes, 28) as usize;
        let metadata_len = read_u32(bytes, 40) as usize;
        let payload_start = HEADER_SIZE + metadata_len;
        let payload = &bytes[payload_start..payload_start + payload_len];
        assert_eq!(read_u32(bytes, 36), crc32(payload));
        assert!(payload.iter().all(|byte| *byte == 121));
        assert_eq!(encoded.diagnostics.symbol_counts, [0, 448, 0]);
    }

    #[test]
    fn osr64_is_written_as_bds8_experimental_metadata() {
        let encoded = encode_interleaved(&[0.0, 0.0], 24, 64).unwrap();
        assert_eq!(read_u16(&encoded.bytes, 14), 64);
        let metadata_len = read_u32(&encoded.bytes, 40) as usize;
        let metadata = core::str::from_utf8(&encoded.bytes[HEADER_SIZE..HEADER_SIZE + metadata_len]).unwrap();
        assert!(metadata.contains("0.1-bds8-osr64-prototype"));
        assert!(metadata.contains("\"symbol_order\":\"frame-channel-phase\""));
    }

    #[test]
    fn invalid_shapes_and_samples_are_rejected() {
        assert!(encode_interleaved(&[0.0], 16, 32).is_err());
        assert!(encode_interleaved(&[0.0, 0.0], 20, 32).is_err());
        assert!(encode_interleaved(&[0.0, 0.0], 16, 16).is_err());
        assert!(encode_interleaved(&[f32::NAN, 0.0], 16, 32).is_err());
    }

    #[test]
    fn fir_is_symmetric_and_normalized() {
        let h = lowpass(193, 0.125);
        assert_eq!(h.len(), 193);
        for i in 0..h.len() {
            assert!((h[i] - h[h.len() - 1 - i]).abs() < 1e-14);
        }
        assert!((h.iter().sum::<f64>() - 1.0).abs() < 1e-12);
    }
}

