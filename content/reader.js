// Watches the meeting's live captions while a side panel is connected and
// turns them into transcript lines ("segments") that it streams to the panel.
//
// Captions change in place while someone speaks: words are added, the last
// words get corrected, and old captions may be fixed later. So the reader
// follows each caption element and keeps one open line per element. A line
// ends when
//   - a newer caption appears after it (and it did not just change), or
//   - its caption has not changed for FINAL_IDLE_MS, or leaves the page.
// Words that the same element shows after that start a new line, and an
// element that suddenly shows an unrelated caption (Teams reuses rows in its
// virtual list) starts a new line too.
//
// A finished line is "fresh" (worth an auto-answer) when it is not the
// user's own and it appeared or changed after the reader started.
(() => {
  const ns = globalThis.__meetingAnswer;
  if (!ns) return;
  if (ns.reader?.isAlive()) return;
  // An old copy whose extension context died (extension reloaded) stops here.
  ns.reader?.stop();

  const PORT_NAME = 'meeting-answer';
  const SCAN_GAP_MS = 250; // at most one scan per interval
  const TICK_MS = 400; // mutation events can be missed, so also scan on a timer
  const FINAL_IDLE_MS = 1200; // a caption that has not changed for this long is finished
  const SETTLE_MS = 1000; // captions already on screen when the reader starts are history
  const RELINK_MS = 10000; // a re-drawn caption element joins its old line within this time
  const MAX_SEGMENTS = 400;
  const MAX_SEND = 150;

  const ports = new Set();
  const options = { myName: '' };
  let observer = null;
  let tickTimer = 0;
  let scanTimer = 0;
  let lastScan = 0;
  let counter = 0;
  let blockStates = new WeakMap(); // caption element -> { el, segId, consumed, lastText }
  const segmentBlocks = new Map(); // segment id -> block state
  const segments = new Map();
  // rootSince: when the captions area was (re)built with earlier captions in it.
  const meeting = { key: null, info: null, client: null, captionsOn: false, startedAt: 0, root: null, rootSince: 0 };

  const isAlive = () => {
    try {
      return Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  };

  const currentAdapter = () => Object.values(ns.adapters).find((adapter) => adapter.matches(location)) || null;
  const isMine = (adapter, speaker) => Boolean(speaker) && (adapter.isSelf(speaker) || ns.sameName(speaker, options.myName));
  const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

  function reset(now) {
    segments.clear();
    segmentBlocks.clear();
    blockStates = new WeakMap();
    meeting.startedAt = now;
    meeting.root = null;
    meeting.rootSince = 0;
  }

  function newSegment(adapter, speaker, text, now, state) {
    counter += 1;
    const segment = {
      id: `s${counter}`,
      order: counter,
      speaker: speaker || '',
      text,
      mine: isMine(adapter, speaker),
      final: false,
      // Captions already on screen when the reader starts, or re-drawn with a
      // rebuilt captions area, are history.
      live: now - meeting.startedAt > SETTLE_MS && now - meeting.rootSince > SETTLE_MS,
      time: clock(now),
      startedAt: now,
      updatedAt: now,
    };
    segments.set(segment.id, segment);
    segmentBlocks.set(segment.id, state);
    state.segId = segment.id;
    return segment;
  }

  function endSegment(segment, fresh) {
    segment.final = true;
    const state = segmentBlocks.get(segment.id);
    if (state?.segId === segment.id) state.consumed = state.lastText;
    if (segment.live && !segment.mine && segment.text) fresh.push(segment.id);
  }

  // Meet sometimes re-draws a caption as a new element. If a new element
  // continues a recent line whose element is gone, it takes over that line
  // instead of starting a duplicate.
  function relink(block, text, now) {
    for (const segment of [...segments.values()].slice(-8).reverse()) {
      if (now - segment.updatedAt > RELINK_MS) continue;
      if (block.speaker && segment.speaker && block.speaker !== segment.speaker) continue;
      const state = segmentBlocks.get(segment.id);
      // Only a line whose element has left the page can be taken over.
      if (!state || state.el?.isConnected) continue;
      // The caption keeps growing, so compare with the start of what we saw last.
      const head = state.lastText.slice(0, 24);
      if (head && text.startsWith(head)) return state;
    }
    return null;
  }

  // Meet rebuilds the whole captions area when captions are toggled or the
  // network reconnects, and Teams re-mounts its list. Right after that, a
  // caption that matches a line we already have is that line, not a new one.
  function adopt(block, text, now) {
    if (now - meeting.rootSince > SETTLE_MS) return null;
    for (const segment of [...segments.values()].slice(-60).reverse()) {
      if (block.speaker && segment.speaker && block.speaker !== segment.speaker) continue;
      const state = segmentBlocks.get(segment.id);
      if (state && !state.el?.isConnected && state.lastText === text) return state;
    }
    return null;
  }

  // Updates the line for one caption element. Returns { segment, changed },
  // or null when the element has no line (yet).
  function readBlock(adapter, block, now, present, fresh) {
    const text = block.text.trim();
    let state = blockStates.get(block.el);
    if (!state) {
      if (!text) return null;
      state = relink(block, text, now) || adopt(block, text, now) || { el: null, segId: null, consumed: '', lastText: '' };
      state.el = block.el;
      blockStates.set(block.el, state);
    }
    const prevText = state.lastText;
    const changedText = text !== prevText;
    state.lastText = text;
    let segment = state.segId ? segments.get(state.segId) : null;

    // The element now holds a different caption (a reused row, or someone else talking).
    if (segment && changedText && prevText) {
      const otherSpeaker = block.speaker && segment.speaker && block.speaker !== segment.speaker;
      if (otherSpeaker || !ns.related(prevText, text)) {
        if (!segment.final) endSegment(segment, fresh);
        state.consumed = '';
        segment = null;
      }
    }

    if (!segment || segment.final) {
      if (segment && !changedText) return { segment, changed: false };
      const body = ns.tailAfter(state.consumed, text);
      if (!body) {
        // Only a late fix of words already in a finished line.
        state.consumed = text;
        return segment ? { segment, changed: false } : null;
      }
      const continued = Boolean(segment);
      const created = newSegment(adapter, block.speaker, body, now, state);
      // More words in a caption we were already watching are live, however early.
      if (continued) created.live = true;
      present.add(created.id);
      return { segment: created, changed: true };
    }

    present.add(segment.id);
    const speaker = block.speaker || segment.speaker;
    const merged = ns.mergeCaption(segment.text, ns.tailAfter(state.consumed, text));
    if (merged === segment.text && speaker === segment.speaker) return { segment, changed: false };
    segment.text = merged;
    segment.speaker = speaker;
    segment.mine = isMine(adapter, speaker);
    segment.updatedAt = now;
    segment.live = segment.live || now - meeting.startedAt > SETTLE_MS;
    return { segment, changed: true };
  }

  function trim() {
    if (segments.size <= MAX_SEGMENTS) return;
    for (const id of [...segments.keys()].slice(0, segments.size - MAX_SEGMENTS)) {
      segments.delete(id);
      segmentBlocks.delete(id);
    }
  }

  function scan() {
    if (!isAlive()) {
      stop();
      return;
    }
    const adapter = currentAdapter();
    if (!adapter) return;
    const now = Date.now();
    const info = adapter.getMeeting();
    const key = info ? `${adapter.id}:${info.id}` : null;
    let changed = false;

    if (key !== meeting.key) {
      reset(now);
      meeting.key = key;
      meeting.info = info;
      changed = true;
    } else if (info && meeting.info && info.title !== meeting.info.title) {
      meeting.info = info;
      changed = true;
    }
    if (meeting.client !== adapter.name) {
      meeting.client = adapter.name;
      changed = true;
    }

    const root = info ? adapter.getCaptionRoot() : null;
    if (Boolean(root) !== meeting.captionsOn) {
      meeting.captionsOn = Boolean(root);
      changed = true;
    }

    const present = new Set();
    const fresh = [];
    if (root) {
      const blocks = adapter.readBlocks(root);
      if (root !== meeting.root) {
        // A new captions area that already holds several captions was rebuilt
        // from earlier ones. A single new caption is simply the first one said.
        meeting.root = root;
        meeting.rootSince = blocks.length > 1 ? now : 0;
      }
      const results = blocks.map((block) => readBlock(adapter, block, now, present, fresh));
      let last = results.length - 1;
      while (last >= 0 && !results[last]) last -= 1;
      results.forEach((result, i) => {
        if (!result) return;
        if (result.changed) changed = true;
        // A newer caption follows: this one is finished, unless it is still
        // changing (two people talking at the same time).
        if (i < last && !result.segment.final && !result.changed) {
          endSegment(result.segment, fresh);
          changed = true;
        }
      });
    }
    for (const segment of segments.values()) {
      if (segment.final) continue;
      if (present.has(segment.id) && now - segment.updatedAt < FINAL_IDLE_MS) continue;
      endSegment(segment, fresh);
      changed = true;
    }
    if (changed) trim();
    const hidden = document.visibilityState === 'hidden';
    if (hidden !== meeting.hidden) {
      meeting.hidden = hidden;
      changed = true;
    }
    if (changed || fresh.length) broadcast(snapshot(fresh));
  }

  function snapshot(fresh = []) {
    const adapter = currentAdapter();
    return {
      type: 'snapshot',
      client: meeting.client || adapter?.name || null,
      meeting: meeting.info,
      captionsOn: meeting.captionsOn,
      captionsHint: adapter?.captionsHint || '',
      // Teams stops drawing captions in a hidden tab, so the panel warns about it.
      hidden: document.visibilityState === 'hidden',
      segments: [...segments.values()].slice(-MAX_SEND).map(({ live, ...segment }) => segment),
      fresh,
    };
  }

  // Only the newest panel gets the ids of new lines (for auto-answer), so two
  // open panels never answer the same line twice.
  function broadcast(message) {
    const newest = [...ports].at(-1);
    for (const port of ports) {
      try {
        port.postMessage(port === newest ? message : { ...message, fresh: [] });
      } catch {
        ports.delete(port);
      }
    }
  }

  function schedule() {
    if (scanTimer) return;
    const wait = Math.max(0, SCAN_GAP_MS - (Date.now() - lastScan));
    scanTimer = setTimeout(() => {
      scanTimer = 0;
      lastScan = Date.now();
      try {
        scan();
      } catch (err) {
        console.warn('[Meeting AI Answer] scan failed', err);
      }
    }, wait);
  }

  const onVisibility = () => schedule();

  function start() {
    if (observer) return;
    meeting.key = null;
    document.addEventListener('visibilitychange', onVisibility);
    observer = new MutationObserver(schedule);
    observer.observe(document.body || document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
    });
    tickTimer = setInterval(schedule, TICK_MS);
    scan();
  }

  function stop() {
    observer?.disconnect();
    observer = null;
    document.removeEventListener('visibilitychange', onVisibility);
    clearInterval(tickTimer);
    clearTimeout(scanTimer);
    scanTimer = 0;
  }

  function onPortMessage(port, message) {
    if (message?.type === 'options') {
      Object.assign(options, message.options);
      const adapter = currentAdapter();
      if (!adapter) return;
      // The name may have changed: mark lines again.
      for (const segment of segments.values()) segment.mine = isMine(adapter, segment.speaker);
      port.postMessage(snapshot());
    } else if (message?.type === 'refresh') {
      port.postMessage(snapshot());
    } else if (message?.type === 'tick') {
      // Chrome slows timers in background tabs; the panel's tick keeps the
      // scans (and the ending of quiet lines) on time.
      if (Date.now() - lastScan >= SCAN_GAP_MS) {
        lastScan = Date.now();
        try {
          scan();
        } catch (err) {
          console.warn('[Meeting AI Answer] scan failed', err);
        }
      }
    }
  }

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== PORT_NAME) return;
    ports.add(port);
    port.onMessage.addListener((message) => onPortMessage(port, message));
    port.onDisconnect.addListener(() => {
      ports.delete(port);
      if (!ports.size) stop();
    });
    start();
    port.postMessage(snapshot());
  });

  ns.reader = { isAlive, stop, scan, snapshot };
})();
