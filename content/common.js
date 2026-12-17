// Shared helpers for the meeting adapters and the reader. Content scripts are
// classic scripts, so the files share one namespace object instead of imports.
(() => {
  const ns = (globalThis.__meetingAnswer ||= { adapters: {} });

  const BLOCK_TAGS = new Set(['div', 'p', 'li', 'blockquote', 'pre', 'section', 'article']);
  const SKIP_TAGS = new Set(['script', 'style', 'canvas', 'svg', 'video', 'audio', 'template', 'img']);

  // Reads the visible text of an element without triggering layout (innerText
  // would). <br> and block elements become line breaks, anything matching
  // `skip` is left out, and runs of spaces collapse.
  ns.extractText = function extractText(root, skip) {
    if (!root) return '';
    let out = '';
    const newline = () => {
      if (out && !out.endsWith('\n')) out += '\n';
    };
    const walk = (node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        out += node.nodeValue;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      if (node !== root && skip && node.matches(skip)) return;
      const tag = node.localName;
      if (SKIP_TAGS.has(tag)) return;
      if (tag === 'br') {
        out += '\n';
        return;
      }
      const block = BLOCK_TAGS.has(tag);
      if (block) newline();
      for (let child = node.firstChild; child; child = child.nextSibling) walk(child);
      if (block) newline();
    };
    walk(root);
    return out
      .replace(/ /g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/ ?\n ?/g, '\n')
      .replace(/\n{2,}/g, '\n')
      .trim();
  };

  const normalize = (word) => word.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

  // The part of `full` that comes after `consumed` (text already turned into
  // earlier lines). A caption usually just grows, but it can also drop its
  // first words when it gets long, or fix punctuation and case at the end.
  // So when `full` does not simply start with `consumed`, this looks for where
  // the end of `consumed` appears in `full`.
  ns.tailAfter = function tailAfter(consumed, full) {
    const text = full.trim();
    if (!consumed) return text;
    if (text.startsWith(consumed)) return text.slice(consumed.length).trim();

    // Exact characters first: this also works for languages without spaces.
    for (let size = Math.min(consumed.length, 80); size >= Math.min(8, consumed.length); size -= 1) {
      const at = text.lastIndexOf(consumed.slice(-size));
      if (at !== -1) return text.slice(at + size).trim();
    }

    // Then whole words, ignoring case and punctuation.
    const oldWords = consumed.split(/\s+/).map(normalize).filter(Boolean);
    const words = text.split(/\s+/);
    const keys = words.map(normalize);
    for (let size = Math.min(oldWords.length, 12); size >= Math.min(3, oldWords.length) && size > 0; size -= 1) {
      const tail = oldWords.slice(-size);
      for (let i = keys.length - size; i >= 0; i -= 1) {
        if (tail.every((word, j) => keys[i + j] === word)) return words.slice(i + size).join(' ').trim();
      }
    }
    // Meet also corrects the last words of a caption after the fact
    // ("at five" -> "at nine"). If most words still sit in the same places,
    // it is the same caption: only words past the old length are new.
    const overlap = Math.min(oldWords.length, keys.length);
    let same = 0;
    for (let i = 0; i < overlap; i += 1) if (keys[i] === oldWords[i]) same += 1;
    if (oldWords.length > 1 && same >= oldWords.length * 0.6) return words.slice(oldWords.length).join(' ').trim();
    // Nothing in common: the caption was replaced.
    return text;
  };

  // Whether `next` is still the same caption as `old` (grown, corrected, or
  // with its first words dropped). Teams reuses caption rows for new
  // captions, so a row whose text is unrelated now holds a different caption.
  ns.related = function related(old, next) {
    const a = old.trim();
    const b = next.trim();
    if (!a || !b || b.startsWith(a) || a.startsWith(b)) return true;
    const oldKeys = a.split(/\s+/).map(normalize).filter(Boolean);
    const newKeys = b.split(/\s+/).map(normalize).filter(Boolean);
    const head = Math.min(3, oldKeys.length, newKeys.length);
    if (head && newKeys.slice(0, head).every((word, i) => word === oldKeys[i])) return true;
    const probe = newKeys.slice(0, Math.min(4, newKeys.length));
    if (probe.length && ` ${oldKeys.join(' ')} `.includes(` ${probe.join(' ')} `)) return true;
    // Languages without spaces.
    const chunk = b.slice(0, Math.min(8, b.length));
    if (chunk.length >= 4 && a.includes(chunk)) return true;
    let same = 0;
    for (let i = 0; i < Math.min(oldKeys.length, newKeys.length); i += 1) if (oldKeys[i] === newKeys[i]) same += 1;
    return oldKeys.length > 1 && same >= oldKeys.length * 0.5;
  };

  // "Sam Rowan (Guest)" and "sam rowan" are the same person.
  ns.sameName = function sameName(a, b) {
    const clean = (name) => name.replace(/\s*[([][^()[\]]{1,24}[)\]]\s*$/u, '').trim().toLowerCase();
    return Boolean(a && b) && clean(a) === clean(b);
  };

  // The newest full text of a line that is still being spoken, from the text
  // we had (`old`) and what the caption shows now (`next`).
  //   growth or correction ("… on friday" -> "… on Friday?"): take `next`
  //   the caption lost its first words: keep them from `old`, then `next`
  ns.mergeCaption = function mergeCaption(old, next) {
    const a = old.trim();
    const b = next.trim();
    if (!a || !b) return b || a;
    if (b.startsWith(a) || a.startsWith(b)) return b;
    const oldWords = a.split(/\s+/);
    const newWords = b.split(/\s+/);
    const oldKeys = oldWords.map(normalize);
    const newKeys = newWords.map(normalize);
    const head = Math.min(3, oldKeys.length, newKeys.length);
    if (newKeys.slice(0, head).every((word, i) => word === oldKeys[i])) return b;

    // Find where the new text starts inside the old text.
    const probe = newKeys.slice(0, Math.min(4, newKeys.length));
    if (probe.length > 1 || oldWords.length > 1) {
      for (let i = 1; i + probe.length <= oldKeys.length; i += 1) {
        if (probe.every((word, j) => oldKeys[i + j] === word)) return [...oldWords.slice(0, i), ...newWords].join(' ');
      }
    }
    // Languages without spaces: the same idea with characters.
    const at = a.indexOf(b.slice(0, Math.min(10, b.length)));
    if (at > 0) return a.slice(0, at) + b;
    return b;
  };
})();
