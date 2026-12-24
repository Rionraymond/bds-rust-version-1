'use strict';

const RATE = 48000;
const CHUNK_FRAMES = 8192;
const TARGET_BUFFER_FRAMES = RATE * 6;
const PREBUFFER_FRAMES = RATE * 2;
const MAX_IN_FLIGHT_CHUNKS = 4;

const $ = (id) => document.getElementById(id);
const fileInput = $('bdsFile');
const loadButton = $('loadButton');
const playButton = $('playButton');
const stopButton = $('stopButton');
const seekInput = $('seek');
const volumeInput = $('volume');
const engineStatus = $('engineStatus');
const result = $('result');

let context = null;
let audioNode = null;
let audioPort = null;
let gainNode = null;
let worker = null;
let selectedFile = null;
let info = null;
let generation = 0;
let nextFrame = 0;
let queuedFrames = 0;
let inFlightFrames = 0;
let inFlightChunks = 0;
let playedFrame = 0;
let underruns = 0;
let loading = false;
let playing = false;
let playRequested = false;
let started = false;
let decodeDone = false;
let audioMode = 'belum disiapkan';

function setStatus(message) { engineStatus.textContent = message; }
function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const minutes = Math.floor(seconds / 60);
  const remainder = Math.floor(seconds % 60);
  return `${minutes}:${String(remainder).padStart(2, '0')}`;
}
function updateUi() {
  const duration = info ? info.frames / RATE : 0;
  const current = info ? Math.min(duration, playedFrame / RATE) : 0;
  $('currentTime').textContent = formatTime(current);
  $('duration').textContent = formatTime(duration);
  $('seek').value = duration ? String(Math.round(current / duration * 1000)) : '0';
  $('seek').disabled = !info;
  playButton.disabled = !info || loading;
  stopButton.disabled = !info;
  playButton.textContent = playing ? 'Pause' : (playRequested && !started ? 'Menyiapkan…' : 'Play');
  $('bufferValue').textContent = `${(queuedFrames / RATE).toFixed(1)} dtk / 6,0 dtk`;
  $('bufferFill').style.width = `${Math.min(100, queuedFrames / TARGET_BUFFER_FRAMES * 100)}%`;
  $('underrunValue').textContent = String(underruns);
  $('volumeValue').textContent = `${Math.round(Number(volumeInput.value) * 100)}%`;
}
function resetQueueState(frame = 0) {
  nextFrame = frame;
  queuedFrames = 0;
  inFlightFrames = 0;
  inFlightChunks = 0;
  playedFrame = frame;
  decodeDone = !info || frame >= info.frames;
}
function sendAudio(message, transfer = []) {
  if (!audioPort) return;
  audioPort.postMessage(message, transfer);
}

function makeScriptProcessorFallback() {
  const node = context.createScriptProcessor(1024, 0, 2);
  const state = { blocks: [], queued: 0, played: 0, total: 0, paused: true, report: 0, underruns: 0, endedSent: false };
  const port = {
    onmessage: null,
    postMessage(message) {
      if (message.type === 'configure') {
        state.blocks.length = 0; state.queued = 0; state.played = message.frame || 0;
        state.total = message.totalFrames || 0; state.paused = true; state.report = 0; state.underruns = 0; state.endedSent = false;
      } else if (message.type === 'chunk') {
        state.blocks.push({ pcm: message.pcm, frames: message.frames, offset: 0 }); state.queued += message.frames;
      } else if (message.type === 'play') state.paused = false;
      else if (message.type === 'pause') state.paused = true;
      else if (message.type === 'flush') {
        state.blocks.length = 0; state.queued = 0; state.played = message.frame || 0;
        state.total = message.totalFrames || state.total; state.paused = true; state.report = 0; state.endedSent = false;
      }
    }
  };
  node.onaudioprocess = (event) => {
    const left = event.outputBuffer.getChannelData(0);
    const right = event.outputBuffer.getChannelData(1);
    left.fill(0); right.fill(0);
    if (!state.paused) {
      let destination = 0;
      while (destination < left.length && state.blocks.length) {
        const block = state.blocks[0];
        const count = Math.min(left.length - destination, block.frames - block.offset);
        const source = block.offset * 2;
        for (let i = 0; i < count; i++) {
          left[destination + i] = block.pcm[source + i * 2];
          right[destination + i] = block.pcm[source + i * 2 + 1];
        }
        block.offset += count; destination += count; state.queued -= count; state.played += count;
        if (block.offset >= block.frames) state.blocks.shift();
      }
      if (destination < left.length && state.played < state.total) state.underruns++;
      state.report += left.length;
      if (state.report >= 12000) {
        state.report = 0;
        port.onmessage?.({ data: { type: 'status', playedFrames: state.played, queuedFrames: state.queued, underruns: state.underruns } });
      }
      if (state.played >= state.total && !state.endedSent) {
        state.endedSent = true; state.paused = true;
        port.onmessage?.({ data: { type: 'ended', playedFrames: state.played, queuedFrames: state.queued, underruns: state.underruns } });
      }
    }
  };
  return { node, port };
}

