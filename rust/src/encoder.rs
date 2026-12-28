//! BDS v5.3-refinement encoder core, ported from the supplied v5.5 HTML.
//! This first parity port intentionally supports OSR=32 only (BDS4).
use std::slice;

const L: usize = 4;
const HALF: isize = 24;
const GAIN: f64 = 0.4;
const NTF_B: [f64; 6] = [
    1.0, -4.9925654166329805, 9.977706911561794,
    -9.977706911561796, 4.992565416632981, -1.0000000000000002,
];
const NTF_A: [f64; 6] = [
    1.0, -3.830489365403986, 5.977092497700529,
    -4.732568156572918, 1.8971008835659027, -0.307496126870186,
];
const WEIGHTS: [u8; 5] = [81, 27, 9, 3, 1];

fn bessel(x: f64) -> f64 {
    let mut s = 1.0_f64;
    let mut t = 1.0_f64;
    for k in 1..50 {
        t *= (x / (2.0 * k as f64)).powi(2);
        s += t;
    }
    s
}

fn lowpass(n: usize, cutoff: f64) -> Vec<f64> {
    let mut h = vec![0.0_f64; n];
    let m = (n - 1) as f64 / 2.0;
    let denom = bessel(10.0);
    let mut sum = 0.0_f64;
    for i in 0..n {
        let x = i as f64 - m;
        let r = x / m;
        let sinc = if x == 0.0 {
            2.0 * cutoff
        } else {
            (2.0 * std::f64::consts::PI * cutoff * x).sin()
                / (std::f64::consts::PI * x)
        };
        h[i] = sinc * bessel(10.0 * (1.0 - r * r).max(0.0).sqrt()) / denom;
        sum += h[i];
    }
    for v in &mut h { *v /= sum; }
    h
}

#[derive(Default, Clone, Copy)]
struct Diagnostics {
    quantizer_peak: f64,
    feedback_peak: f64,
    error_clamp_count: u32,
    negative: u64,
    zero: u64,
    positive: u64,
}

// Diagnostic memory layout (48 bytes):
// f64 quantizer_peak @0, f64 feedback_peak @8, u32 clamp_count @16,
// 4 padding bytes, u64 negative @24, u64 zero @32, u64 positive @40.
fn write_diagnostics(ptr: *mut u8, d: Diagnostics) {
    unsafe {
        std::ptr::copy_nonoverlapping(d.quantizer_peak.to_le_bytes().as_ptr(), ptr, 8);
        std::ptr::copy_nonoverlapping(d.feedback_peak.to_le_bytes().as_ptr(), ptr.add(8), 8);
        std::ptr::copy_nonoverlapping(d.error_clamp_count.to_le_bytes().as_ptr(), ptr.add(16), 4);
        std::ptr::copy_nonoverlapping(d.negative.to_le_bytes().as_ptr(), ptr.add(24), 8);
        std::ptr::copy_nonoverlapping(d.zero.to_le_bytes().as_ptr(), ptr.add(32), 8);
        std::ptr::copy_nonoverlapping(d.positive.to_le_bytes().as_ptr(), ptr.add(40), 8);
    }
}

fn up(arr: &[f32], n: isize, frames: isize, proto: &[f64; 193]) -> f64 {
    let c = n.rem_euclid(L as isize) as isize;
    let i = (n - c) / L as isize;
    let mut sum = 0.0_f64;
    for k in -HALF..=HALF {
        let j = i + k;
        let t = c - k * L as isize + (HALF * L as isize);
        if j >= 0 && j < frames && t >= 0 && (t as usize) < proto.len() {
            sum += arr[j as usize] as f64 * proto[t as usize];
        }
    }
    sum * L as f64 * GAIN
}

