'use strict';

const HEADER_BYTES = 44;
const EXPECTED_RATE = 48000;
const EXPECTED_OSR = 32;
const MAX_METADATA_BYTES = 1024 * 1024;
const VALIDATION_CHUNK = 1024 * 1024;
const R = 32;
const D = 16;
const M1 = 112;
const H1_LEN = 225;
const M2 = 80;
const H2_LEN = 161;

let wasm = null;
let filterPointers = null;
let fileRef = null;
let info = null;
let activeGeneration = 0;
let taskChain = Promise.resolve();

function send(message, transfer = []) {
  self.postMessage(message, transfer);
}

function ascii(bytes, offset, length) {
  let value = '';
  for (let i = 0; i < length; i++) value += String.fromCharCode(bytes[offset + i]);
  return value;
}

function wasmAlloc(length) {
  const ptr = wasm.bds_alloc(length);
  if (!ptr && length) throw new Error('Alokasi memori WASM gagal.');
  return ptr;
}

function wasmFree(ptr, length) {
  if (ptr && length) wasm.bds_dealloc(ptr, length);
}

async function loadWasm() {
  if (wasm) return wasm;
  const url = new URL('./bds_decoder.wasm', self.location.href);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`WASM tidak dapat dimuat (${response.status}).`);
  const bytes = await response.arrayBuffer();
  const result = await WebAssembly.instantiate(bytes, {});
  wasm = result.instance.exports;
  for (const name of ['memory', 'bds_alloc', 'bds_dealloc', 'bds_crc32_update', 'bds_crc32_finish', 'bds_decode_chunk']) {
    if (!(name in wasm)) throw new Error(`Ekspor WASM '${name}' tidak ditemukan.`);
  }
  installReferenceFilters();
  return wasm;
}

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

function installReferenceFilters() {
  if (filterPointers) return;
  const h1 = lowpass(H1_LEN, 0.5 / D);
  const h2 = lowpass(H2_LEN, 0.25);
  const h1Bytes = h1.length * Float64Array.BYTES_PER_ELEMENT;
  const h2Bytes = h2.length * Float64Array.BYTES_PER_ELEMENT;
  const h1Ptr = wasmAlloc(h1Bytes);
  const h2Ptr = wasmAlloc(h2Bytes);
  const memory = wasm.memory.buffer;
  new Float64Array(memory, h1Ptr, h1.length).set(h1);
  new Float64Array(memory, h2Ptr, h2.length).set(h2);
  // Keep these two small allocations alive for the lifetime of this Worker.
  filterPointers = { h1Ptr, h1Len: h1.length, h2Ptr, h2Len: h2.length };
}

function validateMetadata(meta, osr) {
  if (!meta || meta.codec !== 'BDS' || !['5.2-prototype', '5.3-refinement'].includes(meta.codec_version)) {
    throw new Error('Identitas/versi codec tidak didukung oleh decoder v0.1.');
  }
  if (meta.osr !== osr || meta.symbol_order !== 'frame-channel-phase' ||
      meta.packing !== '5 ternary symbols per byte, big-endian radix-3 digits' ||
      meta.padding_symbol !== 0) {
    throw new Error('Metadata packing atau urutan simbol tidak cocok.');
  }
  const mapping = meta.symbol_mapping;
  if (!mapping || mapping['0'] !== -1 || mapping['1'] !== 0 || mapping['2'] !== 1) {
    throw new Error('Pemetaan ternary tidak valid.');
  }
  const gain = Number(meta.input_gain);
  if (!Number.isFinite(gain) || gain <= 0 || gain > 1) throw new Error('Input gain tidak valid.');
  return gain;
}

async function updateCrc(state, bytes) {
  const ptr = wasmAlloc(bytes.byteLength);
  try {
    new Uint8Array(wasm.memory.buffer, ptr, bytes.byteLength).set(bytes);
    return wasm.bds_crc32_update(state, ptr, bytes.byteLength) >>> 0;
  } finally {
    wasmFree(ptr, bytes.byteLength);
  }
}

