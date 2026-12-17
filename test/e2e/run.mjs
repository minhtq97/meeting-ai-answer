// End-to-end test. Loads the real extension into Chromium with Playwright,
// serves the fixture pages at https://meet.google.com/ and
// https://teams.microsoft.com/, fakes the OpenAI and Gemini APIs, and drives
// the side panel page.
//
//   npm install && npm run test:e2e
//   HEADED=1 npm run test:e2e          watch it run
//   E2E_SCREENSHOTS=/some/dir npm run test:e2e

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURES = path.join(ROOT, 'test/fixtures');
const SHOTS = process.env.E2E_SCREENSHOTS || '';

const ai = { openai: [], gemini: [], speech: [], nextOpenAI: 'OK', nextGemini: 'OK', nextSpeech: '', geminiStatus: 200, pdfText: 'PDF TEXT' };

// A minimal .docx: a zip holding word/document.xml, which is all the reader needs.
function makeDocx(paragraphs) {
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs
    .map((runs) => `<w:p>${runs.map((run) => `<w:r><w:t xml:space="preserve">${run}</w:t></w:r>`).join('')}</w:p>`)
    .join('')}</w:body></w:document>`;
  const name = Buffer.from('word/document.xml');
  const raw = Buffer.from(xml);
  const data = deflateRawSync(raw);
  let crc = 0xffffffff;
  for (const byte of raw) {
    crc ^= byte;
    for (let k = 0; k < 8; k += 1) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(raw.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(raw.length, 24);
  central.writeUInt16LE(name.length, 28);
  const centralOffset = local.length + name.length + data.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([local, name, data, central, name, end]);
}
const pieces = (text) => text.match(/[\s\S]{1,12}/g) || [''];
const openAIStream = (text) =>
  pieces(text)
    .map((piece) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })}\n\n`)
    .join('') + 'data: [DONE]\n\n';
const geminiStream = (text) =>
  pieces(text)
    .map((piece) => `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: piece }] } }] })}\r\n\r\n`)
    .join('');

