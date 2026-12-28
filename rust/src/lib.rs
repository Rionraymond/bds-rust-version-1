//! BDS1 v1 decoder core for WebAssembly.
//!
//! Compatibility target: BDS v5.5.1 JavaScript realtime decoder.
//! This module intentionally ports the existing decode path without changing
//! the BDS container, radix-3 mapping, or FIR design.

mod encoder;

mod bds2;
use std::alloc::{alloc_zeroed, dealloc, Layout};
use std::slice;

const RATE: u32 = 48_000;
const OSR: u32 = 32;
const D: u32 = OSR / 2;
const M1: u32 = 112;
const M2: u32 = 80;
const H1_LEN: usize = 225;
const H2_LEN: usize = 161;
const CRC_POLY: u32 = 0xedb8_8320;


fn bessel_i0(x: f64) -> f64 {
    // Same series and iteration order as v5.5.1's JavaScript bessel().
    let mut sum = 1.0_f64;
    let mut term = 1.0_f64;
    for k in 1..50 {
        term *= (x / (2.0 * k as f64)).powi(2);
        sum += term;
    }
    sum
}

fn lowpass(n: usize, cutoff: f64) -> Vec<f64> {
    let mut h = vec![0.0_f64; n];
    let m = (n - 1) as f64 / 2.0;
    let denom = bessel_i0(10.0);
    let mut sum = 0.0_f64;
    for (i, value) in h.iter_mut().enumerate() {
        let x = i as f64 - m;
        let r = x / m;
        let sinc = if x == 0.0 {
            2.0 * cutoff
        } else {
            (2.0 * std::f64::consts::PI * cutoff * x).sin()
                / (std::f64::consts::PI * x)
        };
        *value = sinc * bessel_i0(10.0 * (1.0 - r * r).max(0.0).sqrt()) / denom;
        sum += *value;
    }
    for value in &mut h {
        *value /= sum;
    }
    h
}

fn crc32_update(mut state: u32, bytes: &[u8]) -> u32 {
    for &byte in bytes {
        state ^= byte as u32;
        for _ in 0..8 {
            state = (state >> 1) ^ if state & 1 != 0 { CRC_POLY } else { 0 };
        }
    }
    state
}

fn digit_to_symbol(byte: u8, digit: u32) -> Option<f32> {
    if byte > 242 || digit > 4 {
        return None;
    }
    let weight = [81_u16, 27, 9, 3, 1][digit as usize];
    let value = (byte as u16 / weight) % 3;
    Some(value as f32 - 1.0)
}

#[derive(Debug, Clone, Copy)]
struct DecodeRange {
    mid_start: u32,
    mid_end: u32,
    byte_start: u32,
    byte_end: u32,
}

fn checked_range(total_frames: u32, start: u32, count: u32) -> Option<DecodeRange> {
    if total_frames == 0 || count == 0 {
        return None;
    }
    let end = start.checked_add(count)?;
    if end > total_frames {
        return None;
    }
    let total_mid = total_frames.checked_mul(2)?;
    total_mid.checked_mul(OSR)?; // all interleaved symbol indices must fit u32
    let mid_start = start.saturating_mul(2).saturating_sub(M2);
    let mid_end = end
        .checked_sub(1)?
        .checked_mul(2)?
        .checked_add(M2)?
        .min(total_mid.checked_sub(1)?);

    let max_symbol_t = total_frames.checked_mul(OSR)?.checked_sub(1)?;
    let min_t = mid_start.saturating_mul(D).saturating_sub(M1);
    let max_t = mid_end
        .checked_mul(D)?
        .saturating_sub(M1)
        .checked_add((H1_LEN - 1) as u32)?
        .min(max_symbol_t);
    if min_t > max_t {
        return None;
    }
    let first_frame = min_t / OSR;
    let last_frame = max_t / OSR;
    let symbol_start = first_frame.checked_mul(2)?.checked_mul(OSR)?;
    let symbol_end = last_frame.checked_add(1)?.checked_mul(2)?.checked_mul(OSR)?;
    let byte_start = symbol_start / 5;
    let byte_end = symbol_end.checked_add(4)? / 5;
    Some(DecodeRange {
        mid_start,
        mid_end,
        byte_start,
        byte_end,
    })
}