async function validateFile(file, generation) {
  await loadWasm();
  if (file.size < HEADER_BYTES) throw new Error('Header BDS terpotong.');
  const header = new Uint8Array(await file.slice(0, HEADER_BYTES).arrayBuffer());
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  if (ascii(header, 0, 4) !== 'BDS1') throw new Error('Magic number bukan BDS1.');

  const version = view.getUint16(4, true);
  const headerSize = view.getUint16(6, true);
  const rate = view.getUint32(8, true);
  const bits = view.getUint8(12);
  const channels = view.getUint8(13);
  const osr = view.getUint16(14, true);
  const reserved = view.getUint32(16, true);
  const framesBig = view.getBigUint64(20, true);
  const payloadBig = view.getBigUint64(28, true);
  const storedCrc = view.getUint32(36, true);
  const metadataSize = view.getUint32(40, true);

  if (version !== 1 || headerSize !== HEADER_BYTES || rate !== EXPECTED_RATE ||
      ![16, 24].includes(bits) || channels !== 2 || osr !== EXPECTED_OSR || reserved !== 0) {
    throw new Error('Parameter header BDS tidak didukung.');
  }
  if (!metadataSize || metadataSize > MAX_METADATA_BYTES) throw new Error('Ukuran metadata tidak valid.');
  if (framesBig > BigInt(Number.MAX_SAFE_INTEGER) || payloadBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('Ukuran frame/payload melewati batas integer aman browser.');
  }
  const frames = Number(framesBig);
  const payloadSize = Number(payloadBig);
  if (!Number.isSafeInteger(frames) || frames <= 0 || !Number.isSafeInteger(payloadSize) || payloadSize <= 0 || payloadSize > 0xffffffff) {
    throw new Error('Ukuran frame/payload tidak didukung oleh memori WASM32.');
  }
  if (HEADER_BYTES + metadataSize + payloadSize !== file.size) throw new Error('Ukuran file tidak cocok dengan header.');

  const metadataBytes = new Uint8Array(await file.slice(HEADER_BYTES, HEADER_BYTES + metadataSize).arrayBuffer());
  let metadata;
  try {
    metadata = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(metadataBytes));
  } catch {
    throw new Error('Metadata JSON UTF-8 tidak valid.');
  }
  const gain = validateMetadata(metadata, osr);
  const symbolCount = frames * channels * osr;
  const expectedPayload = Math.ceil(symbolCount / 5);
  if (!Number.isSafeInteger(symbolCount) || expectedPayload !== payloadSize) {
    throw new Error('Ukuran payload tidak cocok dengan jumlah simbol.');
  }
  if (frames * channels * osr > 0xffffffff) throw new Error('Jumlah simbol melebihi indeks WASM32.');

  const payloadOffset = HEADER_BYTES + metadataSize;
  let crcState = 0xffffffff;
  let done = 0;
  while (done < payloadSize) {
    if (generation !== activeGeneration) throw new Error('Validasi dibatalkan.');
    const length = Math.min(VALIDATION_CHUNK, payloadSize - done);
    const bytes = new Uint8Array(await file.slice(payloadOffset + done, payloadOffset + done + length).arrayBuffer());
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] > 242) throw new Error(`Byte Radix-3 tidak valid pada offset payload ${done + i}.`);
    }
    crcState = await updateCrc(crcState, bytes);
    done += bytes.length;
    send({ type: 'validation', generation, progress: done / payloadSize * 100 });
  }
  const computedCrc = wasm.bds_crc32_finish(crcState) >>> 0;
  if (computedCrc !== storedCrc) throw new Error('CRC32 payload gagal. File mungkin rusak.');

  const padCount = payloadSize * 5 - symbolCount;
  if (padCount) {
    const last = new Uint8Array(await file.slice(payloadOffset + payloadSize - 1, payloadOffset + payloadSize).arrayBuffer())[0];
    const weights = [81, 27, 9, 3, 1];
    for (let idx = symbolCount; idx < payloadSize * 5; idx++) {
      const digit = Math.floor(last / weights[idx % 5]) % 3;
      if (digit !== 1) throw new Error('Simbol padding tidak valid.');
    }
  }

  return {
    version, rate, bits, channels, osr, frames, payloadSize, payloadOffset,
    metadata, gain, storedCrc, symbolCount, duration: frames / rate
  };
}