async function prepareAudio() {
  if (context && audioNode) return;
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) throw new Error('Browser tidak mendukung Web Audio API.');
  context = new AudioContextClass({ sampleRate: RATE, latencyHint: 'interactive' });
  if (context.sampleRate !== RATE) throw new Error(`AudioContext berjalan pada ${context.sampleRate} Hz, sedangkan file BDS ini 48000 Hz. Playback dihentikan agar konversi sample rate tidak tersembunyi.`);

  try {
    if (!context.audioWorklet || typeof AudioWorkletNode === 'undefined') throw new Error('AudioWorklet tidak tersedia.');
    await context.audioWorklet.addModule('./audio-worklet.js');
    audioNode = new AudioWorkletNode(context, 'bds-pcm-queue', {
      numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit'
    });
    audioPort = audioNode.port;
    audioMode = 'AudioWorklet';
  } catch (error) {
    const fallback = makeScriptProcessorFallback();
    audioNode = fallback.node;
    audioPort = fallback.port;
    audioMode = 'ScriptProcessor fallback';
    setStatus(`AudioWorklet tidak dapat dimuat; memakai fallback. Detail: ${error.message || error}`);
  }

  gainNode = context.createGain();
  gainNode.gain.value = Number(volumeInput.value);
  audioNode.connect(gainNode);
  gainNode.connect(context.destination);
  audioPort.onmessage = (event) => handleAudioMessage(event.data);
}

function updateProgress(percent, label) {
  $('progressWrap').hidden = false;
  $('progressFill').style.width = `${Math.max(0, Math.min(100, percent))}%`;
  $('progressLabel').textContent = label;
}
function hideProgress() {
  $('progressWrap').hidden = true;
  $('progressFill').style.width = '0%';
}

function requestMore() {
  if (!worker || !info || loading) return;
  while (queuedFrames + inFlightFrames < TARGET_BUFFER_FRAMES &&
         inFlightChunks < MAX_IN_FLIGHT_CHUNKS && nextFrame < info.frames) {
    const count = Math.min(CHUNK_FRAMES, info.frames - nextFrame);
    const start = nextFrame;
    nextFrame += count;
    inFlightFrames += count;
    inFlightChunks++;
    worker.postMessage({ type: 'decode', generation, start, count });
  }
  if (nextFrame >= info.frames && inFlightChunks === 0) decodeDone = true;
  maybeStartPlayback();
}

function maybeStartPlayback() {
  if (!playRequested || playing || !audioPort || !info) return;
  if (queuedFrames >= PREBUFFER_FRAMES || (decodeDone && queuedFrames > 0)) {
    sendAudio({ type: 'play' });
    playing = true; started = true; playRequested = false;
    setStatus(`Memutar · ${audioMode} · decoder Rust/WASM`);
  } else {
    setStatus(`Mengisi buffer awal… ${(queuedFrames / RATE).toFixed(1)} detik tersedia.`);
  }
  updateUi();
}

function handleWorkerMessage(message) {
  if (!message || message.generation !== generation) return;
  if (message.type === 'validation') {
    updateProgress(5 + message.progress * 0.75, `Validasi CRC32 ${message.progress.toFixed(0)}%`);
    return;
  }
  if (message.type === 'ready') {
    info = message.info;
    loading = false;
    hideProgress();
    $('trackMeta').textContent = `${formatTime(info.duration)} · ${info.rate.toLocaleString('id-ID')} Hz · ${info.bits}-bit · Stereo · OSR 32× · CRC32 valid`;
    sendAudio({ type: 'configure', frame: 0, totalFrames: info.frames });
    resetQueueState(0);
    loadButton.disabled = false;
    updateUi();
    result.textContent = `Kontainer valid. Versi codec ${info.codecVersion}. Payload ${info.payloadSize.toLocaleString('id-ID')} byte. Decoder mulai mengisi buffer.`;
    requestMore();
    return;
  }
  if (message.type === 'chunk') {
    inFlightFrames = Math.max(0, inFlightFrames - message.frames);
    inFlightChunks = Math.max(0, inFlightChunks - 1);
    queuedFrames += message.frames;
    sendAudio({ type: 'chunk', pcm: message.pcm, frames: message.frames }, [message.pcm.buffer]);
    if (nextFrame >= info.frames && inFlightChunks === 0) decodeDone = true;
    updateUi();
    requestMore();
    return;
  }
  if (message.type === 'error') {
    loading = false; playing = false; playRequested = false; info = null;
    if (worker) worker.terminate();
    worker = null;
    sendAudio({ type: 'pause' });
    resetQueueState(0);
    loadButton.disabled = false;
    setStatus('Decoder gagal memproses file.');
    result.textContent = `GAGAL\n${message.message}`;
    updateUi();
  }
}