fn read_symbol(raw: &[u8], byte_offset: u32, symbol_index: u32) -> Option<f32> {
    let byte_index = symbol_index / 5;
    let local = byte_index.checked_sub(byte_offset)? as usize;
    let byte = *raw.get(local)?;
    digit_to_symbol(byte, symbol_index % 5)
}

fn decode_chunk_inner(
    raw: &[u8],
    byte_offset: u32,
    total_frames: u32,
    start: u32,
    count: u32,
    gain: f64,
    h1: &[f64],
    h2: &[f64],
) -> Result<Vec<f32>, i32> {
    if !gain.is_finite() || gain <= 0.0 || gain > 1.0 {
        return Err(-4);
    }
    if h1.len() != H1_LEN || h2.len() != H2_LEN {
        return Err(-7);
    }
    let range = checked_range(total_frames, start, count).ok_or(-1)?;
    if byte_offset != range.byte_start || raw.len() < (range.byte_end - range.byte_start) as usize {
        return Err(-2);
    }

    let mid_count = (range.mid_end - range.mid_start + 1) as usize;
    let mut output = vec![0.0_f32; count as usize * 2];

    for channel in 0..2_u32 {
        // v5.5.1 stores the first-stage result in Float32Array; preserve that
        // rounding point before the second FIR stage.
        let mut mid = vec![0.0_f32; mid_count];
        for j in range.mid_start..=range.mid_end {
            let t0 = j * D;
            let t0 = t0 as i64 - M1 as i64;
            let mut sum = 0.0_f64;

            let center_t = t0 + M1 as i64;
            if center_t >= 0 && center_t < (total_frames * OSR) as i64 {
                let frame = center_t as u32 / OSR;
                let phase = center_t as u32 & (OSR - 1);
                let symbol = ((frame * 2 + channel) * OSR) + phase;
                sum += read_symbol(raw, byte_offset, symbol).ok_or(-3)? as f64
                    * h1[M1 as usize];
            }

            for k in 0..M1 as usize {
                let ta = t0 + k as i64;
                let tb = t0 + (H1_LEN - 1 - k) as i64;
                let mut pair = 0.0_f64;
                for t in [ta, tb] {
                    if t >= 0 && t < (total_frames * OSR) as i64 {
                        let t = t as u32;
                        let frame = t / OSR;
                        let phase = t & (OSR - 1);
                        let symbol = ((frame * 2 + channel) * OSR) + phase;
                        pair += read_symbol(raw, byte_offset, symbol).ok_or(-3)? as f64;
                    }
                }
                sum += pair * h1[k];
            }
            mid[(j - range.mid_start) as usize] = sum as f32;
        }

        for n in 0..count {
            let center = (start + n) * 2;
            let mut sum = 0.0_f64;
            if center >= range.mid_start && center <= range.mid_end {
                sum += mid[(center - range.mid_start) as usize] as f64 * h2[M2 as usize];
            }
            for k in 0..M2 as usize {
                let ja = center as i64 - M2 as i64 + k as i64;
                let jb = center as i64 + M2 as i64 - k as i64;
                let mut pair = 0.0_f64;
                for j in [ja, jb] {
                    if j >= range.mid_start as i64 && j <= range.mid_end as i64 {
                        pair += mid[(j as u32 - range.mid_start) as usize] as f64;
                    }
                }
                sum += pair * h2[k];
            }
            let sample = (sum / gain) as f32;
            if !sample.is_finite() {
                return Err(-5);
            }
            output[n as usize * 2 + channel as usize] = sample;
        }
    }
    Ok(output)
}

/// Allocate `len` bytes in WebAssembly linear memory. Pair with `bds_dealloc`.
#[no_mangle]
pub extern "C" fn bds_alloc(len: u32) -> u32 {
    if len == 0 {
        return 0;
    }
    let Ok(layout) = Layout::from_size_align(len as usize, 16) else {
        return 0;
    };
    // SAFETY: layout is non-zero and valid; caller owns returned allocation.
    unsafe { alloc_zeroed(layout) as u32 }
}

/// Release a buffer previously allocated by `bds_alloc`.
#[no_mangle]
pub extern "C" fn bds_dealloc(ptr: u32, len: u32) {
    if ptr == 0 || len == 0 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len as usize, 16) {
        // SAFETY: caller must pass the exact pointer and size from bds_alloc.
        unsafe { dealloc(ptr as *mut u8, layout) };
    }
}

