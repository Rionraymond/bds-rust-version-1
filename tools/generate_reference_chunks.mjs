#!/usr/bin/env node
// Generates golden PCM chunks using the same JavaScript arithmetic/order as
// the v5.5.1 realtime Worker. These fixtures are later compared byte-for-byte
// against the Rust/WASM decoder.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const bdsPath = process.argv[2];
if (!bdsPath) {
  console.error('Usage: node tools/generate_reference_chunks.mjs sample.bds');
  process.exit(2);
}
const outputDir = path.resolve('tests/reference_chunks');
await fs.mkdir(outputDir, { recursive: true });
const file = await fs.open(bdsPath, 'r');
const fileStat = await file.stat();
const header = Buffer.alloc(44);
await file.read(header, 0, 44, 0);
if (header.toString('ascii', 0, 4) !== 'BDS1') throw new Error('Not a BDS1 file.');
const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
const frames = Number(view.getBigUint64(20, true));
const payloadSize = Number(view.getBigUint64(28, true));
const metadataSize = view.getUint32(40, true);
const payloadOffset = 44 + metadataSize;
const metadataBytes = Buffer.alloc(metadataSize);
await file.read(metadataBytes, 0, metadataSize, 44);
const metadata = JSON.parse(new TextDecoder().decode(metadataBytes));
if (metadata.codec_version !== '5.2-prototype') throw new Error('This fixture generator is scoped to the checked-in 5.2-prototype sample.');
const gain = Number(metadata.input_gain);

function bessel(x) {
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 50; k++) { term *= (x / (2 * k)) ** 2; sum += term; }
  return sum;
}
function lowpass(length, cutoff) {
  const h = new Float64Array(length);
  const midpoint = (length - 1) / 2;
  let sum = 0;
  for (let i = 0; i < length; i++) {
    const x = i - midpoint;
    const ratio = x / midpoint;
    const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
    h[i] = sinc * bessel(10 * Math.sqrt(Math.max(0, 1 - ratio * ratio))) / bessel(10);
    sum += h[i];
  }
  for (let i = 0; i < length; i++) h[i] /= sum;
  return h;
}
const H1 = lowpass(225, 0.5 / 16);
const H2 = lowpass(161, 0.25);
const SYMBOLS = new Float32Array(243 * 5);
for (let n = 0; n < 243; n++) {
  let x = n;
  for (let j = 4; j >= 0; j--) { SYMBOLS[n * 5 + j] = x % 3 - 1; x = Math.floor(x / 3); }
}
async function readRange(offset, length) {
  const out = Buffer.alloc(length);
  const { bytesRead } = await file.read(out, 0, length, offset);
  if (bytesRead !== length) throw new Error('Unexpected EOF while reading sample payload.');
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}
async function decodeChunk(start, count) {
  const endFrame = start + count;
  const midStart = Math.max(0, start * 2 - 80);
  const midEnd = Math.min((endFrame - 1) * 2 + 80, frames * 2 - 1);
  const minT = Math.max(0, midStart * 16 - 112);
  const maxT = Math.min(frames * 32 - 1, midEnd * 16 - 112 + 225 - 1);
  const firstFrame = Math.floor(minT / 32);
  const lastFrame = Math.floor(maxT / 32);
  const symbolStart = firstFrame * 2 * 32;
  const symbolEnd = (lastFrame + 1) * 2 * 32;
  const byteStart = Math.floor(symbolStart / 5);
  const byteEnd = Math.floor((symbolEnd + 4) / 5);
  if (byteEnd > payloadSize) throw new Error('Computed payload range is outside the file.');
  const raw = await readRange(payloadOffset + byteStart, byteEnd - byteStart);
  const symbols = new Float32Array(symbolEnd - symbolStart);
  let byteIndex = 0;
  let digit = symbolStart % 5;
  for (let k = 0; k < symbols.length; k++) {
    const byte = raw[byteIndex];
    if (byte > 242) throw new Error('Invalid radix-3 byte in reference sample.');
    symbols[k] = SYMBOLS[byte * 5 + digit];
    if (++digit === 5) { digit = 0; byteIndex++; }
  }
  const midCount = midEnd - midStart + 1;
  const pcm = new Float32Array(count * 2);
  for (let channel = 0; channel < 2; channel++) {
    const mid = new Float32Array(midCount);
    for (let j = midStart; j <= midEnd; j++) {
      const t0 = j * 16 - 112;
      let sum = 0;
      const centerT = t0 + 112;
      if (centerT >= 0 && centerT < frames * 32) {
        const frame = centerT >>> 5;
        const phase = centerT & 31;
        const index = ((frame - firstFrame) * 2 + channel) * 32 + phase;
        sum += symbols[index] * H1[112];
      }
      for (let k = 0; k < 112; k++) {
        const ta = t0 + k;
        const tb = t0 + (224 - k);
        let pair = 0;
        if (ta >= 0 && ta < frames * 32) {
          const f = ta >>> 5, p = ta & 31;
          pair += symbols[((f - firstFrame) * 2 + channel) * 32 + p];
        }
        if (tb >= 0 && tb < frames * 32) {
          const f = tb >>> 5, p = tb & 31;
          pair += symbols[((f - firstFrame) * 2 + channel) * 32 + p];
        }
        sum += pair * H1[k];
      }
      mid[j - midStart] = sum;
    }
    for (let n = 0; n < count; n++) {
      const center = (start + n) * 2;
      let sum = 0;
      if (center >= midStart && center <= midEnd) sum += mid[center - midStart] * H2[80];
      for (let k = 0; k < 80; k++) {
        const ja = center - 80 + k;
        const jb = center + 80 - k;
        let pair = 0;
        if (ja >= midStart && ja <= midEnd) pair += mid[ja - midStart];
        if (jb >= midStart && jb <= midEnd) pair += mid[jb - midStart];
        sum += pair * H2[k];
      }
      const sample = sum / gain;
      if (!Number.isFinite(sample)) throw new Error('Non-finite output sample.');
      pcm[n * 2 + channel] = sample;
    }
  }
  return pcm;
}

const ranges = [
  { name: 'start', start: 0, count: 8192 },
  { name: 'chunk-boundary', start: 8160, count: 128 },
  { name: 'middle', start: Math.floor(frames / 2) - 4096, count: 8192 },
  { name: 'end', start: frames - 8192, count: 8192 }
];
const manifest = [];
for (const item of ranges) {
  const pcm = await decodeChunk(item.start, item.count);
  const bytes = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const outputName = `${item.name}.f32le`;
  await fs.writeFile(path.join(outputDir, outputName), bytes);
  manifest.push({
    name: item.name,
    startFrame: item.start,
    frames: item.count,
    floatSamples: pcm.length,
    file: `reference_chunks/${outputName}`,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex')
  });
  console.log(`${item.name}: ${item.count} frames -> ${outputName}`);
}
await fs.writeFile(path.resolve('tests/reference_chunks.json'), JSON.stringify({
  source: path.basename(bdsPath),
  codecVersion: metadata.codec_version,
  sampleRate: 48000,
  channels: 2,
  osr: 32,
  inputGain: gain,
  chunks: manifest
}, null, 2) + '\n');
await file.close();
