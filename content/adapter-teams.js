// Microsoft Teams web (teams.microsoft.com, teams.cloud.microsoft,
// teams.live.com). Selectors follow the maintained open-source caption tools
// (Live-Captions-Saver and its Brandon-Haney fork, TranscripTonic, Vexa,
// OpenClaw, sanand0/tools, Sep 2026). The data-tid values have been stable
// since mid 2025, while class names rotate, so data-tid and ids come first.
// The design doc lists the sources.
(() => {
  const ns = globalThis.__meetingAnswer;
  if (!ns) return;
  const { extractText } = ns;

  const HOSTS = new Set([
    'teams.microsoft.com',
    'teams.cloud.microsoft',
    'teams.live.com',
    // Microsoft Defender for Cloud Apps proxies these under Conditional Access.
    'teams.microsoft.com.mcas.ms',
    'teams.cloud.microsoft.mcas.ms',
  ]);
  // Tried one at a time: a comma list would return the first match in page order.
  const LIST_SELECTORS = [
    '[data-tid="closed-caption-v2-virtual-list-content"]',
    '[data-tid="closed-caption-v2-window-wrapper"]',
    '[data-tid="closed-caption-renderer-wrapper"]',
    '[data-tid="closed-captions-renderer"]',
  ];
  // Shown when captions are on but nobody has spoken yet.
  const PLACEHOLDER = '[data-tid="closed-caption-default-text"]';
  const HANGUP_SELECTORS = [
    '#hangup-button',
    'button[data-tid="hangup-main-btn"]',
    'button[data-tid="hangup-leave-button"]',
    'button[data-tid="hangup-end-meeting-button"]',
    'button[data-tid="anon-hangup-button"]',
    '[data-inp="hangup-button"]',
    '[aria-keyshortcuts="Ctrl+Shift+H"]',
  ];
  const TEXT = '[data-tid="closed-caption-text"]';
  const AUTHOR = '[data-tid="author"]';
  const IN_CALL_GRACE_MS = 5000; // the Leave button can vanish for a moment while Teams re-renders

  let callId = null;
  let lastInCall = 0;

  const first = (selectors) => {
    for (const selector of selectors) {
      const el = document.querySelector(selector);
      if (el) return el;
    }
    return null;
  };

  // "(2) Weekly sync | Microsoft Teams" -> "Weekly sync"
  function cleanTitle(title) {
    return title
      .replace(/^\(\d+\)\s*/, '')
      .replace(/\s*\|\s*Microsoft Teams\s*$/i, '')
      .replace(/^(Calendar|Chat|Activity|Teams|Meet)\s*\|\s*/i, '')
      .trim();
  }

  function getMeeting() {
    const now = Date.now();
    if (first(HANGUP_SELECTORS)) lastInCall = now;
    if (now - lastInCall > IN_CALL_GRACE_MS) {
      callId = null;
      return null;
    }
    // Teams changes the URL after you are let in, so each call gets its own id.
    callId ||= `call-${now}`;
    return { id: callId, title: cleanTitle(document.title) || 'Teams meeting' };
  }

  function getCaptionRoot() {
    return first(LIST_SELECTORS) || document.querySelector(PLACEHOLDER)?.parentElement || null;
  }

  // The nearest element around `text` that holds exactly one caption.
  function captionOf(text, root) {
    const row = text.closest('[role="log"]') || text.closest('.fui-ChatMessageCompact');
    if (row && root.contains(row)) return row;
    for (let el = text.parentElement; el && el !== root; el = el.parentElement) {
      if (el.querySelectorAll(TEXT).length > 1) break;
      if (el.querySelector(AUTHOR)) return el;
    }
    return null;
  }

  function speakerOf(caption) {
    if (!caption) return '';
    const name =
      extractText(caption.querySelector(AUTHOR)) ||
      extractText(caption.querySelector('.fui-ChatMessageCompact__author')) ||
      caption.querySelector('img[alt]')?.getAttribute('alt') ||
      '';
    return name.trim();
  }

  function readBlocks(root) {
    const texts = [...root.querySelectorAll(TEXT)];
    const authors = [...root.querySelectorAll(AUTHOR)];
    return texts.map((text, i) => {
      const caption = captionOf(text, root);
      let speaker = speakerOf(caption);
      // Guest view: authors and texts are not in one wrapper. Pair them by order.
      if (!speaker && authors.length === texts.length) speaker = extractText(authors[i]);
      return { el: caption || text, speaker, text: extractText(text) };
    });
  }

  // Teams shows your own captions with your display name. The profile button
  // says "Profile picture of <Name>." (English UI), and Settings covers the rest.
  function isSelf(speaker) {
    const label = document.querySelector('[data-tid="me-control-avatar"]')?.getAttribute('aria-label') || '';
    const name = /^Profile picture of (.+?)\.?$/i.exec(label)?.[1];
    return Boolean(name) && ns.sameName(speaker, name);
  }

  ns.adapters.teams = {
    id: 'teams',
    name: 'Microsoft Teams',
    captionsHint:
      'Turn on captions: click More (…) → Language and speech → Turn on live captions. Lines appear when someone speaks. Keep the meeting tab visible: Teams pauses captions in hidden tabs.',
    matches: (loc) => HOSTS.has(loc.hostname),
    getMeeting,
    getCaptionRoot,
    readBlocks,
    isSelf,
  };
})();