/// Start a streaming CRC32 update. Initial state must be 0xFFFF_FFFF.
#[no_mangle]
pub extern "C" fn bds_crc32_update(state: u32, ptr: u32, len: u32) -> u32 {
    if len == 0 {
        return state;
    }
    if ptr == 0 {
        return state;
    }
    // SAFETY: the JS bridge guarantees this range is inside exported WASM memory.
    let bytes = unsafe { slice::from_raw_parts(ptr as *const u8, len as usize) };
    crc32_update(state, bytes)
}

/// Finalize a streaming CRC32 state.
#[no_mangle]
pub extern "C" fn bds_crc32_finish(state: u32) -> u32 {
    state ^ 0xffff_ffff
}

/// Decode one stereo PCM chunk.
///
/// `raw_ptr` points to packed bytes beginning at absolute `byte_offset` in the
/// BDS payload. `h1_ptr` and `h2_ptr` contain the JS-reference FIR coefficients.
/// `out_ptr` must have room for `count * 2` f32 values. Return 0 on success.
#[no_mangle]
pub extern "C" fn bds_decode_chunk(
    raw_ptr: u32,
    raw_len: u32,
    byte_offset: u32,
    total_frames: u32,
    start_frame: u32,
    count: u32,
    gain: f64,
    h1_ptr: u32,
    h1_len: u32,
    h2_ptr: u32,
    h2_len: u32,
    out_ptr: u32,
    out_capacity: u32,
) -> i32 {
    let needed = match count.checked_mul(2) {
        Some(v) => v,
        None => return -6,
    };
    if raw_ptr == 0 || out_ptr == 0 || h1_ptr == 0 || h2_ptr == 0 ||
       out_capacity < needed || count == 0 || h1_len as usize != H1_LEN || h2_len as usize != H2_LEN {
        return -6;
    }
    // SAFETY: bridge allocations define these aligned ranges and exact lengths.
    let raw = unsafe { slice::from_raw_parts(raw_ptr as *const u8, raw_len as usize) };
    let h1 = unsafe { slice::from_raw_parts(h1_ptr as *const f64, H1_LEN) };
    let h2 = unsafe { slice::from_raw_parts(h2_ptr as *const f64, H2_LEN) };
    let result = decode_chunk_inner(raw, byte_offset, total_frames, start_frame, count, gain, h1, h2);
    match result {
        Ok(samples) => {
            // SAFETY: caller provided out_capacity >= samples.len().
            let out = unsafe { slice::from_raw_parts_mut(out_ptr as *mut f32, needed as usize) };
            out.copy_from_slice(&samples);
            0
        }
        Err(code) => code,
    }
}

// Keep constants referenced so accidental format changes surface in review.
#[allow(dead_code)]
const _: (u32, u32) = (RATE, OSR);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crc32_standard_check_value() {
        let state = crc32_update(0xffff_ffff, b"123456789");
        assert_eq!(state ^ 0xffff_ffff, 0xcbf4_3926);
    }

    #[test]
    fn radix3_mapping_matches_bds() {
        assert_eq!(digit_to_symbol(0, 0), Some(-1.0));
        assert_eq!(digit_to_symbol(121, 0), Some(0.0)); // 121 = 11111 base 3
        assert_eq!(digit_to_symbol(242, 4), Some(1.0));
        assert_eq!(digit_to_symbol(243, 0), None);
    }

    #[test]
    fn filters_are_symmetric_and_normalized() {
        let h1 = lowpass(H1_LEN, 0.5 / D as f64);
        let h2 = lowpass(H2_LEN, 0.25);
        assert_eq!(h1.len(), H1_LEN);
        assert_eq!(h2.len(), H2_LEN);
        for i in 0..h1.len() {
            assert!((h1[i] - h1[h1.len() - 1 - i]).abs() < 1e-12);
        }
        for i in 0..h2.len() {
            assert!((h2[i] - h2[h2.len() - 1 - i]).abs() < 1e-12);
        }
        assert!((h1.iter().sum::<f64>() - 1.0).abs() < 1e-12);
        assert!((h2.iter().sum::<f64>() - 1.0).abs() < 1e-12);
    }

    #[test]
    fn rejects_out_of_range_chunks() {
        assert!(checked_range(100, 99, 2).is_none());
        assert!(checked_range(100, 0, 0).is_none());
        assert!(checked_range(100, 0, 1).is_some());
    }
}
