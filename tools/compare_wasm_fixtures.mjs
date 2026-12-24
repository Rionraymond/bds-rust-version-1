#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';

const [wasmPath, bdsPath] = process.argv.slice(2);
if (!wasmPath || !bdsPath) {
  console.error('Usage: node tools/compare_wasm_fixtures.mjs web/bds_decoder.wasm sample.bds');
  process.exit(2);
}
const root = process.cwd();
const manifest = JSON.parse(await fs.readFile(path.join(root, 'tests/reference_chunks.json'), 'utf8'));
const wasmBytes = await fs.readFile(wasmPath);
const { instance } = await WebAssembly.instantiate(wasmBytes, {});
const wasm = instance.exports;
for (const name of ['memory', 'bds_alloc', 'bds_dealloc', 'bds_decode_chunk']) {
  if (!(name in wasm)) throw new Error(`WASM export missing: ${name}`);
}

const bessel = (x) => {
  let sum = 1, term = 1;
  for (let k = 1; k < 50; k++) { term *= (x / (2 * k)) ** 2; sum += term; }
  return sum;
};
function lowpass(length, cutoff) {
  const h = new Float64Array(length), midpoint = (length - 1) / 2;
  let sum = 0;
  for (let i = 0; i < length; i++) {
    const x = i - midpoint, ratio = x / midpoint;
    const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
    h[i] = sinc * bessel(10 * Math.sqrt(Math.max(0, 1 - ratio * ratio))) / bessel(10);
    sum += h[i];
  }
  for (let i = 0; i < length; i++) h[i] /= sum;
  return h;
}
function installFilters() {
  const h1 = lowpass(225, 0.5 / 16), h2 = lowpass(161, 0.25);
  const b1 = h1.length * 8, b2 = h2.length * 8;
  const p1 = wasm.bds_alloc(b1), p2 = wasm.bds_alloc(b2);
  new Float64Array(wasm.memory.buffer, p1, h1.length).set(h1);
  new Float64Array(wasm.memory.buffer, p2, h2.length).set(h2);
  return { h1Ptr: p1, h1Len: h1.length, h2Ptr: p2, h2Len: h2.length };
}
const filterPointers = installFilters();

const file = await fs.open(bdsPath, 'r');
const header = Buffer.alloc(44);
await file.read(header, 0, 44, 0);
if (header.toString('ascii', 0, 4) !== 'BDS1') throw new Error('Not a BDS1 container.');
const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
const frames = Number(view.getBigUint64(20, true));
const payloadSize = Number(view.getBigUint64(28, true));
const metadataSize = view.getUint32(40, true);
const metadataBytes = Buffer.alloc(metadataSize);
await file.read(metadataBytes, 0, metadataSize, 44);
const metadata = JSON.parse(new TextDecoder().decode(metadataBytes));
const gain = Number(metadata.input_gain);
const payloadOffset = 44 + metadataSize;

async function readRange(offset, length) {
  const out = Buffer.alloc(length);
  const { bytesRead } = await file.read(out, 0, length, offset);
  if (bytesRead !== length) throw new Error('Unexpected EOF reading payload range.');
  return out;
}

let allPassed = true;
for (const chunk of manifest.chunks) {
  const start = chunk.startFrame, count = chunk.frames;
  const end = start + count;
  const midStart = Math.max(0, start * 2 - 80);
  const midEnd = Math.min((end - 1) * 2 + 80, frames * 2 - 1);
  const minT = Math.max(0, midStart * 16 - 112);
  const maxT = Math.min(frames * 32 - 1, midEnd * 16 - 112 + 225 - 1);
  const firstFrame = Math.floor(minT / 32), lastFrame = Math.floor(maxT / 32);
  const symbolStart = firstFrame * 2 * 32, symbolEnd = (lastFrame + 1) * 2 * 32;
  const byteStart = Math.floor(symbolStart / 5), byteEnd = Math.floor((symbolEnd + 4) / 5);
  const raw = await readRange(payloadOffset + byteStart, byteEnd - byteStart);
  const outBytes = count * 2 * 4;
  const rawPtr = wasm.bds_alloc(raw.length), outPtr = wasm.bds_alloc(outBytes);
  let actualBytes;
  try {
    new Uint8Array(wasm.memory.buffer, rawPtr, raw.length).set(raw);
    const code = wasm.bds_decode_chunk(
      rawPtr, raw.length, byteStart, frames, start, count, gain,
      filterPointers.h1Ptr, filterPointers.h1Len, filterPointers.h2Ptr, filterPointers.h2Len,
      outPtr, count * 2
    );
    if (code !== 0) throw new Error(`${chunk.name}: decoder returned ${code}`);
    actualBytes = Buffer.from(new Uint8Array(wasm.memory.buffer, outPtr, outBytes));
  } finally {
    wasm.bds_dealloc(rawPtr, raw.length); wasm.bds_dealloc(outPtr, outBytes);
  }
  const expectedBytes = await fs.readFile(path.join(root, 'tests', chunk.file));
  if (actualBytes.equals(expectedBytes)) {
    console.log(`PASS ${chunk.name}: ${count} frames are bit-identical.`);
    continue;
  }
  allPassed = false;
  let mismatchFloats = 0, firstMismatch = -1, maxAbsError = 0;
  const actual = new Float32Array(actualBytes.buffer, actualBytes.byteOffset, actualBytes.byteLength / 4);
  const expected = new Float32Array(expectedBytes.buffer, expectedBytes.byteOffset, expectedBytes.byteLength / 4);
  for (let i = 0; i < actual.length; i++) {
    if (actualBytes.readUInt32LE(i * 4) !== expectedBytes.readUInt32LE(i * 4)) {
      mismatchFloats++;
      if (firstMismatch < 0) firstMismatch = i;
      maxAbsError = Math.max(maxAbsError, Math.abs(actual[i] - expected[i]));
    }
  }
  console.error(`FAIL ${chunk.name}: ${mismatchFloats}/${actual.length} floats differ; first index ${firstMismatch}; max abs error ${maxAbsError}.`);
}
await file.close();
if (!allPassed) process.exit(1);
console.log('All reference chunk comparisons passed.');
