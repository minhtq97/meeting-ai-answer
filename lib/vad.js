// Voice activity detection: cuts a live audio stream into pieces of speech.
//
// A piece starts when the sound is clearly louder than the background noise
// for a short time, and ends at a pause (silenceMs). A little audio before
// the start is kept, so the first syllable is not lost.
//
// Long turns are split so text comes back sooner, but never in the middle of
// a word, because a cut word is often heard in the wrong language:
//   - after softMs, the next short pause (breathMs, a breath between
//     sentences) ends the piece;
//   - at maxMs, the piece is cut at its quietest moment in the last part,
//     and the rest starts the next piece.
// Pieces that hold almost no speech are dropped: speech models tend to
// invent text ("Vielen Dank fürs Zuschauen") for noise.
//
// With frame times (seconds on the audio clock), the segmenter also keeps a
// short history of loudness, and each piece carries its frames' loudness.
// The echo check compares the microphone with the meeting audio that way.

import { concat, rms } from './wav.js';

export const VAD_DEFAULTS = Object.freeze({
  startMs: 120, // this much loud sound starts a piece
  silenceMs: 650, // a pause this long ends it
  softMs: 8_000, // after this, a shorter pause is enough
  breathMs: 250, // that shorter pause
  maxMs: 15_000, // a piece never gets longer than this
  minSpeechMs: 350, // shorter pieces are dropped
  prerollMs: 300, // audio kept from before the start
  minThreshold: 0.006, // never treat sound quieter than this as speech
  noiseFactor: 2.5, // speech is this many times louder than the noise floor
});

const HISTORY_S = 60;

export class Segmenter {
  constructor({ rate, onChunk, now = () => Date.now(), ...options }) {
    this.rate = rate;
    this.onChunk = onChunk;
    this.now = now;
    this.o = { ...VAD_DEFAULTS, ...options };
    this.noise = 0;
    this.history = []; // { time, ms, level, voiced } of the last HISTORY_S seconds
    this.reset();
  }

  reset() {
    this.speaking = false;
    this.frames = []; // { data, ms, level, voiced }
    this.preroll = [];
    this.prerollMs = 0;
    this.loudMs = 0;
    this.silentMs = 0;
    this.lengthMs = 0;
    this.startedAt = 0;
  }

  threshold() {
    return Math.max(this.o.minThreshold, this.noise * this.o.noiseFactor);
  }

  push(data, time) {
    const ms = (data.length / this.rate) * 1000;
    const level = rms(data);
    const voiced = level > this.threshold();
    const frame = { data, ms, level, voiced, time };
    if (time !== undefined) {
      this.history.push({ time, ms, level, voiced });
      while (this.history.length && time - this.history[0].time > HISTORY_S) this.history.shift();
    }
    if (!this.speaking) {
      // The noise floor follows the background (fast down, slow up). It
      // learns only from quiet frames, or the first word would become "noise".
      if (!voiced) {
        if (!this.noise) this.noise = level;
        else this.noise = level < this.noise ? this.noise * 0.9 + level * 0.1 : this.noise * 0.995 + level * 0.005;
      }
      this.preroll.push(frame);
      this.prerollMs += ms;
      while (this.preroll.length > 1 && this.prerollMs - this.preroll[0].ms >= this.o.prerollMs) {
        this.prerollMs -= this.preroll.shift().ms;
      }
      this.loudMs = voiced ? this.loudMs + ms : 0;
      if (this.loudMs >= this.o.startMs) {
        this.speaking = true;
        this.frames = this.preroll;
        this.lengthMs = this.prerollMs;
        this.silentMs = 0;
        this.startedAt = this.now() - this.prerollMs;
        this.preroll = [];
        this.prerollMs = 0;
      }
      return;
    }
    this.frames.push(frame);
    this.lengthMs += ms;
    this.silentMs = voiced ? 0 : this.silentMs + ms;
    if (this.silentMs >= this.o.silenceMs) this.flush();
    else if (this.lengthMs >= this.o.softMs && this.silentMs >= this.o.breathMs) this.flush({ keepGoing: true });
    else if (this.lengthMs >= this.o.maxMs) this.splitAtQuietest();
  }

  // Cuts at the quietest moment in the last 40% of the piece. The audio after
  // the cut starts the next piece.
  splitAtQuietest() {
    const { frames } = this;
    const from = Math.floor(frames.length * 0.6);
    let best = frames.length - 1;
    let bestLevel = Infinity;
    for (let i = Math.max(1, from); i < frames.length - 1; i += 1) {
      // A short average, so one quiet sample inside a word does not win.
      const level = (frames[i - 1].level + frames[i].level * 2 + frames[i + 1].level) / 4;
      if (level < bestLevel) {
        bestLevel = level;
        best = i;
      }
    }
    const head = frames.slice(0, best + 1);
    const tail = frames.slice(best + 1);
    const headMs = head.reduce((n, f) => n + f.ms, 0);
    const startedAt = this.startedAt;
    this.frames = tail;
    this.lengthMs -= headMs;
    this.startedAt = startedAt + headMs;
    this.emit(head, startedAt);
  }

  // Ends the current piece. With keepGoing, the speaker is still talking, so
  // the next piece starts at once.
  flush({ keepGoing = false } = {}) {
    if (!this.speaking) return;
    const { frames, startedAt, lengthMs } = this;
    this.reset();
    if (keepGoing) {
      this.speaking = true;
      this.startedAt = startedAt + lengthMs;
    }
    this.emit(frames, startedAt);
  }

  emit(frames, startedAt) {
    const speechMs = frames.reduce((n, f) => n + (f.voiced ? f.ms : 0), 0);
    if (speechMs < this.o.minSpeechMs) return;
    const durationMs = frames.reduce((n, f) => n + f.ms, 0);
    this.onChunk({
      samples: concat(frames.map((f) => f.data)),
      rate: this.rate,
      startedAt,
      durationMs,
      speechMs,
      frames: frames.map(({ time, ms, level, voiced }) => ({ time, ms, level, voiced })),
    });
  }
}
