// Voice mode: listens to the meeting tab's audio (and, if wanted, your
// microphone), cuts it into pieces of speech, and sends each piece to the
// speech model of your provider. It makes transcript lines in the same shape
// as the caption reader, so answers, auto-answer and the meeting record work
// the same way.
//
// Why: Meet and Teams captions are set to one spoken language. When people
// mix German and English, the captions translate or garble the other
// language. A multilingual speech model keeps each word as it was said.
//
// Sources:
//   tab  the meeting's sound: other people. Played back, so you still hear it.
//   mic  your microphone: your own lines (never auto-answered).

import { echoCheck } from '../lib/echo.js';
import { Segmenter } from '../lib/vad.js';
import {
  SPEECH_MODELS,
  cleanTranscript,
  detectLanguages,
  isEcho,
  tooManyWords,
  transcribe,
  unsure,
} from '../lib/speech.js';
import { downsample, encodeWav } from '../lib/wav.js';

const MAX_PARALLEL = 2;
// The microphone hears the meeting from your speakers too. Two checks catch
// that echo:
//   1. by sound, before anything is sent: the mic's loudness follows the
//      meeting audio a little later (lib/echo.js). This catches echo the
//      model writes in other words ("Interesting" -> "Interessant").
//   2. by words, after: the meeting said the same words at the same time. To
//      know that, a mic line waits (at most ECHO_WAIT_MS) for the meeting
//      text of that time.
const ECHO_MARGIN_MS = 1500;
const ECHO_WAIT_MS = 8000;
const ECHO_KEEP_MS = 60_000;
// The microphone hears small room sounds (breath, keyboard, chair). Speech
// models turn those into words ("Interessant."), so the mic needs more and
// louder sound than the meeting audio before a piece starts.
const MIC_VAD = { startMs: 200, minSpeechMs: 600, noiseFactor: 3.5, minThreshold: 0.012 };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MAX_SEGMENTS = 400;
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

export function speechModelOf(settings) {
  const { provider } = settings;
  return settings.speechModels?.[provider] || SPEECH_MODELS[provider].defaultModel;
}