function handleAudioMessage(message) {
  if (!message) return;
  if (message.type === 'status') {
    playedFrame = message.playedFrames;
    queuedFrames = message.queuedFrames;
    underruns = message.underruns;
    updateUi();
    requestMore();
    if (underruns > 0) setStatus(`Playback berjalan; terdeteksi ${underruns} underrun sejak mulai.`);
    return;
  }
  if (message.type === 'ended') {
    playedFrame = message.playedFrames;
    queuedFrames = 0;
    playing = false;
    playRequested = false;
    started = true;
    updateUi();
    setStatus('Pemutaran selesai.');
    result.textContent = 'Selesai diputar.';
  }
}

function seekTo(frame, autoplay) {
  if (!info || !worker || !audioPort) return;
  const target = Math.max(0, Math.min(info.frames, Math.floor(frame)));
  generation++;
  worker.postMessage({ type: 'generation', generation });
  resetQueueState(target);
  playing = false;
  started = false;
  playRequested = Boolean(autoplay);
  sendAudio({ type: 'flush', frame: target, totalFrames: info.frames });
  updateUi();
  setStatus(autoplay ? 'Mencari posisi dan mengisi buffer…' : 'Posisi diperbarui; siap diputar.');
  requestMore();
}

fileInput.addEventListener('change', () => {
  selectedFile = fileInput.files?.[0] || null;
  if (!selectedFile) return;
  info = null; loading = false; playing = false; playRequested = false; started = false;
  generation++;
  if (worker) worker.terminate();
  worker = null;
  if (audioPort) sendAudio({ type: 'flush', frame: 0, totalFrames: 0 });
  resetQueueState(0);
  $('fileName').textContent = selectedFile.name;
  $('trackMeta').textContent = `${(selectedFile.size / 1048576).toFixed(2)} MiB · belum divalidasi`;
  result.textContent = 'File dipilih. Tekan “Muat & Putar” untuk memvalidasi kontainer, CRC32, dan memulai decoder.';
  setStatus('Menunggu file dimuat.');
  loadButton.disabled = false;
  updateUi();
});

loadButton.addEventListener('click', async () => {
  if (!selectedFile || loading) return;
  loading = true;
  playRequested = true;
  loadButton.disabled = true;
  result.textContent = 'Menyiapkan AudioContext dan decoder WASM…';
  updateProgress(0, 'Memulai…');
  setStatus('Memuat engine Rust/WASM…');
  try {
    await prepareAudio();
    await context.resume();
    if (worker) worker.terminate();
    worker = new Worker('./decoder-worker.js');
    generation++;
    worker.onmessage = (event) => handleWorkerMessage(event.data);
    worker.onerror = (event) => {
      loading = false; playing = false; playRequested = false; info = null; loadButton.disabled = false;
      setStatus('Worker decoder berhenti.');
      result.textContent = `Worker error: ${event.message || 'unknown error'}`;
      updateUi();
    };
    worker.postMessage({ type: 'init', generation, file: selectedFile });
  } catch (error) {
    loading = false;
    loadButton.disabled = false;
    hideProgress();
    setStatus('Engine tidak dapat dimulai.');
    result.textContent = `GAGAL MEMULAI\n${error.message || error}`;
    updateUi();
  }
});

playButton.addEventListener('click', async () => {
  if (!info || !audioPort) return;
  try {
    await context.resume();
    if (playing) {
      sendAudio({ type: 'pause' });
      playing = false; playRequested = false;
      setStatus('Dijeda · buffer dipertahankan.');
    } else if (playedFrame >= info.frames) {
      seekTo(0, true);
    } else if (started) {
      sendAudio({ type: 'play' });
      playing = true; playRequested = false;
      setStatus(`Melanjutkan playback · ${audioMode}.`);
    } else {
      playRequested = true;
      requestMore();
    }
    updateUi();
  } catch (error) {
    result.textContent = `Playback tidak dapat dimulai: ${error.message || error}`;
  }
});

stopButton.addEventListener('click', () => seekTo(0, false));
seekInput.addEventListener('input', () => {
  if (!info) return;
  const target = Number(seekInput.value) / 1000 * info.frames;
  $('currentTime').textContent = formatTime(target / RATE);
});
seekInput.addEventListener('change', () => {
  if (!info) return;
  const target = Math.round(Number(seekInput.value) / 1000 * info.frames);
  seekTo(target, playing || playRequested);
});
volumeInput.addEventListener('input', () => {
  const value = Number(volumeInput.value);
  if (context && gainNode) gainNode.gain.setTargetAtTime(value, context.currentTime, 0.015);
  updateUi();
});

updateUi();
