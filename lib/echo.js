// Echo check by sound, not by words. Without headphones the microphone hears
// the meeting from the speakers, a little later and quieter. The words it
// gives back can differ from the meeting's ("Interesting" -> "Interessant"),
// so comparing text is not enough. The loudness, though, rises and falls in
// step with the meeting audio: that is the echo.
//
// For each delay (lag) from 0 to maxLagMs, the mic's loudness over time is
// compared with the meeting's loudness `lag` earlier (Pearson correlation of
// log loudness). At the best lag:
//   overlap  share of the mic's loud frames where the meeting was loud too
//   corr     how closely the two loudness curves follow each other
// Echo = both are high. Your own voice while the meeting is quiet has a low
// overlap; your voice over someone else's has a low corr.

export const ECHO_DEFAULTS = Object.freeze({ maxLagMs: 600, overlap: 0.6, corr: 0.5 });

const log = (level) => Math.log(level + 1e-4);

// The history frame that holds `time` (seconds), or null.
export function frameAt(history, time) {
  let lo = 0;
  let hi = history.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const f = history[mid];
    if (time < f.time) hi = mid - 1;
    else if (time >= f.time + f.ms / 1000) lo = mid + 1;
    else return f;
  }
  return null;
}

function pearson(xs, ys) {
  const n = xs.length;
  if (n < 3) return 0;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i += 1) {
    mx += xs[i];
    my += ys[i];
  }
  mx /= n;
  my /= n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : 0;
}

export function echoCheck(micFrames, tabHistory, options = {}) {
  const o = { ...ECHO_DEFAULTS, ...options };
  const frames = (micFrames || []).filter((f) => f.time !== undefined);
  const voiced = frames.filter((f) => f.voiced);
  const none = { overlap: 0, corr: 0, lagMs: 0, echo: false };
  if (voiced.length < 3 || !tabHistory?.length) return none;
  const stepMs = frames[0].ms || 40;
  let best = none;
  for (let lagMs = 0; lagMs <= o.maxLagMs; lagMs += stepMs) {
    const xs = [];
    const ys = [];
    let both = 0;
    for (const f of frames) {
      // The middle of the mic frame, moved back by the lag.
      const tab = frameAt(tabHistory, f.time + f.ms / 2000 - lagMs / 1000);
      if (!tab) continue;
      xs.push(log(f.level));
      ys.push(log(tab.level));
      if (f.voiced && tab.voiced) both += 1;
    }
    const corr = pearson(xs, ys);
    const overlap = both / voiced.length;
    // The best lag is the one where the curves match best.
    if (corr > best.corr || best === none) best = { overlap, corr, lagMs, echo: false };
  }
  best.echo = best.overlap >= o.overlap && best.corr >= o.corr;
  return best;
}
