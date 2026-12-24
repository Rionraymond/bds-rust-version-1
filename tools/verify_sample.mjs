#!/usr/bin/env node
import fs from 'node:fs/promises';

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let bit = 0; bit < 8; bit++) c = (c >>> 1) ^ ((c & 1) ? 0xedb88320 : 0);
  CRC_TABLE[n] = c >>> 0;
}

const [bdsPath, wavPath] = process.argv.slice(2);
if (!bdsPath || !wavPath) {
  console.error('Usage: node tools/verify_sample.mjs sample.bds reference.wav');
  process.exit(2);
}

const bdsStat = await fs.stat(bdsPath);
const headerHandle = await fs.open(bdsPath, 'r');
const header = Buffer.alloc(44);
await headerHandle.read(header, 0, 44, 0);
const u16 = (offset) => header.readUInt16LE(offset);
const u32 = (offset) => header.readUInt32LE(offset);
const u64 = (offset) => Number(header.readBigUInt64LE(offset));
const magic = header.toString('ascii', 0, 4);
if (magic !== 'BDS1') throw new Error('BDS magic mismatch.');
const version = u16(4);
const fixedHeader = u16(6);
const sampleRate = u32(8);
const bits = header.readUInt8(12);
const channels = header.readUInt8(13);
const osr = u16(14);
const reserved = u32(16);
const frames = u64(20);
const payloadSize = u64(28);
const storedCrc = u32(36);
const metadataSize = u32(40);
if (fixedHeader !== 44 || version !== 1 || reserved !== 0) throw new Error('Unsupported BDS1 header.');
if (!metadataSize || metadataSize > 1024 * 1024) throw new Error('Invalid metadata size.');
if (44 + metadataSize + payloadSize !== bdsStat.size) throw new Error('File size does not match header.');
const metadataBytes = Buffer.alloc(metadataSize);
await headerHandle.read(metadataBytes, 0, metadataSize, 44);
const metadata = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(metadataBytes));
const expectedPayload = Math.ceil(frames * channels * osr / 5);
if (expectedPayload !== payloadSize) throw new Error('Payload length does not match symbol count.');

const payloadStart = 44 + metadataSize;
let crc = 0;
let offset = 0;
let invalidByte = -1;
const weights = [81, 27, 9, 3, 1];
while (offset < payloadSize) {
  const length = Math.min(4 * 1024 * 1024, payloadSize - offset);
  const chunk = Buffer.alloc(length);
  const { bytesRead } = await headerHandle.read(chunk, 0, length, payloadStart + offset);
  if (bytesRead !== length) throw new Error('Unexpected EOF while reading payload.');
  for (let i = 0; i < chunk.length; i++) {
    if (chunk[i] > 242) { invalidByte = offset + i; break; }
  }
  if (invalidByte >= 0) break;
  crc = crc32(chunk, crc);
  offset += bytesRead;
}
if (invalidByte >= 0) throw new Error(`Invalid radix-3 payload byte at ${invalidByte}.`);
if ((crc >>> 0) !== storedCrc) throw new Error(`CRC mismatch: stored ${storedCrc.toString(16)}, computed ${(crc >>> 0).toString(16)}.`);

const symbolCount = frames * channels * osr;
const padding = payloadSize * 5 - symbolCount;
if (padding) {
  const last = Buffer.alloc(1);
  await headerHandle.read(last, 0, 1, payloadStart + payloadSize - 1);
  for (let i = symbolCount; i < payloadSize * 5; i++) {
    const digit = Math.floor(last[0] / weights[i % 5]) % 3;
    if (digit !== 1) throw new Error('Invalid final radix-3 padding symbol.');
  }
}
await headerHandle.close();

const wavStat = await fs.stat(wavPath);
const wavHandle = await fs.open(wavPath, 'r');
const riff = Buffer.alloc(12);
await wavHandle.read(riff, 0, 12, 0);
if (riff.toString('ascii', 0, 4) !== 'RIFF' || riff.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Not a RIFF/WAVE file.');
let wavOffset = 12;
let wavFormat = null;
let dataChunk = null;
while (wavOffset + 8 <= wavStat.size) {
  const chunkHeader = Buffer.alloc(8);
  const { bytesRead } = await wavHandle.read(chunkHeader, 0, 8, wavOffset);
  if (bytesRead !== 8) break;
  const id = chunkHeader.toString('ascii', 0, 4);
  const size = chunkHeader.readUInt32LE(4);
  const bodyOffset = wavOffset + 8;
  if (bodyOffset + size > wavStat.size) throw new Error(`WAV chunk ${id} extends beyond file.`);
  if (id === 'fmt ') {
    const fmt = Buffer.alloc(Math.min(size, 40));
    await wavHandle.read(fmt, 0, fmt.length, bodyOffset);
    wavFormat = {
      format: fmt.readUInt16LE(0), channels: fmt.readUInt16LE(2),
      sampleRate: fmt.readUInt32LE(4), bits: fmt.readUInt16LE(14)
    };
  } else if (id === 'data') {
    dataChunk = { offset: bodyOffset, size };
  }
  wavOffset = bodyOffset + size + (size & 1);
}
await wavHandle.close();
if (!wavFormat || !dataChunk) throw new Error('WAV fmt/data chunk missing.');
const frameBytes = wavFormat.channels * wavFormat.bits / 8;
if (!frameBytes || dataChunk.size % frameBytes !== 0) throw new Error('WAV data size is not frame-aligned.');
const wavFrames = dataChunk.size / frameBytes;

const report = {
  bds: {
    container: `${magic} v${version}`, headerBytes: fixedHeader, sampleRate, bits, channels, osr,
    frames, durationSeconds: frames / sampleRate, payloadBytes: payloadSize,
    metadataBytes: metadataSize, storedCrc32: storedCrc.toString(16).toUpperCase().padStart(8, '0'),
    computedCrc32: (crc >>> 0).toString(16).toUpperCase().padStart(8, '0'),
    codecVersion: metadata.codec_version, inputGain: metadata.input_gain,
    fileBytes: bdsStat.size, paddingSymbols: padding
  },
  wav: { ...wavFormat, frames: wavFrames, dataBytes: dataChunk.size, fileBytes: wavStat.size },
  comparison: {
    sameRate: wavFormat.sampleRate === sampleRate,
    sameChannels: wavFormat.channels === channels,
    sameBits: wavFormat.bits === bits,
    sameFrames: wavFrames === frames,
    allMatch: wavFormat.sampleRate === sampleRate && wavFormat.channels === channels && wavFormat.bits === bits && wavFrames === frames
  }
};
console.log(JSON.stringify(report, null, 2));
if (!report.comparison.allMatch) process.exitCode = 1;

function crc32(buffer, seed = 0) {
  let c = (seed ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buffer.length; i++) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
