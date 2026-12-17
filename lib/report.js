// The meeting record as one .html file: summary, diagram and transcript. It
// has no scripts and loads nothing from the internet, so it opens offline and
// can be mailed or printed. All meeting and AI text is escaped.

import { escapeHtml, toSvg } from './diagram.js';
import { clockOf, participantsOf, recordTitle, spanOf, turnsOf } from './transcript.js';

const inline = (text) =>
  escapeHtml(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

// The small part of Markdown that summaries use: headings, lists, tasks.
export function summaryToHtml(markdown) {
  const out = [];
  let list = false;
  const close = () => {
    if (list) out.push('</ul>');
    list = false;
  };
  for (const raw of String(markdown || '').split('\n')) {
    const line = raw.trim();
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    const item = /^(?:[-*•]|\d+[.)])\s+(?:\[([ xX])\]\s*)?(.+)$/.exec(line);
    if (heading) {
      close();
      out.push(`<h3>${inline(heading[1])}</h3>`);
    } else if (item) {
      if (!list) out.push('<ul>');
      list = true;
      const done = item[1] && item[1] !== ' ';
      out.push(item[1] ? `<li class="task">${done ? '☑' : '☐'} ${inline(item[2])}</li>` : `<li>${inline(item[2])}</li>`);
    } else {
      close();
      if (line) out.push(`<p>${inline(line)}</p>`);
    }
  }
  close();
  return out.join('\n');
}

const STYLE = `
:root{color-scheme:light dark;--bg:#fff;--text:#1b2430;--muted:#5b6675;--line:#d8dee6;
--topic:#e7f1fb;--topic-l:#2481cc;--decision:#e6f4ea;--decision-l:#1e8e3e;--action:#fef3e0;--action-l:#c77700;--question:#f3e8fd;--question-l:#8430ce}
@media (prefers-color-scheme:dark){:root{--bg:#14181d;--text:#e6eaef;--muted:#a0abb8;--line:#333c47;
--topic:#16314a;--decision:#15351f;--action:#402b0b;--question:#33204a;--topic-l:#5aa9e6;--decision-l:#5bb974;--action-l:#e5a13a;--question-l:#b98ae6}}
body{margin:0 auto;max-width:1080px;padding:32px 20px 64px;background:var(--bg);color:var(--text);font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;overflow-wrap:anywhere}
h1{margin:0 0 4px;font-size:28px;line-height:1.2}h2{margin:36px 0 8px;padding-bottom:6px;border-bottom:1px solid var(--line);font-size:20px}h3{margin:20px 0 4px;font-size:16px}
p{margin:6px 0;max-width:70ch}ul{margin:6px 0;padding-left:22px;max-width:70ch}li{margin:4px 0}.task{list-style:none;margin-left:-20px}
.meta,.note{color:var(--muted);font-size:14px}.diagram{overflow-x:auto;padding:8px 0}.diagram svg{display:block}
svg text{fill:var(--text);font:13.5px system-ui,-apple-system,"Segoe UI",sans-serif}svg .kind{fill:var(--muted);font-size:11px;font-weight:600}
.link{fill:none;stroke:var(--muted);stroke-width:1.5}.tip{fill:var(--muted)}rect{stroke-width:1.5}
.topic rect{fill:var(--topic);stroke:var(--topic-l)}.decision rect{fill:var(--decision);stroke:var(--decision-l)}.action rect{fill:var(--action);stroke:var(--action-l)}.question rect{fill:var(--question);stroke:var(--question-l)}
.turn{margin:12px 0}.turn p{margin:2px 0}time{color:var(--muted);font-size:13px;margin-left:6px}
@media print{body{max-width:none;padding:0}.diagram,.turn{break-inside:avoid}.diagram svg{max-width:100%;height:auto}}`;

export function toHtml(record) {
  const { lines, summary } = record;
  const { date, from, to, minutes } = spanOf(record);
  const title = escapeHtml(recordTitle(record));
  const people = participantsOf(lines).map(escapeHtml).join(', ');
  const body = [
    `<h1>${title}</h1>`,
    `<p class="meta">${date} · ${from} – ${to} (${minutes} min) · ${escapeHtml(record.client || 'Unknown')}</p>`,
    people ? `<p class="meta">Participants: ${people}</p>` : '',
  ];
  if (summary?.text) body.push('<h2>Summary</h2>', summaryToHtml(summary.text));
  if (summary?.diagram) body.push('<h2>Diagram</h2>', `<div class="diagram" tabindex="0">${toSvg(summary.diagram)}</div>`);
  if (summary?.text) body.push(`<p class="note">Summary${summary.diagram ? ' and diagram' : ''} by ${escapeHtml(summary.model)}. AI can make mistakes: check important points in the transcript.</p>`);
  body.push('<h2>Transcript</h2>', '<p class="note">Made from live captions or audio, which can mis-hear words.</p>');
  if (!lines.length) body.push('<p>Nothing was recorded.</p>');
  for (const turn of turnsOf(lines)) {
    body.push(
      `<div class="turn"><strong>${escapeHtml(turn.speaker)}</strong><time>${clockOf(turn.at)}</time>${turn.texts.map((text) => `<p>${escapeHtml(text)}</p>`).join('')}</div>`,
    );
  }
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${title}</title>
<style>${STYLE}
</style>
</head>
<body>
${body.filter(Boolean).join('\n')}
</body>
</html>
`;
}
