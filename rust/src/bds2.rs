//! BDS2 v2 fixed-header and TLV container writer.
use std::slice;
const HEADER: usize = 64;
const MAX_META: usize = 16 * 1024 * 1024;

fn crc32(bytes: &[u8]) -> u32 {
    let mut c = 0xffff_ffff_u32;
    for &b in bytes { c ^= b as u32; for _ in 0..8 { c = (c >> 1) ^ if c & 1 != 0 { 0xedb8_8320 } else { 0 }; } }
    c ^ 0xffff_ffff
}

fn validate_tlv(bytes: &[u8]) -> Result<(), i32> {
    let mut offset = 0usize; let mut seen = [false; 7];
    while offset < bytes.len() {
        if bytes.len() - offset < 8 { return Err(-10); }
        let kind = u16::from_le_bytes([bytes[offset], bytes[offset+1]]);
        let flags = u16::from_le_bytes([bytes[offset+2], bytes[offset+3]]);
        let len = u32::from_le_bytes([bytes[offset+4],bytes[offset+5],bytes[offset+6],bytes[offset+7]]) as usize;
        if flags & !1 != 0 { return Err(-11); }
        let end = offset.checked_add(8).and_then(|x| x.checked_add(len)).ok_or(-12)?;
        if end > bytes.len() { return Err(-10); }
        if (1..=6).contains(&kind) { let slot=kind as usize; if seen[slot] { return Err(-13); } seen[slot]=true; }
        else if flags & 1 == 0 { return Err(-14); }
        offset=end;
    }
    if !seen[1] { return Err(-15); }
    Ok(())
}

/// Write a complete BDS2 container. profile_id 4 requires OSR32; profile_id 8 requires OSR64.
#[no_mangle]
pub extern "C" fn bds2_write_container(sample_rate:u32, bit_depth:u8, channels:u8, osr:u16, profile_id:u16, frame_count:u64, metadata_ptr:u32, metadata_len:u32, payload_ptr:u32, payload_len:u32, output_ptr:u32, output_len:u32) -> i32 {
    if metadata_ptr==0 || payload_ptr==0 || output_ptr==0 { return -1; }
    if !(8_000..=192_000).contains(&sample_rate) { return -2; }
    if ![0,16,24,32].contains(&bit_depth) || channels!=2 { return -3; }
    if !((osr==32 && profile_id==4)||(osr==64 && profile_id==8)) { return -4; }
    if frame_count==0 || metadata_len==0 || metadata_len as usize>MAX_META { return -5; }
    let symbols=match frame_count.checked_mul(channels as u64).and_then(|v|v.checked_mul(osr as u64)){Some(v)=>v,None=>return -6};
    let expected=match symbols.checked_add(4){Some(v)=>v/5,None=>return -6};
    if expected!=payload_len as u64 { return -7; }
    let total=match HEADER.checked_add(metadata_len as usize).and_then(|v|v.checked_add(payload_len as usize)){Some(v) if v<=u32::MAX as usize=>v,_=>return -8};
    if output_len as usize!=total { return -9; }
    let metadata=unsafe{slice::from_raw_parts(metadata_ptr as *const u8,metadata_len as usize)};
    let payload=unsafe{slice::from_raw_parts(payload_ptr as *const u8,payload_len as usize)};
    let output=unsafe{slice::from_raw_parts_mut(output_ptr as *mut u8,total)};
    if let Err(code)=validate_tlv(metadata){return code;}
    if payload.iter().any(|b|*b>242){return -16;}
    output.fill(0); output[0..4].copy_from_slice(b"BDS2");
    output[4..6].copy_from_slice(&2_u16.to_le_bytes()); output[6..8].copy_from_slice(&(HEADER as u16).to_le_bytes());
    output[8..12].copy_from_slice(&sample_rate.to_le_bytes()); output[12]=bit_depth; output[13]=channels;
    output[14..16].copy_from_slice(&osr.to_le_bytes()); output[16..18].copy_from_slice(&profile_id.to_le_bytes());
    output[18..20].copy_from_slice(&0_u16.to_le_bytes()); output[20..28].copy_from_slice(&frame_count.to_le_bytes());
    output[28..32].copy_from_slice(&metadata_len.to_le_bytes()); output[32..40].copy_from_slice(&(payload_len as u64).to_le_bytes());
    output[40..44].copy_from_slice(&crc32(payload).to_le_bytes()); output[44..48].copy_from_slice(&crc32(metadata).to_le_bytes());
    output[HEADER..HEADER+metadata.len()].copy_from_slice(metadata); output[HEADER+metadata.len()..].copy_from_slice(payload); 0
}

#[cfg(test)] mod tests { use super::*;
 fn core()->Vec<u8>{let b=br#"{"codec":"BDS","container_version":2}"#;let mut v=Vec::new();v.extend_from_slice(&1_u16.to_le_bytes());v.extend_from_slice(&0_u16.to_le_bytes());v.extend_from_slice(&(b.len() as u32).to_le_bytes());v.extend_from_slice(b);v}
 #[test] fn accepts_core(){assert_eq!(validate_tlv(&core()),Ok(()));}
 #[test] fn rejects_truncated_and_missing_core(){assert_eq!(validate_tlv(&[1,0,0]),Err(-10));let mut v=Vec::new();v.extend_from_slice(&2_u16.to_le_bytes());v.extend_from_slice(&0_u16.to_le_bytes());v.extend_from_slice(&0_u32.to_le_bytes());assert_eq!(validate_tlv(&v),Err(-15));}
 #[test] fn rejects_duplicate_core(){let mut v=core();v.extend_from_slice(&core());assert_eq!(validate_tlv(&v),Err(-13));}
 #[test] fn crc_known_vector(){assert_eq!(crc32(b"123456789"),0xcbf4_3926);}
}