fn encode(left: &[f32], right: &[f32], osr: u32, payload: &mut [u8]) -> Diagnostics {
    let frames = left.len();
    let sub = (osr as usize) / L;
    let proto_vec = lowpass(193, 0.5 / L as f64);
    let mut proto = [0.0_f64; 193];
    proto.copy_from_slice(&proto_vec);

    let b1 = NTF_B[1] - NTF_A[1];
    let b2 = NTF_B[2] - NTF_A[2];
    let b3 = NTF_B[3] - NTF_A[3];
    let b4 = NTF_B[4] - NTF_A[4];
    let b5 = NTF_B[5] - NTF_A[5];
    let [_, a1, a2, a3, a4, a5] = NTF_A;
    let feedback = [b1, b2, b3, b4, b5, a1, a2, a3, a4, a5];

    let mut states = [[0.0_f64; 10]; 2];
    let mut next = [
        up(left, 0, frames as isize, &proto),
        up(right, 0, frames as isize, &proto),
    ];
    let arrays = [left, right];
    let mut d = Diagnostics::default();

    for i in 0..frames {
        for q in 0..L {
            for ch in 0..2 {
                let s = &mut states[ch];
                let x0 = next[ch];
                let x1 = up(arrays[ch], (i * L + q + 1) as isize, frames as isize, &proto);
                next[ch] = x1;
                for p in 0..sub {
                    // Keep the JavaScript source's exact summation expression/order.
                    let h = feedback[0] * s[0] + feedback[1] * s[1]
                        + feedback[2] * s[2] + feedback[3] * s[3]
                        + feedback[4] * s[4] - feedback[5] * s[5]
                        - feedback[6] * s[6] - feedback[7] * s[7]
                        - feedback[8] * s[8] - feedback[9] * s[9];
                    let v = x0 + (x1 - x0) * (p as f64 / sub as f64) + h;
                    let sym: i32 = if v > 0.5 { 1 } else if v < -0.5 { -1 } else { 0 };
                    let av = v.abs();
                    let ah = h.abs();
                    if av > d.quantizer_peak { d.quantizer_peak = av; }
                    if ah > d.feedback_peak { d.feedback_peak = ah; }
                    let mut e = sym as f64 - v;
                    if e > 2.0 { e = 2.0; d.error_clamp_count += 1; }
                    else if e < -2.0 { e = -2.0; d.error_clamp_count += 1; }
                    match sym { -1 => d.negative += 1, 0 => d.zero += 1, _ => d.positive += 1 }
                    s[4] = s[3]; s[3] = s[2]; s[2] = s[1]; s[1] = s[0]; s[0] = e;
                    s[9] = s[8]; s[8] = s[7]; s[7] = s[6]; s[6] = s[5]; s[5] = h;

                    let idx = (i * 2 + ch) * osr as usize + q * sub + p;
                    let pos = idx / 5;
                    payload[pos] += ((sym + 1) as u8) * WEIGHTS[idx % 5];
                }
            }
        }
    }
    // Pad unused trailing radix-3 digits with ternary zero (digit value 1).
    let total = frames * 2 * osr as usize;
    for idx in total..payload.len() * 5 {
        payload[idx / 5] += WEIGHTS[idx % 5];
    }
    d
}

/// Encode interleaved stereo Float32 PCM as the v5.5 HTML's OSR32 radix-3 payload.
/// Return 0 on success; negative values indicate invalid arguments or size overflow.
/// Output diagnostics occupy 48 bytes as documented above.
#[no_mangle]
pub extern "C" fn bds_encode_payload(
    left_ptr: u32, right_ptr: u32, frames: u32, osr: u32,
    out_ptr: u32, out_len: u32, diagnostics_ptr: u32,
) -> i32 {
    if left_ptr == 0 || right_ptr == 0 || out_ptr == 0 || diagnostics_ptr == 0 { return -1; }
    if frames == 0 || !(osr == 32 || osr == 64) { return -2; }
    let Some(symbols) = (frames as usize).checked_mul(2).and_then(|v| v.checked_mul(osr as usize)) else { return -3; };
    let needed = (symbols + 4) / 5;
    if needed > u32::MAX as usize || out_len as usize != needed { return -4; }

    // SAFETY: the JS bridge must allocate each region with the exact sizes passed here.
    let left = unsafe { slice::from_raw_parts(left_ptr as *const f32, frames as usize) };
    let right = unsafe { slice::from_raw_parts(right_ptr as *const f32, frames as usize) };
    let payload = unsafe { slice::from_raw_parts_mut(out_ptr as *mut u8, needed) };
    let diag = encode(left, right, osr, payload);
    write_diagnostics(diagnostics_ptr as *mut u8, diag);
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fir_is_symmetric_and_normalized() {
        let h = lowpass(193, 0.125);
        for i in 0..h.len() { assert!((h[i] - h[h.len() - 1 - i]).abs() < 1e-12); }
        assert!((h.iter().sum::<f64>() - 1.0).abs() < 1e-12);
    }

    #[test]
    fn osr64_zero_input_has_twice_the_symbol_count() {
        let left = vec![0.0_f32; 2];
        let right = vec![0.0_f32; 2];
        let mut payload = vec![0_u8; (2 * 2 * 64 + 4) / 5];
        let d = encode(&left, &right, 64, &mut payload);
        assert_eq!(d.zero, 2 * 2 * 64);
        assert_eq!(d.negative, 0);
        assert_eq!(d.positive, 0);
        assert!(payload.iter().all(|b| *b <= 242));
    }

    #[test]
    fn zero_input_encodes_to_zero_symbols_and_valid_padding() {
        let left = vec![0.0_f32; 3];
        let right = vec![0.0_f32; 3];
        let mut payload = vec![0_u8; (3 * 2 * 32 + 4) / 5];
        let d = encode(&left, &right, 32, &mut payload);
        assert_eq!(d.negative, 0);
        assert_eq!(d.positive, 0);
        assert_eq!(d.zero, 3 * 2 * 32_u64);
        assert!(payload.iter().all(|b| *b <= 242));
    }
}
