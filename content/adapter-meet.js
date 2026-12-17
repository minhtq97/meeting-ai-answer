// Google Meet (meet.google.com). Selectors follow the maintained open-source
// caption tools (TranscripTonic, meetcaptioner, sanand0/tools meetcaptions);
// the class names have been the same from Dec 2025 to Sep 2026. The design
// doc lists the sources. Class names can change, so every step has a
// fallback that uses roles, attributes or structure instead.
(() => {
  const ns = globalThis.__meetingAnswer;
  if (!ns) return;
  const { extractText } = ns;

  const MEETING_CODE = /^\/([a-z]{3}-[a-z]{4}-[a-z]{3})(?:[/?#]|$)/;
  // The captions region's aria-label is translated. These are the known ones.
  const REGION_LABELS = ['Captions', '字幕', 'Phụ đề', 'Sottotitoli', 'Untertitel', 'Sous-titres', 'Subtítulos', 'Legendas'];
  // How Meet labels your own captions: "You" (en) and "あなた" (ja) are confirmed, "Bạn" (vi) is likely.
  const SELF_LABELS = new Set(['you', 'あなた', 'bạn']);
  // Icon names do not change with the UI language.
  const CAPTION_ICONS = new Set(['closed_caption', 'closed_caption_off']);

  function captionsButton() {
    for (const icon of document.querySelectorAll('.google-symbols, i')) {
      if (CAPTION_ICONS.has(icon.textContent.trim())) return icon.closest('button') || icon;
    }
    return document.querySelector('button[aria-label*="caption" i]');
  }

  function getCaptionRoot() {
    for (const region of document.querySelectorAll('div[role="region"][tabindex="0"]')) {
      if (region.classList.contains('vNKgIf') || region.querySelector(':scope > .nMcdL')) return region;
    }
    for (const label of REGION_LABELS) {
      const region = document.querySelector(`div[role="region"][aria-label="${label}"]`);
      if (region) return region;
    }
    return null;
  }

  // "Weekly Product Sync - Google Meet" -> "Weekly Product Sync". Without a
  // calendar event the tab shows only "Meet - abc-defg-hij", so use the code.
  function titleOf(code) {
    const title = document.title
      .replace(/\s*[-–—|]\s*Google Meet\s*$/i, '')
      .replace(/^\s*(Google\s+)?Meet\s*[-–—:]\s*/i, '')
      .trim();
    return title && !/^(google )?meet$/i.test(title) ? title : code;
  }

  function getMeeting() {
    const code = MEETING_CODE.exec(location.pathname)?.[1];
    if (!code) return null;
    if (document.querySelector('[data-call-ended="true"]')) return null;
    // The lobby already has a Leave button. The captions button appears once you are let in.
    if (!getCaptionRoot() && !captionsButton()) return null;
    return { id: code, title: titleOf(code) };
  }

  function readBlocks(root) {
    let blocks = [...root.querySelectorAll(':scope > .nMcdL')];
    if (!blocks.length) {
      // Unknown class names: a block is a child with a name part and a text
      // part. The region's last children are a spacer and a "Jump to bottom" button.
      blocks = [...root.children].filter(
        (el) => el.localName !== 'button' && el.childElementCount >= 2 && !el.querySelector('button'),
      );
    }
    return blocks.map((el) => ({
      el,
      speaker: extractText(el.querySelector('.NWpY1d')) || extractText(el.firstElementChild),
      text: extractText(el.querySelector('.ygicle') || el.lastElementChild, 'button'),
    }));
  }

  function isSelf(speaker) {
    const name = speaker.trim().toLowerCase();
    if (SELF_LABELS.has(name)) return true;
    const self = document.querySelector('[data-self-name]')?.getAttribute('data-self-name');
    return Boolean(self) && self.trim().toLowerCase() === name;
  }

  ns.adapters.meet = {
    id: 'meet',
    name: 'Google Meet',
    captionsHint: 'Turn on captions: click the CC button at the bottom of Meet, or press c.',
    matches: (loc) => loc.hostname === 'meet.google.com',
    getMeeting,
    getCaptionRoot,
    readBlocks,
    isSelf,
  };
})();
