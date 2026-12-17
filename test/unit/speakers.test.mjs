import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CAPTION_LAG_MS, nameVoiceLines, speakerFor } from '../../lib/speakers.js';

const T = 1_000_000;
const lag = CAPTION_LAG_MS;
// A caption shown `lag` after the words, for the words said from..to.
const caption = (speaker, from, to, extra = {}) => ({ speaker, startedAt: T + from + lag, updatedAt: T + to + lag, ...extra });
const piece = (from, to) => ({ startedAt: T + from, endedAt: T + to });

test('the person whose captions cover the piece gets the line', () => {
  const captions = [caption('Anna Weber', 0, 4000), caption('Ben Ott', 5000, 8000)];
  assert.equal(speakerFor(piece(100, 3900), captions), 'Anna Weber');
  assert.equal(speakerFor(piece(5200, 7800), captions), 'Ben Ott');
});

test('when two people talk in one piece, the one who talked longer wins', () => {
  const captions = [caption('Anna Weber', 0, 1000), caption('Ben Ott', 1000, 4000)];
  assert.equal(speakerFor(piece(0, 4000), captions), 'Ben Ott');
});

test('no name when captions hardly touch the piece, are mine, or are missing', () => {
  assert.equal(speakerFor(piece(0, 10_000), [caption('Anna Weber', 9500, 10_000)]), '');
  assert.equal(speakerFor(piece(0, 4000), [caption('Me', 0, 4000, { mine: true })]), '');
  assert.equal(speakerFor(piece(0, 4000), []), '');
  assert.equal(speakerFor({ startedAt: T }, [caption('Anna Weber', 0, 4000)]), '');
});

test('caption times are moved back by the caption lag', () => {
  // Without the lag, this caption (shown 1.2 s later) would miss the piece.
  const late = [{ speaker: 'Anna Weber', startedAt: T + 3000 + lag, updatedAt: T + 3000 + lag }];
  assert.equal(speakerFor(piece(2800, 3800), late), 'Anna Weber');
});

test('nameVoiceLines names meeting lines and leaves mic lines alone', () => {
  const lines = [
    { id: 'v1', speaker: 'Meeting', mine: false, ...piece(0, 3000) },
    { id: 'v2', speaker: 'Me', mine: true, ...piece(0, 3000) },
    { id: 'v3', speaker: 'Meeting', mine: false, ...piece(20_000, 22_000) },
  ];
  const named = nameVoiceLines(lines, [caption('Anna Weber', 0, 3000)]);
  assert.deepEqual(
    named.map((l) => l.speaker),
    ['Anna Weber', 'Me', 'Meeting'],
  );
  assert.equal(lines[0].speaker, 'Meeting', 'the original lines are not changed');
});
