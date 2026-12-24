class BdsPcmQueueProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.blocks = [];
    this.queuedFrames = 0;
    this.playedFrames = 0;
    this.totalFrames = 0;
    this.paused = true;
    this.reportFrames = 0;
    this.underruns = 0;
    this.endedSent = false;

    this.port.onmessage = ({ data }) => {
      if (!data) return;
      if (data.type === 'configure') {
        this.blocks.length = 0;
        this.queuedFrames = 0;
        this.playedFrames = data.frame || 0;
        this.totalFrames = data.totalFrames || 0;
        this.paused = true;
        this.endedSent = false;
        this.reportFrames = 0;
        this.underruns = 0;
        this.port.postMessage(this.statusMessage());
      } else if (data.type === 'chunk') {
        this.blocks.push({ pcm: data.pcm, frames: data.frames, offset: 0 });
        this.queuedFrames += data.frames;
      } else if (data.type === 'play') {
        this.paused = false;
      } else if (data.type === 'pause') {
        this.paused = true;
        this.port.postMessage(this.statusMessage());
      } else if (data.type === 'flush') {
        this.blocks.length = 0;
        this.queuedFrames = 0;
        this.playedFrames = data.frame || 0;
        this.totalFrames = data.totalFrames || this.totalFrames;
        this.paused = true;
        this.endedSent = false;
        this.reportFrames = 0;
        this.port.postMessage(this.statusMessage());
      }
    };
  }

  statusMessage() {
    return {
      type: 'status',
      playedFrames: this.playedFrames,
      queuedFrames: this.queuedFrames,
      underruns: this.underruns
    };
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    const left = output[0];
    const right = output[1] || output[0];
    left.fill(0);
    if (right !== left) right.fill(0);

    if (!this.paused) {
      let destination = 0;
      while (destination < left.length && this.blocks.length) {
        const block = this.blocks[0];
        const count = Math.min(left.length - destination, block.frames - block.offset);
        const source = block.offset * 2;
        for (let i = 0; i < count; i++) {
          left[destination + i] = block.pcm[source + i * 2];
          right[destination + i] = block.pcm[source + i * 2 + 1];
        }
        block.offset += count;
        destination += count;
        this.queuedFrames -= count;
        this.playedFrames += count;
        if (block.offset >= block.frames) this.blocks.shift();
      }
      if (destination < left.length && this.playedFrames < this.totalFrames) this.underruns++;
      this.reportFrames += left.length;
      if (this.reportFrames >= 12000) {
        this.reportFrames = 0;
        this.port.postMessage(this.statusMessage());
      }
      if (this.playedFrames >= this.totalFrames && !this.endedSent) {
        this.endedSent = true;
        this.paused = true;
        this.port.postMessage({ ...this.statusMessage(), type: 'ended' });
      }
    }
    return true;
  }
}

registerProcessor('bds-pcm-queue', BdsPcmQueueProcessor);
