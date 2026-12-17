import assert from 'node:assert/strict';
import { test } from 'node:test';

import { echoCheck, frameAt } from '../../lib/echo.js';
import { Segmenter } from '../../lib/vad.js';

const MS = 40;
// Loudness like speech: syllables (loud) and short gaps (quiet).
function speech(seed, n) {
  let x = seed;
  const out = [];
  for (let i = 0; i < n; i += 1) {
    x = (x * 1103515245 + 12345) % 2 ** 31;
    // Each voice pauses at its own rhythm.
    out.push((i + seed) % (5 + (seed % 4)) === 0 ? 0.004 : 0.05 + (x / 2 ** 31) * 0.25);
  }
  return out;
}
const frames = (levels, start = 0, threshold = 0.02) =>
  levels.map((level, i) => ({ time: start + (i * MS) / 1000, ms: MS, level, voiced: level > threshold }));

test('frameAt finds the frame that holds a time', () => {
  const history = frames([0.1, 0.2, 0.3]);
  assert.equal(frameAt(history, 0.05).level, 0.2);
  assert.equal(frameAt(history, 0).level, 0.1);
  assert.equal(frameAt(history, 0.2), null);
  assert.equal(frameAt([], 0), null);
});

test('the meeting heard again through the speakers is echo', () => {
  const meeting = speech(7, 100);
  const tab = frames(meeting);
  // 80 ms later (2 frames) and 7 times quieter, plus room noise.
  const micLevels = meeting.map((_, i) => (meeting[i - 2] ?? 0.004) / 7 + 0.002);
  const result = echoCheck(frames(micLevels, 0, 0.005), tab);
  assert.equal(result.echo, true, JSON.stringify(result));
  assert.equal(result.lagMs, 80);
});

test('my voice while the meeting is quiet is not echo', () => {
  const tab = frames(new Array(100).fill(0.003));
  const result = echoCheck(frames(speech(3, 100)), tab);
  assert.equal(result.echo, false);
  assert.equal(result.overlap, 0);
});

test('my voice over someone else (headphones) is not echo', () => {
  const tab = frames(speech(11, 100));
  const result = echoCheck(frames(speech(42, 100)), tab);
  assert.ok(result.overlap > 0.6, 'both talk at once');
  assert.equal(result.echo, false, JSON.stringify(result));
});

test('no frame times or no meeting history: never echo', () => {
  assert.equal(echoCheck([{ ms: MS, level: 0.2, voiced: true }], frames(speech(1, 10))).echo, false);
  assert.equal(echoCheck(frames(speech(1, 10)), []).echo, false);
});

test('Segmenter keeps a loudness history and gives each piece its frames', () => {
  const rate = 16_000;
  const pieces = [];
  const seg = new Segmenter({ rate, onChunk: (c) => pieces.push(c) });
  const frame = (level) => Float32Array.from({ length: 640 }, (_, i) => (i % 2 ? level : -level));
  let t = 0;
  const push = (level, count) => {
    for (let i = 0; i < count; i += 1, t += 0.04) seg.push(frame(level), t);
  };
  push(0, 10);
  push(0.2, 25);
  push(0, 20);
  assert.equal(pieces.length, 1);
  assert.ok(pieces[0].frames.every((f) => typeof f.time === 'number' && 'level' in f && !('data' in f)));
  assert.equal(seg.history.length, 55);
  assert.ok(Math.abs(seg.history.at(-1).time - 2.16) < 1e-9);
});
