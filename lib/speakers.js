// Who said a voice-mode line. The speech model hears the words but not the
// names; Meet and Teams captions know the names (even when mixed German and
// English garbles their text). So each piece of meeting audio gets the name
// of the person whose captions cover most of its time.
//
//   audio piece   |------- 10:02:03 .. 10:02:07 -------|
//   captions      Anna |=========|  Ben |====|
//   result        Anna (most of the time)
//
// Captions show up a little after the words are said, so caption times are
// moved back by CAPTION_LAG_MS before comparing.

export const CAPTION_LAG_MS = 1200;
// A name is given only when that person's captions cover this share of the
// piece; otherwise the line stays "Meeting".
export const MIN_SHARE = 0.2;

// piece: { startedAt, endedAt } in ms. captions: reader segments
// { speaker, mine, startedAt, updatedAt }. Returns a name or ''.
export function speakerFor(piece, captions, { lagMs = CAPTION_LAG_MS, minShare = MIN_SHARE } = {}) {
  const start = piece?.startedAt;
  const end = piece?.endedAt;
  if (!start || !end || end <= start || !captions?.length) return '';
  const time = new Map();
  for (const caption of captions) {
    // Meet and Teams do not play your own voice back, so the meeting audio
    // never holds your lines.
    if (caption.mine || !caption.speaker || !caption.startedAt) continue;
    const from = caption.startedAt - lagMs;
    const to = Math.max(caption.updatedAt || caption.startedAt, caption.startedAt + 500) - lagMs;
    const overlap = Math.min(end, to) - Math.max(start, from);
    if (overlap > 0) time.set(caption.speaker, (time.get(caption.speaker) || 0) + overlap);
  }
  let best = '';
  let bestTime = 0;
  for (const [name, ms] of time) {
    if (ms > bestTime) {
      best = name;
      bestTime = ms;
    }
  }
  return bestTime / (end - start) >= minShare ? best : '';
}

// Voice lines with names. Mic lines are yours and stay as they are.
export function nameVoiceLines(lines, captions, options) {
  return lines.map((line) => {
    if (line.mine) return line;
    const name = speakerFor(line, captions, options);
    return name ? { ...line, speaker: name } : line;
  });
}