async function waitFor(check, message, timeout = 10000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await check();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${message}. Last: ${last instanceof Error ? last.message : JSON.stringify(last)}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let passed = 0;
async function step(name, fn) {
  const started = Date.now();
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name} (${Date.now() - started} ms)`);
  } catch (err) {
    console.log(`  ✗ ${name}\n${String(err.stack || err).replace(/^/gm, '    ')}`);
    throw err;
  }
}

// Visibility is read from layout (checkVisibility), not from the hidden
// property, so CSS that overrides [hidden] fails the test.
const lines = (panel) =>
  panel.$$eval('#transcript .line', (els) =>
    els.map((el) => ({
      id: el.dataset.id,
      who: el.querySelector('.line-who').textContent,
      text: el.querySelector('.line-text').textContent,
      speaking: el.querySelector('.badge').checkVisibility(),
      canAnswer: el.querySelector('[data-action="answer"]').checkVisibility(),
      mine: el.classList.contains('mine'),
    })),
  );

const cards = (panel) =>
  panel.$$eval('#answers .card', (els) =>
    els.map((el) => ({
      label: el.querySelector('.card-label').textContent,
      question: el.querySelector('.card-question').textContent,
      // The answer is shown as paragraphs and bullet lists: rebuild its text.
      answer: [...el.querySelectorAll('.card-answer > p, .card-answer li')]
        .map((node) => (node.localName === 'li' ? `- ${node.textContent}` : node.textContent))
        .join('\n'),
      error: el.querySelector('.card-error').checkVisibility() ? el.querySelector('.card-error').textContent : '',
      buttons: [...el.querySelectorAll('.card-actions button')].filter((b) => b.checkVisibility()).map((b) => b.textContent),
    })),
  );

const status = (panel) =>
  panel.evaluate(() => ({
    title: document.getElementById('status-title').textContent,
    sub: document.getElementById('status-sub').textContent,
    hint: document.getElementById('captions-hint').checkVisibility() ? document.getElementById('captions-hint').textContent : '',
  }));

function settings(overrides) {
  return {
    provider: 'openai',
    keys: { openai: 'sk-test', gemini: 'AIza-test' },
    models: { openai: 'gpt-5.4-mini', gemini: 'gemini-3.8-flash' },
    instructions: 'Answer briefly.',
    myName: '',
    contextSize: 30,
    autoAnswer: false,
    questionsOnly: true,
    ...overrides,
  };
}

async function setSettings(panel, value) {
  await panel.evaluate((s) => chrome.storage.local.set({ settings: s }), value);
  await waitFor(
    () =>
      panel.evaluate(
        (s) =>
          document.getElementById('model-line').textContent.includes(s.models[s.provider]) &&
          document.getElementById('auto-answer').checked === s.autoAnswer,
        value,
      ),
    'settings to reach the panel',
  );
}

async function waitForCard(panel, label, answer) {
  return waitFor(async () => {
    const [card] = await cards(panel);
    return card && card.label === label && card.answer === answer && card;
  }, `a "${label}" card with "${answer}"`);
}

async function screenshot(page, name) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, name), fullPage: true });
}

async function main() {
  const profile = mkdtempSync(path.join(tmpdir(), 'meeting-answer-e2e-'));
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', // the full build: headless extensions need it
    headless: !process.env.HEADED,
    colorScheme: process.env.E2E_DARK ? 'dark' : 'light',
    args: [`--disable-extensions-except=${ROOT}`, `--load-extension=${ROOT}`, '--autoplay-policy=no-user-gesture-required'],
  });

  const serve = (file) => (route) =>
    route.request().resourceType() === 'document'
      ? route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: readFileSync(path.join(FIXTURES, file), 'utf8') })
      : route.fulfill({ status: 204, body: '' });

  try {
    await context.route('https://meet.google.com/**', serve('meet.html'));
    await context.route('https://teams.microsoft.com/**', serve('teams.html'));
    await context.route('https://teams.live.com/**', serve('teams.html'));
    await context.route('https://api.openai.com/**', (route) => {
      const request = route.request();
      if (request.url().endsWith('/audio/transcriptions')) {
        // Multipart: keep it as text, the WAV bytes included.
        ai.speech.push({ url: request.url(), headers: request.headers(), form: request.postDataBuffer()?.toString('latin1') || '' });
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: ai.nextSpeech }) });
      }
      const body = JSON.parse(request.postData() || '{}');
      ai.openai.push({ url: request.url(), headers: request.headers(), body });
      if (!body.stream) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ choices: [{ message: { content: ai.pdfText } }] }) });
      }
      return route.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: openAIStream(ai.nextOpenAI) });
    });
    await context.route('https://generativelanguage.googleapis.com/**', (route) => {
      const request = route.request();
      ai.gemini.push({ url: request.url(), headers: request.headers(), body: JSON.parse(request.postData() || '{}') });
      if (ai.geminiStatus !== 200) {
        return route.fulfill({
          status: ai.geminiStatus,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: ai.geminiStatus, message: 'API key not valid. Please pass a valid API key.' } }),
        });
      }
      if (request.url().includes(':generateContent')) {
        const json = { candidates: [{ content: { role: 'model', parts: [{ text: ai.pdfText }] } }] };
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(json) });
      }
      return route.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: geminiStream(ai.nextGemini) });
    });

    const worker = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
    const extensionId = new URL(worker.url()).host;
    console.log(`Extension ${extensionId} loaded.`);

    const mt = await context.newPage();
    await mt.goto('https://meet.google.com/abc-defg-hij?lobby');
    const panel = await context.newPage();
    await panel.setViewportSize({ width: 380, height: 900 });
    panel.on('pageerror', (err) => console.log(`    [panel error] ${err.message}`));
    mt.on('console', (msg) => msg.type() === 'warning' && console.log(`    [page warning] ${msg.text()}`));
    await panel.goto(`chrome-extension://${extensionId}/panel/panel.html`);
    const meet = (fn, ...args) => mt.evaluate(fn, ...args);

    console.log('Google Meet');

    await step('shows "Join the meeting" in the waiting room', async () => {
      await waitFor(async () => {
        const s = await status(panel);
        return s.title === 'Join the meeting' && s.sub === 'Google Meet';
      }, 'the lobby status');
    });

    await step('meeting pages cannot read the key, and the panel can only reach the AI providers', async () => {
      const read = await panel.evaluate(async () => {
        const [tab] = await chrome.tabs.query({ url: 'https://meet.google.com/*' });
        const [{ result }] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: () => chrome.storage.local.get('settings').then((got) => `read ${Object.keys(got)}`, (err) => `refused: ${err.message}`),
        });
        return result;
      });
      assert.match(read, /^refused: /);
      const blocked = await panel.evaluate(
        () =>
          new Promise((resolve) => {
            document.addEventListener('securitypolicyviolation', (event) => resolve(event.effectiveDirective), { once: true });
            fetch('https://example.com/').then(() => resolve('allowed'), () => {});
          }),
      );
      assert.equal(blocked, 'connect-src');
    });

    await step('asks to turn on captions once let in', async () => {
      await meet(() => window.fixture.admit());
      const s = await waitFor(async () => {
        const current = await status(panel);
        return current.sub === 'Captions are off' && current;
      }, 'the captions-off status');
      assert.equal(s.title, 'Weekly Product Sync');
      assert.match(s.hint, /CC button/);
      assert.equal(await panel.isVisible('#setup-hint'), true, 'the key hint shows before a key is saved');
    });

    await step('reads captions already on screen as history, never auto-answered', async () => {
      await setSettings(panel, settings({ autoAnswer: true }));
      await meet(() => {
        window.fixture.say('Avery Chen', 'Kickoff is at 10 AM.');
        window.fixture.say('You', 'Can everyone see my screen?');
        window.fixture.captions(true);
      });
      await waitFor(async () => (await status(panel)).sub === 'Google Meet · 2 caption lines', 'two caption lines');
      const list = await lines(panel);
      assert.deepEqual(
        list.map((l) => [l.who, l.text, l.mine, l.canAnswer]),
        [
          ['Avery Chen', 'Kickoff is at 10 AM.', false, true],
          ['Me', 'Can everyone see my screen?', true, false],
        ],
      );
      await sleep(3500);
      assert.equal(ai.openai.length, 0, 'no auto-answer for history');
    });

    let rileyId;
    await step('auto-answers a question once the speaker stops', async () => {
      ai.nextOpenAI = 'The rollout starts Monday with 10% of users.';
      rileyId = await meet(() => window.fixture.speak('Riley Park', 'Can you walk us through the rollout plan?', 150));
      await waitFor(async () => (await lines(panel)).at(-1)?.speaking, 'the line to show "speaking…"');
      await waitForCard(panel, 'Auto · Riley Park', ai.nextOpenAI);
      assert.equal(ai.openai.length, 1);
      const call = ai.openai[0];
      assert.equal(call.url, 'https://api.openai.com/v1/chat/completions');
      assert.equal(call.headers.authorization, 'Bearer sk-test');
      const [system, user] = call.body.messages;
      assert.match(system.content, /interview or meeting/);
      assert.match(system.content, /NO_QUESTION/);
      assert.match(user.content, /Meeting: Weekly Product Sync/);
      assert.match(user.content, /Avery Chen: Kickoff is at 10 AM\./);
      assert.match(user.content, /Me: Can everyone see my screen\?/);
      assert.match(user.content, /New:\nRiley Park: Can you walk us through the rollout plan\?$/);
      assert.equal((await lines(panel)).at(-1).speaking, false);
      assert.deepEqual((await cards(panel))[0].buttons, ['Copy', 'Retry']);
    });

    await step('skips statements and my own questions', async () => {
      const calls = ai.openai.length;
      await meet(() => {
        window.fixture.say('Avery Chen', 'Sounds good, thanks everyone.');
        window.fixture.say('You', 'What should we do next?');
      });
      await sleep(4500);
      assert.equal(ai.openai.length, calls);
      assert.match(await panel.textContent('#auto-note'), /Skipped your own line|does not look like a question/);
      const list = await lines(panel);
      assert.equal(list.at(-2).text, 'Sounds good, thanks everyone.');
      assert.deepEqual([list.at(-1).who, list.at(-1).mine], ['Me', true]);
    });

    await step('a late correction does not add a line', async () => {
      const count = (await lines(panel)).length;
      const calls = ai.openai.length;
      await meet((id) => window.fixture.setText(id, 'Can you walk us through the roll-out plan?'), rileyId);
      await sleep(2500);
      assert.equal((await lines(panel)).length, count);
      assert.equal(ai.openai.length, calls);
    });

    await step('a re-drawn caption stays one line', async () => {
      ai.nextOpenAI = 'Yes, it was approved last week.';
      const calls = ai.openai.length;
      const id = await meet(() => window.fixture.speak('Avery Chen', 'Is the budget for the new team approved yet?', 120));
      // Redraw early, while the caption is still short ("Is the"), and again later.
      await sleep(150);
      await meet((blockId) => window.fixture.redraw(blockId), id);
      await sleep(400);
      await meet((blockId) => window.fixture.redraw(blockId), id);
      await waitForCard(panel, 'Auto · Avery Chen', ai.nextOpenAI);
      const budget = (await lines(panel)).filter((l) => l.text.startsWith('Is the'));
      assert.deepEqual(
        budget.map((l) => l.text),
        ['Is the budget for the new team approved yet?'],
      );
      await sleep(2500);
      assert.equal(ai.openai.length, calls + 1, 'the question is answered once');
    });

    await step('turning captions off and on adds no duplicate lines', async () => {
      const count = (await lines(panel)).length;
      const calls = ai.openai.length;
      await meet(() => window.fixture.captions(false));
      await waitFor(async () => (await status(panel)).sub === 'Captions are off', 'captions off');
      await meet(() => window.fixture.captions(true));
      await waitFor(async () => (await status(panel)).sub.startsWith('Google Meet ·'), 'captions on again');
      await sleep(3000);
      assert.equal((await lines(panel)).length, count);
      assert.equal(ai.openai.length, calls);
    });

    await step('answers a picked line with Gemini', async () => {
      await setSettings(panel, settings({ provider: 'gemini' }));
      ai.nextGemini = 'Kickoff is tomorrow at 10 AM.';
      const kickoff = (await lines(panel)).find((l) => l.text === 'Kickoff is at 10 AM.');
      await panel.click(`#transcript .line[data-id="${kickoff.id}"] [data-action="answer"]`);
      await waitForCard(panel, 'Avery Chen', ai.nextGemini);
      const call = ai.gemini.at(-1);
      assert.equal(
        call.url,
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse',
      );
      assert.equal(call.headers['x-goog-api-key'], 'AIza-test');
      assert.deepEqual(call.body.generationConfig, { maxOutputTokens: 4000, thinkingConfig: { thinkingLevel: 'low' } });
      assert.match(call.body.systemInstruction.parts[0].text, /interview or meeting/);
      assert.match(call.body.contents[0].parts[0].text, /Answer:\nAvery Chen: Kickoff is at 10 AM\.$/);
    });

    await step('answers my own question from the Ask box', async () => {
      ai.nextGemini = 'They asked about the rollout plan and the budget.';
      await panel.fill('#ask-input', 'What did they ask so far?');
      await panel.press('#ask-input', 'Enter');
      await waitForCard(panel, 'You asked', ai.nextGemini);
      const user = ai.gemini.at(-1).body.contents[0].parts[0].text;
      assert.match(user, /My question: What did they ask so far\?$/);
      assert.match(user, /Riley Park: Can you walk us through the rollout plan\?/);
    });

    await step('the same question again costs no new request', async () => {
      const calls = ai.gemini.length;
      await panel.fill('#ask-input', 'What did they ask so far?');
      await panel.press('#ask-input', 'Enter');
      await waitFor(async () => (await panel.textContent('#answers .card .card-meta')).includes('asked before: no new request'), 'the reused answer');
      assert.equal((await cards(panel))[0].answer, 'They asked about the rollout plan and the budget.');
      assert.equal(ai.gemini.length, calls);
    });

    await step('"Answer in" Tiếng Việt asks again, in Vietnamese', async () => {
      assert.equal(await panel.isChecked('input[name="answer-language"][value="auto"]'), true);
      await panel.click('#answer-language label:has(input[value="vi"])');
      await waitFor(async () => (await panel.evaluate(() => chrome.storage.local.get('settings'))).settings.answerLanguage === 'vi', 'the saved language');
      const calls = ai.gemini.length;
      ai.nextGemini = 'Họ đã hỏi về kế hoạch triển khai và ngân sách.';
      await panel.fill('#ask-input', 'What did they ask so far?');
      await panel.press('#ask-input', 'Enter');
      await waitForCard(panel, 'You asked', ai.nextGemini);
      assert.equal(ai.gemini.length, calls + 1, 'a new language is a new request');
      assert.match(ai.gemini.at(-1).body.systemInstruction.parts[0].text, /Always reply in Vietnamese/);
      await panel.click('#answer-language label:has(input[value="auto"])');
      await waitFor(async () => (await panel.evaluate(() => chrome.storage.local.get('settings'))).settings.answerLanguage === 'auto', 'the saved language');
    });

    await step('a new answer is scrolled into view, older ones collapse, and a card can collapse and expand', async () => {
      await panel.$eval('.scroll', (el) => (el.scrollTop = 0));
      ai.nextGemini = 'The budget is two million.';
      await panel.fill('#ask-input', 'What is the budget?');
      await panel.press('#ask-input', 'Enter');
      await waitForCard(panel, 'You asked', ai.nextGemini);
      await waitFor(
        () =>
          panel.$eval('#answers .card', (el) => {
            const box = el.getBoundingClientRect();
            const view = el.closest('.scroll').getBoundingClientRect();
            return box.top >= view.top - 1 && box.top < view.bottom;
          }),
        'the new card in view',
      );
      const open = await panel.$$eval('#answers .card', (els) => els.map((el) => !el.classList.contains('collapsed')));
      assert.deepEqual(open, [true, ...open.slice(1).map(() => false)]);
      assert.ok(open.length > 1);
      const toggle = '#answers .card [data-action="toggle"]';
      await panel.click(toggle);
      assert.equal(await panel.$eval('#answers .card .card-answer', (el) => el.checkVisibility()), false);
      assert.equal(await panel.getAttribute(toggle, 'aria-expanded'), 'false');
      await panel.click(toggle);
      assert.equal(await panel.$eval('#answers .card .card-answer', (el) => el.checkVisibility()), true);
      assert.equal(await panel.getAttribute(toggle, 'aria-expanded'), 'true');

      // Clicking an old, collapsed question opens its answer and scrolls to it.
      const old = '#answers .card:nth-child(2)';
      assert.equal(await panel.$eval(`${old} .card-answer`, (el) => el.checkVisibility()), false);
      await panel.$eval('.scroll', (el) => (el.scrollTop = 0));
      await panel.click(`${old} .card-question`);
      assert.equal(await panel.$eval(`${old} .card-answer`, (el) => el.checkVisibility()), true);
      // Only one answer is open at a time.
      const openNow = await panel.$$eval('#answers .card', (els) => els.map((el) => !el.classList.contains('collapsed')));
      assert.deepEqual(openNow, openNow.map((_, i) => i === 1));
      await panel.click(`#answers .card:first-child [data-action="toggle"]`);
      assert.equal(await panel.$eval(`${old} .card-answer`, (el) => el.checkVisibility()), false);
      await waitFor(
        () =>
          panel.$eval(old, (el) => {
            const box = el.getBoundingClientRect();
            const view = el.closest('.scroll').getBoundingClientRect();
            return box.top >= view.top - 1 && box.top < view.bottom;
          }),
        'the old card in view',
      );
    });

    await step('shows a clear error for a rejected key', async () => {
      ai.geminiStatus = 400;
      await panel.click('#answer-latest');
      await waitFor(async () => (await cards(panel))[0]?.error.includes('Google Gemini rejected the API key'), 'the error card');
      assert.deepEqual((await cards(panel))[0].buttons, ['Retry', 'Settings']);
      ai.geminiStatus = 200;
    });

    await step('answers text sent by the right-click menu', async () => {
      ai.nextGemini = 'About two weeks.';
      await panel.evaluate(async () => {
        const win = await chrome.windows.getCurrent();
        const [tab] = await chrome.tabs.query({ url: 'https://meet.google.com/*' });
        await chrome.storage.session.set({
          pendingAsk: { text: 'How long is the review?', tabId: tab.id, windowId: win.id, at: Date.now() },
        });
      });
      await waitForCard(panel, 'Selected text', ai.nextGemini);
      assert.match(ai.gemini.at(-1).body.contents[0].parts[0].text, /Selected text: How long is the review\?$/);
      await screenshot(panel, 'panel-meet.png');
    });

    console.log('Knowledge base');

    await step('adds .md, .docx and .pdf files, and pasted text', async () => {
      await panel.click('.topbar [data-action="open-knowledge"]');
      await waitFor(() => panel.isVisible('#view-knowledge'), 'the knowledge base screen');
      assert.equal(await panel.isVisible('#kb-empty'), true);
      ai.pdfText = 'Sam Rowan. Backend developer. 5 years of Python and Go.';
      await panel.setInputFiles('#kb-files', [
        { name: 'resume.md', mimeType: 'text/markdown', buffer: Buffer.from('# Sam Rowan\n\nI led the payments team at Acme for 3 years.') },
        {
          name: 'projects.docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          buffer: makeDocx([['Project: Payments migration'], ['I moved ', '12 services to Kubernetes.']]),
        },
        { name: 'cv.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 fake resume') },
      ]);
      await waitFor(async () => (await panel.textContent('#kb-status')).startsWith('Added'), 'the files to be added');
      assert.equal(await panel.textContent('#kb-status'), 'Added resume.md.\nAdded projects.docx.\nAdded cv.pdf.');
      const pdfCall = ai.gemini.at(-1);
      assert.match(pdfCall.url, /models\/gemini-3\.8-flash:generateContent$/);
      const [pdfPart] = pdfCall.body.contents[0].parts;
      assert.deepEqual(pdfPart, { inline_data: { mime_type: 'application/pdf', data: Buffer.from('%PDF-1.4 fake resume').toString('base64') } });

      await panel.fill('#kb-paste-title', 'Prepared answers');
      await panel.fill('#kb-paste-text', 'Why Acme: I like building payment systems.');
      await panel.click('#kb-paste-add');
      await waitFor(async () => (await panel.$$('#kb-list .kb-item')).length === 4, 'four documents');
      // The list is small; each document's text has its own storage key.
      const stored = await panel.evaluate(async () => {
        const { knowledge } = await chrome.storage.local.get('knowledge');
        const texts = await chrome.storage.local.get(knowledge.docs.map((doc) => `kbdoc:${doc.id}`));
        return knowledge.docs.map((doc) => ({ ...doc, text: texts[`kbdoc:${doc.id}`] }));
      });
      assert.ok(stored.every((doc) => doc.words > 0));
      assert.deepEqual(
        stored.map((doc) => [doc.name, doc.text]),
        [
          ['resume.md', '# Sam Rowan\n\nI led the payments team at Acme for 3 years.'],
          ['projects.docx', 'Project: Payments migration\nI moved 12 services to Kubernetes.'],
          ['cv.pdf', 'Sam Rowan. Backend developer. 5 years of Python and Go.'],
          ['Prepared answers', 'Why Acme: I like building payment systems.'],
        ],
      );
      await screenshot(panel, 'panel-knowledge.png');
      await panel.click('#close-knowledge');
      assert.match(await panel.textContent('#kb-line'), /^Knowledge base: 4 documents · \d+ words$/);
    });

    await step('answers use the knowledge base first, as a lead line and bullets', async () => {
      ai.nextGemini = 'I led the payments migration at Acme.\n- Moved 12 services to Kubernetes\n- Worked 3 years on the payments team\n- Used Python and Go every day';
      await panel.fill('#ask-input', 'Tell me about your biggest project');
      await panel.press('#ask-input', 'Enter');
      await waitForCard(panel, 'You asked', ai.nextGemini);
      const system = ai.gemini.at(-1).body.systemInstruction.parts[0].text;
      assert.match(system, /Always look in the sources first/);
      assert.match(system, /<notes>/);
      assert.match(system, /<source id="S\d+" doc="projects\.docx">\nProject: Payments migration\nI moved 12 services to Kubernetes\.\n<\/source>/);
      assert.match(system, /<source id="S\d+" doc="cv\.pdf">/);
      assert.match(system, /<source id="S\d+" doc="Prepared answers">/);
      const layout = await panel.$eval('#answers .card .card-answer', (el) => ({
        lead: [...el.querySelectorAll(':scope > p')].map((p) => p.textContent),
        bullets: [...el.querySelectorAll('li')].map((li) => li.textContent),
      }));
      assert.deepEqual(layout, {
        lead: ['I led the payments migration at Acme.'],
        bullets: ['Moved 12 services to Kubernetes', 'Worked 3 years on the payments team', 'Used Python and Go every day'],
      });
      await screenshot(panel, 'panel-bullets.png');
    });

    await step('the card shows the matching notes word for word, or "Not in your notes"', async () => {
      ai.nextGemini = 'I moved 12 services to Kubernetes.\n- It was the payments migration at Acme';
      await panel.fill('#ask-input', 'What was your payments migration project?');
      await panel.press('#ask-input', 'Enter');
      await waitForCard(panel, 'You asked', ai.nextGemini);
      const notes = await panel.$eval('#answers .card .card-notes', (el) => ({
        visible: el.checkVisibility(),
        title: el.querySelector('summary').textContent,
        items: [...el.querySelectorAll('.card-note')].map((n) => [n.querySelector('span').textContent, n.querySelector('p').textContent]),
      }));
      assert.deepEqual(notes, {
        visible: true,
        title: 'From your notes (1)',
        items: [['projects.docx', 'Project: Payments migration\nI moved 12 services to Kubernetes.']],
      });
      assert.match(ai.gemini.at(-1).body.systemInstruction.parts[0].text, /Always look in the sources first/);

      ai.nextGemini = 'Kafka is a durable event log.\n- Producers write events, consumers read them\n- (Not in your notes)';
      await panel.fill('#ask-input', 'How does Kafka work?');
      await panel.press('#ask-input', 'Enter');
      await waitFor(async () => (await cards(panel))[0]?.question === 'How does Kafka work?' && (await cards(panel))[0].buttons.includes('Copy'), 'the Kafka answer');
      const general = await panel.$eval('#answers .card', (el) => ({
        badge: el.querySelector('.card-answer p.not-in-notes')?.textContent,
        notesShown: el.querySelector('.card-notes').checkVisibility(),
      }));
      assert.deepEqual(general, { badge: 'Not in your notes', notesShown: false });
      await screenshot(panel, 'panel-notes.png');
    });

    await step('an answer from the notes cites its sources, and its quotes are checked word for word', async () => {
      const system = ai.gemini.at(-1).body.systemInstruction.parts[0].text;
      const id = /<source id="(S\d+)" doc="projects\.docx">/.exec(system)[1];
      ai.nextGemini = [
        `I moved 12 services to Kubernetes in the payments migration. [${id}]`,
        `- It was the payments migration project [${id}]`,
        '- I also wrote the runbooks (general)',
        '',
        'Evidence:',
        `[${id}] "I moved 12 services to Kubernetes"`,
        `[${id}] "I moved 40 services to Nomad"`,
      ].join('\n');
      await panel.fill('#ask-input', 'Which project are you most proud of?');
      await panel.press('#ask-input', 'Enter');
      await waitFor(
        async () => panel.$eval('#answers .card', (el) => el.querySelector('.card-evidence').checkVisibility()).catch(() => false),
        'the evidence box',
      );
      const card = await panel.$eval('#answers .card', (el) => ({
        lead: el.querySelector('.card-answer p.lead').childNodes[0].textContent,
        cites: [...el.querySelectorAll('.card-answer .cite')].map((c) => [c.textContent, c.title]),
        answerHasEvidence: /Evidence/.test(el.querySelector('.card-answer').textContent),
        summary: el.querySelector('.card-evidence summary').textContent,
        tone: el.querySelector('.card-evidence').dataset.tone,
        items: [...el.querySelectorAll('.card-evidence .evidence')].map((li) => [
          li.dataset.status,
          li.querySelector('.evidence-head').textContent,
          li.querySelector('blockquote').textContent,
        ]),
        notesShown: el.querySelector('.card-notes').checkVisibility(),
      }));
      assert.deepEqual(card, {
        lead: 'I moved 12 services to Kubernetes in the payments migration.',
        cites: [
          [id, 'From your notes: projects.docx'],
          [id, 'From your notes: projects.docx'],
        ],
        answerHasEvidence: false,
        summary: 'Evidence from your notes (1 of 2 quotes found)',
        tone: 'warn',
        items: [
          ['found', `${id} projects.docx · ✓ found word for word`, '“I moved 12 services to Kubernetes”'],
          ['not-found', `${id} projects.docx · ⚠ not found in your notes`, '“I moved 40 services to Nomad”'],
        ],
        notesShown: false,
      });
      // Copy gives only the words to say.
      await panel.evaluate(() => {
        window.__copied = null;
        navigator.clipboard.writeText = async (text) => {
          window.__copied = text;
        };
      });
      await panel.click('#answers .card [data-action="copy"]');
      assert.equal(
        await waitFor(() => panel.evaluate(() => window.__copied), 'the copied text'),
        'I moved 12 services to Kubernetes in the payments migration.\n- It was the payments migration project\n- I also wrote the runbooks (general)',
      );
      await screenshot(panel, 'panel-evidence.png');
    });

    await step('a big knowledge base sends only the best passages, in the message', async () => {
      await panel.click('#kb-line');
      const filler = Array.from({ length: 120 }, (_, i) => `Note ${i}: weekly meeting notes about lunch and office plans.`.padEnd(600, ' .'));
      const big = [...filler.slice(0, 60), 'At Globex I built a fraud detection model with 97% precision.', ...filler.slice(60)].join('\n\n');
      await panel.setInputFiles('#kb-files', [{ name: 'big-notes.txt', mimeType: 'text/plain', buffer: Buffer.from(big) }]);
      await waitFor(async () => (await panel.textContent('#kb-index-status')).startsWith('Search index ready'), 'the search index');
      await panel.click('#close-knowledge');
      ai.nextGemini = 'I built a fraud model at Globex.\n- 97% precision';
      await panel.fill('#ask-input', 'Tell me about fraud detection');
      await panel.press('#ask-input', 'Enter');
      await waitForCard(panel, 'You asked', ai.nextGemini);
      const call = ai.gemini.at(-1);
      const system = call.body.systemInstruction.parts[0].text;
      const user = call.body.contents[0].parts[0].text;
      assert.doesNotMatch(system, /<notes>\n/, 'passages are not in the system prompt');
      assert.match(user, /^<notes>\n<source id="S1" doc="/);
      assert.match(user, /fraud detection model with 97% precision/);
      assert.ok(user.length < big.length / 4, `sent ${user.length} of ${big.length} characters`);
      assert.match(await panel.textContent('#answers .card .card-meta'), /note passages sent · first words in \d+\.\d s/);
    });

    await step('the knowledge base can be turned off and documents removed', async () => {
      await panel.click('#kb-line');
      await panel.uncheck('#kb-enabled');
      await waitFor(async () => (await panel.textContent('#kb-line')).startsWith('Knowledge base: off'), 'the off state');
      await panel.click('#kb-list .kb-item:first-child [data-kb-action="remove"]');
      await waitFor(async () => (await panel.$$('#kb-list .kb-item')).length === 4, 'four documents');
      await panel.click('#close-knowledge');
      ai.nextGemini = 'Sure.';
      await panel.fill('#ask-input', 'Anything else?');
      await panel.press('#ask-input', 'Enter');
      await waitForCard(panel, 'You asked', 'Sure.');
      assert.doesNotMatch(ai.gemini.at(-1).body.systemInstruction.parts[0].text, /<notes>/);
    });

    console.log('Microsoft Teams');
    const teams = (fn, ...args) => mt.evaluate(fn, ...args);

    await step('connects to a Teams meeting and asks for captions', async () => {
      await mt.goto('https://teams.microsoft.com/v2/');
      const s = await waitFor(async () => {
        const current = await status(panel);
        return current.title === 'Weekly sync' && current.sub === 'Captions are off' && current;
      }, 'the Teams status', 12000);
      assert.match(s.hint, /Language and speech/);
    });

    let aliceId;
    await step('auto-answers as soon as the next person speaks', async () => {
      await setSettings(panel, settings({ autoAnswer: true }));
      await teams(() => window.fixture.captions(true));
      await waitFor(async () => (await status(panel)).sub === 'Microsoft Teams · 0 caption lines', 'captions on, no lines');
      await sleep(1200);
      ai.nextOpenAI = 'We can ship on Friday.';
      aliceId = await teams(() => window.fixture.speak('Alice Nguyen', 'When can we ship the new version?', 100));
      await sleep(900);
      const calls = ai.openai.length;
      await teams(() => window.fixture.say('Bob Lee', 'I think'));
      await waitForCard(panel, 'Auto · Alice Nguyen', ai.nextOpenAI);
      assert.equal(ai.openai.length, calls + 1);
      assert.match(ai.openai.at(-1).body.messages[1].content, /Meeting: Weekly sync/);
      assert.match(ai.openai.at(-1).body.messages[1].content, /Alice Nguyen: When can we ship the new version\?/);
    });

    await step('a question split over two caption lines gets one answer', async () => {
      ai.nextOpenAI = 'I have run Kubernetes in production for 3 years.';
      const calls = ai.openai.length;
      await teams(() => window.fixture.say('Alice Nguyen', 'So tell me about'));
      await sleep(700);
      await teams(() => window.fixture.speak('Alice Nguyen', 'your experience with Kubernetes.', 100));
      await waitForCard(panel, 'Auto · Alice Nguyen', ai.nextOpenAI);
      await sleep(1500);
      assert.equal(ai.openai.length, calls + 1, 'one request for the whole turn');
      assert.match(
        ai.openai.at(-1).body.messages[1].content,
        /New:\nAlice Nguyen: So tell me about\nAlice Nguyen: your experience with Kubernetes\.$/,
      );
      assert.equal((await cards(panel))[0].question, 'So tell me about\nyour experience with Kubernetes.');
    });

    await step('after a long pause, the lines with no answer are asked again with the question', async () => {
      ai.nextOpenAI = 'The hardest part was moving the data without downtime.';
      const calls = ai.openai.length;
      await teams(() => window.fixture.say('Alice Nguyen', "Let's move on to your last project."));
      await waitFor(async () => /does not look like a question/.test(await panel.textContent('#auto-note')), 'the lead-in skipped');
      await sleep(1000);
      await teams(() => window.fixture.say('Alice Nguyen', 'What was the hardest part?'));
      await waitForCard(panel, 'Auto · Alice Nguyen', ai.nextOpenAI);
      assert.equal(ai.openai.length, calls + 1);
      // The Kubernetes question was answered already, so it is only context.
      const user = ai.openai.at(-1).body.messages[1].content;
      assert.match(user, /New:\nAlice Nguyen: Let's move on to your last project\.\nAlice Nguyen: What was the hardest part\?$/);
      assert.match(user, /Earlier:[\s\S]*your experience with Kubernetes\.\nNew:/);
      assert.equal((await cards(panel))[0].question, "Let's move on to your last project.\nWhat was the hardest part?");
    });

    await step('my own captions (by my profile name) are not auto-answered', async () => {
      const calls = ai.openai.length;
      await teams(() => {
        window.fixture.say('Sam Rowan', 'Do we need a design review?');
        window.fixture.say('Bob Lee', 'Okay.');
      });
      await sleep(4000);
      assert.equal(ai.openai.length, calls);
      const own = (await lines(panel)).find((l) => l.text === 'Do we need a design review?');
      assert.deepEqual([own.who, own.mine], ['Me', true]);
    });

    await step('a reused row becomes a new line', async () => {
      ai.nextOpenAI = 'Testing takes two weeks.';
      await teams((id) => window.fixture.reuse(id, 'Carol Diaz', 'What is the timeline for testing?'), aliceId);
      await waitForCard(panel, 'Auto · Carol Diaz', ai.nextOpenAI);
      const texts = (await lines(panel)).map((l) => `${l.who}: ${l.text}`);
      assert.ok(texts.includes('Alice Nguyen: When can we ship the new version?'), texts.join(' | '));
      assert.ok(texts.includes('Carol Diaz: What is the timeline for testing?'), texts.join(' | '));
    });

    await step('lines stay after the list drops old rows', async () => {
      const before = (await lines(panel)).length;
      await teams(() => [1, 2, 3].forEach((id) => window.fixture.drop(id)));
      await sleep(1500);
      assert.equal((await lines(panel)).length, before);
    });

    await step('"Your name in meetings" marks my lines', async () => {
      await panel.click('.topbar [data-action="open-settings"]');
      await waitFor(() => panel.isVisible('#view-settings'), 'the settings screen');
      await panel.fill('#my-name', 'Bob Lee');
      await panel.press('#my-name', 'Tab');
      await waitFor(
        () => panel.evaluate(async () => (await chrome.storage.local.get('settings')).settings.myName === 'Bob Lee'),
        'the name to be saved',
      );
      ai.nextOpenAI = 'OK';
      await panel.click('#test-key');
      await waitFor(async () => (await panel.textContent('#settings-status')).startsWith('It works'), 'the key test result');
      await screenshot(panel, 'panel-settings.png');
      await panel.click('#close-settings');
      await waitFor(async () => {
        const bob = (await lines(panel)).filter((l) => l.text === 'Okay.');
        return bob.length && bob.every((l) => l.who === 'Me' && l.mine);
      }, "Bob's lines to become mine");
      await screenshot(panel, 'panel-teams.png');
    });

    await step('the meeting record keeps every line and downloads as Markdown', async () => {
      await waitFor(async () => /recording · \d+/.test(await panel.textContent('#record-count')), 'the record count');
      // The Google Meet call before this one has its own record.
      const records = await panel.$$eval('#record-pick option', (els) => els.map((el) => el.textContent));
      assert.ok(records.length >= 2, records.join(' | '));
      assert.match(records[0], /^● .*Weekly sync/);
      const [download] = await Promise.all([panel.waitForEvent('download'), panel.click('#record-download')]);
      assert.match(download.suggestedFilename(), /^\d{4}-\d{2}-\d{2} \d{4} Weekly sync\.md$/);
      const md = readFileSync(await download.path(), 'utf8');
      assert.match(md, /^# Weekly sync\n/);
      assert.match(md, /- \*\*Platform:\*\* Microsoft Teams/);
      assert.match(md, /- \*\*Participants:\*\* .*Alice Nguyen/);
      // Rows that Teams dropped from its list, and my own lines, are in the file.
      assert.match(md, /When can we ship the new version\?/);
      assert.match(md, /Do we need a design review\?/);
      assert.match(md, /What is the timeline for testing\?/);
    });

    await step('Summarize uses the cheap summary model and adds the summary to the file', async () => {
      ai.nextOpenAI =
        '### Overview\nThe team planned the release.\n### Action items\n- [ ] Carol Diaz: plan testing\n### Diagram\n[topic] Release => [decision] Ship on Friday\n[decision] Ship on Friday => [action] Carol Diaz: plan testing\n[topic] Release => [question] Who tells support?';
      const calls = ai.openai.length;
      panel.once('dialog', (dialog) => {
        assert.match(dialog.message(), /gpt-5\.4-nano/);
        assert.match(dialog.message(), /input tokens in 1 request/);
        dialog.accept();
      });
      const [download] = await Promise.all([panel.waitForEvent('download'), panel.click('#record-summarize')]);
      assert.equal(ai.openai.length, calls + 1);
      const { body } = ai.openai.at(-1);
      assert.equal(body.model, 'gpt-5.4-nano');
      assert.equal(body.max_completion_tokens, 3000);
      assert.match(body.messages[0].content, /You summarize meeting transcripts/);
      assert.match(body.messages[1].content, /\] Alice Nguyen: When can we ship the new version\?/);
      const md = readFileSync(await download.path(), 'utf8');
      assert.ok(md.indexOf('## Summary') < md.indexOf('## Transcript'));
      assert.match(md, /- \[ \] Carol Diaz: plan testing/);
      assert.match(md, /_Summary by gpt-5\.4-nano/);
      assert.match(md, /```mermaid\nflowchart LR/);
      await waitFor(async () => /Summary and diagram added/.test(await panel.textContent('#record-status')), 'the summary status');
      await screenshot(panel, 'panel-record.png');
    });

    await step('the record downloads as one HTML file with the summary, a drawn diagram and the transcript', async () => {
      await panel.click('#record-format label:last-of-type');
      await waitFor(async () => (await panel.textContent('#record-download')) === 'Download .html', 'the HTML button');
      const [download] = await Promise.all([panel.waitForEvent('download'), panel.click('#record-download')]);
      assert.match(download.suggestedFilename(), / Weekly sync\.html$/);
      const html = readFileSync(await download.path(), 'utf8');
      const page = await context.newPage();
      const errors = [];
      page.on('console', (msg) => msg.type() === 'error' && errors.push(msg.text()));
      await page.setContent(html);
      assert.equal(await page.textContent('h1'), 'Weekly sync');
      assert.equal(await page.locator('.diagram svg .node').count(), 4);
      assert.equal(await page.locator('.diagram svg .link').count(), 3);
      assert.match(await page.textContent('body'), /When can we ship the new version\?/);
      assert.deepEqual(errors, []);
      await screenshot(page, 'report.png');
      await page.setViewportSize({ width: 390, height: 800 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'fits a phone');
      await page.close();
      await panel.click('#record-format label:first-of-type');
    });

    await step('light web client (teams.live.com): asks which name is mine', async () => {
      await setSettings(panel, settings({ autoAnswer: true }));
      await mt.goto('https://teams.live.com/light-meetings/launch?p=test&anon=true');
      await waitFor(async () => (await status(panel)).sub === 'Captions are off', 'the light client, captions off', 12000);
      await teams(() => window.fixture.captions(true));
      await waitFor(async () => (await status(panel)).sub.startsWith('Microsoft Teams ·'), 'captions on');
      await sleep(1200);
      await teams(() => window.fixture.say('Ray (Guest)', 'Hello everyone.'));
      await waitFor(() => panel.isVisible('#whoami'), 'the "Which name is you?" picker');
      await panel.click('#whoami-names .chip[data-name="Ray (Guest)"]');
      await waitFor(async () => (await lines(panel)).some((l) => l.text === 'Hello everyone.' && l.mine), 'my line');
      ai.nextOpenAI = 'Q: What are microservices?\nMicroservices split one app into small services.\n- Each service owns its data\n- They talk over HTTP or queues';
      await teams(() => window.fixture.say('Lê Thị Hoa', 'Keep Microsystems.'));
      await waitForCard(panel, 'Auto · Lê Thị Hoa', ai.nextOpenAI);
      const system = ai.openai.at(-1).body.messages[0].content;
      assert.match(system, /Context: Programming interview \(software engineering\)\./);
      assert.match(system, /Never ask back/);
      const rendered = await panel.$eval('#answers .card .card-answer', (el) => ({
        asked: el.querySelector('p.asked')?.textContent,
        lead: el.querySelector('p.lead')?.textContent,
        bullets: el.querySelectorAll('li').length,
      }));
      assert.deepEqual(rendered, {
        asked: 'Q: What are microservices?',
        lead: 'Microservices split one app into small services.',
        bullets: 2,
      });
      await screenshot(panel, 'panel-teams-light.png');
      const calls = ai.openai.length;
      await teams(() => window.fixture.say('Ray (Guest)', 'Can I ask a question first?'));
      await sleep(4000);
      assert.equal(ai.openai.length, calls, 'my own question is not auto-answered');
      assert.equal(await panel.isVisible('#whoami'), false);
    });

    console.log('Voice mode (German + English)');

    await step('listens to the meeting audio and keeps German and English words as spoken', async () => {
      await setSettings(panel, settings({ autoAnswer: true }));
      ai.nextSpeech = 'Ich glaube, we should check the logs first. Können wir das heute machen?';
      ai.nextOpenAI = 'Yes, we can check the logs today.';
      // A fake meeting tab: its "audio" is a tone that plays when told to.
      await panel.evaluate(() => {
        const ctx = new AudioContext();
        const dest = ctx.createMediaStreamDestination();
        const osc = ctx.createOscillator();
        osc.frequency.value = 220;
        const gain = ctx.createGain();
        gain.gain.value = 0;
        osc.connect(gain).connect(dest);
        osc.start();
        window.__speak = (seconds) => {
          const t = ctx.currentTime + 0.3;
          gain.gain.setValueAtTime(0.4, t);
          gain.gain.setValueAtTime(0, t + seconds);
        };
        // A fake microphone. 'echo': it hears the meeting (same sound, same
        // time). 'own': it hears only my own voice, a different tone.
        const micDest = ctx.createMediaStreamDestination();
        const micOsc = ctx.createOscillator();
        micOsc.frequency.value = 330;
        const micGain = ctx.createGain();
        micGain.gain.value = 0;
        micOsc.connect(micGain).connect(micDest);
        micOsc.start();
        window.__micMode = 'echo';
        window.__speakMic = (seconds) => {
          const t = ctx.currentTime + 0.3;
          micGain.gain.setValueAtTime(0.4, t);
          micGain.gain.setValueAtTime(0, t + seconds);
        };
        chrome.tabCapture.getMediaStreamId = async () => 'fake-stream-id';
        navigator.mediaDevices.getUserMedia = async (constraints) =>
          constraints?.audio?.mandatory?.chromeMediaSource === 'tab' || window.__micMode === 'echo'
            ? dest.stream.clone()
            : micDest.stream.clone();
      });
      await panel.click('#voice-toggle');
      await waitFor(() => panel.getAttribute('#voice-toggle', 'aria-pressed').then((v) => v === 'true'), 'listening');
      await waitFor(async () => /^Listening to audio · 0 lines$/.test((await status(panel)).sub), 'the listening status');
      await panel.evaluate(() => window.__speak(3));
      const line = await waitFor(
        async () =>
          panel.$$eval('#transcript .line', (els) =>
            els
              .map((el) => ({
                who: el.querySelector('.line-who').textContent,
                text: el.querySelector('.line-text').textContent,
                lang: el.querySelector('.lang').checkVisibility() ? el.querySelector('.lang').textContent : '',
              }))
              .find((l) => l.text === 'Ich glaube, we should check the logs first. Können wir das heute machen?'),
          ),
        'the voice line',
      );
      assert.deepEqual(line, { who: 'Meeting', text: ai.nextSpeech, lang: 'DE+EN' });
      assert.equal((await status(panel)).sub, 'Listening to audio · 1 line');
      assert.equal(await panel.isVisible('#whoami'), false, 'no name picker for audio lines');
      assert.equal(ai.speech.length, 1, 'one piece of speech, one request');
      const { form, headers } = ai.speech[0];
      assert.equal(headers.authorization, 'Bearer sk-test');
      assert.match(form, /name="model"\r\n\r\ngpt-4o-transcribe/);
      assert.match(form, /Spoken languages: German, English/);
      assert.match(form, /Never translate/);
      assert.match(form, /RIFF....WAVEfmt /s);
      assert.doesNotMatch(form, /name="language"/, 'the language is never fixed');
      // The voice line is a question from someone else: it is auto-answered.
      await waitForCard(panel, 'Auto · Meeting', ai.nextOpenAI);
      assert.match(ai.openai.at(-1).body.messages[1].content, /Meeting: Ich glaube, we should check the logs first/);
      await screenshot(panel, 'panel-voice.png');
      await panel.click('#voice-toggle');
      await waitFor(() => panel.getAttribute('#voice-toggle', 'aria-pressed').then((v) => v === 'false'), 'stopped');
      await waitFor(async () => !/Listening/.test((await status(panel)).sub), 'the captions status again');
    });

    await step('my microphone hearing the meeting (echo) adds no "Me" line', async () => {
      await setSettings(panel, settings({ autoAnswer: false, voiceMic: true }));
      ai.nextSpeech = 'Interessant, erzähl mal mehr darüber.';
      const before = ai.speech.length;
      const meetingLines = async () =>
        panel.$$eval('#transcript .line', (els) =>
          els.map((el) => ({ who: el.querySelector('.line-who').textContent, text: el.querySelector('.line-text').textContent })),
        );
      await panel.click('#voice-toggle');
      await waitFor(async () => /meeting \+ my microphone/.test(await panel.textContent('#voice-status')), 'mic on');
      // The fake mic is the same stream as the meeting: everything it hears is echo.
      await panel.evaluate(() => window.__speak(3));
      await waitFor(
        async () => (await meetingLines()).some((l) => l.who === 'Meeting' && l.text === ai.nextSpeech),
        'the meeting line',
      );
      await sleep(2000);
      // The echo is caught by sound, so it is never even sent to the API.
      assert.equal(ai.speech.length, before + 1, 'only the meeting piece is sent');
      const mine = (await meetingLines()).filter((l) => l.who === 'Me' || l.who.startsWith('Me · '));
      assert.deepEqual(mine, [], 'the echo is not my line');
      await panel.click('#voice-toggle');
      await waitFor(() => panel.getAttribute('#voice-toggle', 'aria-pressed').then((v) => v === 'false'), 'stopped');
    });

    await step('my own voice while the meeting is quiet is kept, marked as from the mic', async () => {
      ai.nextSpeech = 'Ja, ich schicke dir die Logs gleich.';
      const before = ai.speech.length;
      await panel.evaluate(() => {
        window.__micMode = 'own';
      });
      await panel.click('#voice-toggle');
      await waitFor(async () => /meeting \+ my microphone/.test(await panel.textContent('#voice-status')), 'mic on');
      await panel.evaluate(() => window.__speakMic(2.5));
      const line = await waitFor(
        async () =>
          panel.$$eval('#transcript .line', (els) =>
            els
              .map((el) => ({ who: el.querySelector('.line-who').textContent, text: el.querySelector('.line-text').textContent }))
              .find((l) => l.text === 'Ja, ich schicke dir die Logs gleich.'),
          ),
        'my mic line',
      );
      assert.equal(line.who, 'Me · mic');
      assert.equal(ai.speech.length, before + 1, 'one request, for the mic');
      await panel.click('#voice-toggle');
      await setSettings(panel, settings({ voiceMic: false }));
    });

    await step('a voice line gets the name of who spoke, from the Teams captions', async () => {
      await setSettings(panel, settings({ autoAnswer: false }));
      ai.nextSpeech = 'Wir sollten das Feature Flag erst morgen aktivieren, okay?';
      await panel.click('#voice-toggle');
      await waitFor(() => panel.getAttribute('#voice-toggle', 'aria-pressed').then((v) => v === 'true'), 'listening');
      await waitFor(async () => /names from captions/.test(await panel.textContent('#voice-status')), 'the captions note');
      // The meeting audio plays; Teams shows Anna's caption a little later, word by word.
      await panel.evaluate(() => window.__speak(3));
      await sleep(1200);
      await teams(() =>
        window.fixture.speak('Anna Weber', 'Wir sollten das Feature Flag erst morgen aktivieren, okay? Passt das für alle?', 250),
      );
      const line = await waitFor(
        async () =>
          panel.$$eval('#transcript .line', (els) =>
            els
              .map((el) => ({ who: el.querySelector('.line-who').textContent, text: el.querySelector('.line-text').textContent }))
              .find((l) => l.text === 'Wir sollten das Feature Flag erst morgen aktivieren, okay?' && l.who !== 'Meeting'),
          ),
        'the named voice line',
      );
      assert.equal(line.who, 'Anna Weber');
      await panel.click('#voice-toggle');
      await waitFor(() => panel.getAttribute('#voice-toggle', 'aria-pressed').then((v) => v === 'false'), 'stopped');
    });

    console.log(`\n${passed} steps passed.`);
  } finally {
    await context.close();
    rmSync(profile, { recursive: true, force: true });
  }
}

main().catch(() => {
  console.log(`\nFailed after ${passed} passing steps.`);
  process.exit(1);
});