// onSegments(freshIds) runs when lines were added. onState({ active, busy,
// error, note }) runs when the status changes.
export function createVoice({ getSettings, onSegments, onState }) {
  let session = null;
  // One counter for all sessions, so line order stays right after a restart.
  let counter = 0;
  const segments = [];

  const status = { active: false, busy: 0, error: '', note: '', mic: false };
  const emit = (patch) => {
    Object.assign(status, patch);
    onState({ ...status });
  };

  async function micStream() {
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (err) {
      if (err.name === 'NotAllowedError') {
        // The side panel cannot show Chrome's permission prompt; a normal
        // extension tab can, and the answer is kept for the panel too.
        await chrome.tabs.create({ url: chrome.runtime.getURL('panel/mic.html') });
        emit({ note: 'Allow the microphone in the new tab, then press Listen again. Meeting audio works without it.' });
      } else {
        emit({ note: `Microphone not used: ${err.message}` });
      }
      return null;
    }
  }

  async function start({ tabId, title = '', mic = false }) {
    if (session) return;
    emit({ error: '', note: '' });
    let streamId;
    try {
      streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    } catch (err) {
      const notInvoked = /not been invoked|activeTab/i.test(err.message);
      emit({
        error: notInvoked
          ? 'Chrome needs one click on this tab first: go to the meeting tab and click the Meeting AI Answer icon ' +
            'in the toolbar (or press Alt+Shift+L there). Do it again after the page changes, for example after joining the call.'
          : `Chrome did not allow listening to this tab: ${err.message}`,
      });
      return;
    }
    const tabStream = await navigator.mediaDevices.getUserMedia({
      audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
      video: false,
    });
    const ctx = new AudioContext();
    await ctx.audioWorklet.addModule(chrome.runtime.getURL('panel/voice-worklet.js'));
    const mute = ctx.createGain();
    mute.gain.value = 0;
    mute.connect(ctx.destination);

    const startedAt = Date.now();
    session = {
      ctx,
      streams: [tabStream],
      tabId,
      title,
      prefix: `v${startedAt.toString(36)}-`,
      queue: [],
      running: 0,
      controller: new AbortController(),
      previous: { tab: '', mic: '' },
      tabJobs: new Set(), // meeting pieces not transcribed yet
      tabHeard: [], // { text, startedAt, endedAt } of recent meeting pieces
      segmenters: {},
    };

    const tap = (stream, source, { playBack, vad = {} }) => {
      const input = ctx.createMediaStreamSource(stream);
      // Capturing a tab mutes it; play it back so you still hear the meeting.
      if (playBack) input.connect(ctx.destination);
      const node = new AudioWorkletNode(ctx, 'pcm-tap');
      input.connect(node);
      node.connect(mute);
      const segmenter = new Segmenter({ rate: ctx.sampleRate, onChunk: (chunk) => enqueue(source, chunk), ...vad });
      session.segmenters[source] = segmenter;
      node.port.onmessage = (event) => segmenter.push(event.data.data, event.data.time);
      stream.getAudioTracks()[0]?.addEventListener('ended', () => {
        segmenter.flush();
        if (source === 'tab') stop('The meeting tab stopped sharing audio.');
      });
    };
    tap(tabStream, 'tab', { playBack: true });

    let micOn = false;
    if (mic) {
      const stream = await micStream();
      if (stream && session) {
        session.streams.push(stream);
        tap(stream, 'mic', { playBack: false, vad: MIC_VAD });
        micOn = true;
      }
    }
    emit({ active: true, busy: 0, mic: micOn });
  }

  function stop(reason = '') {
    if (!session) return;
    const old = session;
    session = null;
    old.controller.abort();
    old.streams.forEach((stream) => stream.getTracks().forEach((track) => track.stop()));
    old.ctx.close().catch(() => {});
    emit({ active: false, busy: 0, note: reason, mic: false });
  }

  function enqueue(source, chunk) {
    if (!session) return;
    if (source === 'mic' && soundsLikeEcho(chunk)) return;
    counter += 1;
    const job = { source, chunk, order: counter, session };
    if (source === 'tab') session.tabJobs.add(job);
    session.queue.push(job);
    pump();
  }

  // Both sources come from one AudioContext, so their frame times share a
  // clock, and the meeting's history already covers the mic piece.
  function soundsLikeEcho(chunk) {
    const history = session.segmenters.tab?.history;
    const result = echoCheck(chunk.frames, history);
    if (result.echo) {
      console.debug('[Meeting AI Answer] mic piece dropped as echo', result);
    }
    return result.echo;
  }

  function pump() {
    if (!session) return;
    while (session.running < MAX_PARALLEL && session.queue.length) {
      const job = session.queue.shift();
      session.running += 1;
      emit({ busy: session.running + session.queue.length });
      run(job).finally(() => {
        job.session.tabJobs.delete(job);
        job.session.running -= 1;
        if (session === job.session) {
          emit({ busy: session.running + session.queue.length });
          pump();
        }
      });
    }
  }

  async function run({ source, chunk, order, session: owner }) {
    const settings = getSettings();
    const { provider } = settings;
    const wav = encodeWav(downsample(chunk.samples, chunk.rate));
    let result;
    try {
      result = await transcribe({
        provider,
        apiKey: settings.keys[provider],
        model: speechModelOf(settings),
        wav,
        languages: settings.speechLanguages,
        terms: settings.speechTerms,
        context: settings.context,
        previous: owner.previous[source],
        signal: owner.controller.signal,
      });
    } catch (err) {
      if (owner.controller.signal.aborted) return;
      emit({ error: err.message });
      // A bad key or model fails every piece: stop instead of paying for nothing.
      if (err.status === 401 || err.status === 403 || err.status === 404 || err.code === 'no_key') stop();
      return;
    }
    if (session !== owner) return;
    const text = cleanTranscript(result.text, result.prompt);
    const endedAt = chunk.startedAt + chunk.durationMs;
    if (source === 'tab') {
      // Kept even when the line is dropped: the mic may have heard it too.
      const heard = text || result.text;
      if (heard) owner.tabHeard.push({ text: heard, startedAt: chunk.startedAt, endedAt });
      owner.tabHeard = owner.tabHeard.filter((t) => Date.now() - t.endedAt < ECHO_KEEP_MS);
    }
    if (!text || tooManyWords(text, chunk.durationMs) || unsure(text, result.confidence)) return;
    // A mic line is checked for echo without holding a request slot, so the
    // meeting pieces it waits for can still be sent.
    if (source === 'mic') settleMic({ text, chunk, order, owner, settings, endedAt });
    else addLine({ source, text, chunk, order, owner, settings });
  }

  async function settleMic({ text, chunk, order, owner, settings, endedAt }) {
    const from = chunk.startedAt - ECHO_MARGIN_MS;
    const to = endedAt + ECHO_MARGIN_MS;
    const overlaps = (start, end) => start < to && end > from;
    const meetingPending = () => {
      const open = owner.segmenters.tab;
      if (open?.speaking && open.startedAt < to) return true;
      return [...owner.tabJobs].some((job) => overlaps(job.chunk.startedAt, job.chunk.startedAt + job.chunk.durationMs));
    };
    const until = Date.now() + ECHO_WAIT_MS;
    while (meetingPending() && Date.now() < until && session === owner) await sleep(200);
    if (session !== owner) return;
    if (owner.tabHeard.some((t) => overlaps(t.startedAt, t.endedAt) && isEcho(text, t.text))) return;
    addLine({ source: 'mic', text, chunk, order, owner, settings });
  }

  function addLine({ source, text, chunk, order, owner, settings }) {
    if (session !== owner) return;
    owner.previous[source] = `${owner.previous[source]} ${text}`.slice(-400);
    const mine = source === 'mic';
    const segment = {
      id: `${owner.prefix}${order}`,
      order,
      speaker: mine ? settings.myName || 'Me' : 'Meeting',
      source, // 'tab' or 'mic': the panel marks mic lines
      text,
      mine,
      final: true,
      lang: detectLanguages(text),
      time: clock(chunk.startedAt),
      startedAt: chunk.startedAt,
      endedAt: chunk.startedAt + chunk.durationMs, // to match caption names by time
      updatedAt: Date.now(),
    };
    // Pieces can come back out of order: keep the lines in spoken order.
    const at = segments.findIndex((s) => s.order > order);
    if (at === -1) segments.push(segment);
    else segments.splice(at, 0, segment);
    if (segments.length > MAX_SEGMENTS) segments.splice(0, segments.length - MAX_SEGMENTS);
    emit({ error: '' });
    onSegments(mine ? [] : [segment.id]);
  }

  return {
    start,
    stop,
    segments,
    get active() {
      return Boolean(session);
    },
    get tabId() {
      return session?.tabId ?? null;
    },
    get title() {
      return session?.title ?? '';
    },
  };
}