async function decodeChunk(start, count, generation) {
  const endFrame = start + count;
  const midStart = Math.max(0, start * 2 - M2);
  const midEnd = Math.min((endFrame - 1) * 2 + M2, info.frames * 2 - 1);
  const minT = Math.max(0, midStart * D - M1);
  const maxT = Math.min(info.frames * R - 1, midEnd * D - M1 + H1_LEN - 1);
  const firstFrame = Math.floor(minT / R);
  const lastFrame = Math.floor(maxT / R);
  const symbolStart = firstFrame * 2 * R;
  const symbolEnd = (lastFrame + 1) * 2 * R;
  const byteStart = Math.floor(symbolStart / 5);
  const byteEnd = Math.floor((symbolEnd + 4) / 5);
  const raw = new Uint8Array(await fileRef.slice(info.payloadOffset + byteStart, info.payloadOffset + byteEnd).arrayBuffer());
  if (generation !== activeGeneration) return null;

  const outBytes = count * 2 * Float32Array.BYTES_PER_ELEMENT;
  const rawPtr = wasmAlloc(raw.byteLength);
  const outPtr = wasmAlloc(outBytes);
  try {
    const memory = new Uint8Array(wasm.memory.buffer);
    memory.set(raw, rawPtr);
    const status = wasm.bds_decode_chunk(
      rawPtr, raw.byteLength, byteStart, info.frames, start, count, info.gain,
      filterPointers.h1Ptr, filterPointers.h1Len, filterPointers.h2Ptr, filterPointers.h2Len,
      outPtr, count * 2
    );
    if (status !== 0) throw new Error(`WASM decoder gagal (kode ${status}).`);
    // Copy out of WASM memory before releasing/reusing the allocation.
    const pcm = new Float32Array(wasm.memory.buffer, outPtr, count * 2).slice();
    return pcm;
  } finally {
    wasmFree(rawPtr, raw.byteLength);
    wasmFree(outPtr, outBytes);
  }
}

self.onmessage = (event) => {
  const message = event.data || {};
  if (message.type === 'generation') {
    activeGeneration = message.generation;
    return;
  }
  if (message.type === 'init') {
    fileRef = message.file;
    info = null;
    activeGeneration = message.generation;
    taskChain = taskChain.then(async () => {
      try {
        const parsed = await validateFile(fileRef, message.generation);
        if (message.generation !== activeGeneration) return;
        info = parsed;
        send({
          type: 'ready', generation: message.generation,
          info: {
            frames: parsed.frames, rate: parsed.rate, bits: parsed.bits,
            duration: parsed.duration, codecVersion: parsed.metadata.codec_version,
            payloadSize: parsed.payloadSize, crc32: parsed.storedCrc
          }
        });
      } catch (error) {
        if (message.generation === activeGeneration) send({ type: 'error', generation: message.generation, message: error.message || String(error) });
      }
    });
    return;
  }
  if (message.type === 'decode') {
    const job = message;
    taskChain = taskChain.then(async () => {
      if (job.generation !== activeGeneration || !info) return;
      try {
        const pcm = await decodeChunk(job.start, job.count, job.generation);
        if (!pcm || job.generation !== activeGeneration) return;
        send({ type: 'chunk', generation: job.generation, start: job.start, frames: job.count, pcm }, [pcm.buffer]);
      } catch (error) {
        if (job.generation === activeGeneration) send({ type: 'error', generation: job.generation, message: error.message || String(error) });
      }
    });
  }
};
