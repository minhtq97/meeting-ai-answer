// Runs on the audio thread. It copies the incoming audio (first channel, or
// the mix of both) and posts it to the panel in frames of about 40 ms, with
// the frame's start time on the audio clock. All sources of one AudioContext
// share that clock, so the meeting and the microphone can be compared.

const FRAME = 2048;

class PcmTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(FRAME);
    this.length = 0;
    this.time = 0;
  }

  process(inputs) {
    const channels = inputs[0];
    if (!channels?.length) return true;
    const size = channels[0].length;
    for (let i = 0; i < size; i += 1) {
      if (this.length === 0) this.time = currentTime + i / sampleRate;
      let sample = 0;
      for (const channel of channels) sample += channel[i];
      this.buffer[this.length] = sample / channels.length;
      this.length += 1;
      if (this.length === FRAME) {
        this.port.postMessage({ data: this.buffer, time: this.time });
        this.buffer = new Float32Array(FRAME);
        this.length = 0;
      }
    }
    return true;
  }
}

registerProcessor('pcm-tap', PcmTap);
