// Practice run. Opens Chrome with the extension loaded, a practice meeting,
// and the extension panel in its own window beside it.
//
//   npm run demo                 a Microsoft Teams weekly team sync: four people
//                                talk through live captions (updates, a
//                                decision, action items). Try the meeting
//                                record, Download .md and Summarize.
//   npm run demo -- --interview  a Google Meet practice interview: a mock
//                                interviewer asks common questions.
//
//   npm install                        once: gets Playwright
//   npx playwright install chromium    once, if Playwright has no Chromium yet
//
// Your API key, settings and knowledge base are kept in .demo-profile/ for
// the next run. Close the Chrome windows to stop.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROFILE = path.join(ROOT, '.demo-profile');
const INTERVIEW = process.argv.includes('--interview');
const DEMO = INTERVIEW
  ? { url: 'https://meet.google.com/mck-intv-iew', file: 'interview.html' }
  : { url: 'https://teams.microsoft.com/practice/weekly-sync', file: 'teams-meeting.html' };
const PAGE = readFileSync(path.join(ROOT, 'tools/demo', DEMO.file), 'utf8');
const INTERVIEW_CONTEXT = 'Programming interview (software engineering)';

const context = await chromium.launchPersistentContext(PROFILE, {
  channel: 'chromium', // extensions need the full Chromium build
  headless: false,
  viewport: null,
  args: [
    `--disable-extensions-except=${ROOT}`,
    `--load-extension=${ROOT}`,
    '--window-position=0,0',
    '--window-size=1020,900',
  ],
});

// Only the practice address is faked. Real Meet and Teams links still work.
await context.route(`${DEMO.url}**`, (route) =>
  route.request().resourceType() === 'document'
    ? route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: PAGE })
    : route.fulfill({ status: 204, body: '' }),
);

const worker = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
// Fit the meeting context to the practice run, and keep everything else
// (your key, models, knowledge base). The first interview run turns
// auto-answer on; the team meeting leaves it as it is.
await worker.evaluate(
  async ({ interview, interviewContext }) => {
    const { settings } = await chrome.storage.local.get('settings');
    const next = { ...settings, recordTranscript: true };
    next.context = interview ? interviewContext : 'General meeting';
    if (!settings && interview) next.autoAnswer = true;
    await chrome.storage.local.set({ settings: next });
  },
  { interview: INTERVIEW, interviewContext: INTERVIEW_CONTEXT },
);

const meeting = context.pages()[0] || (await context.newPage());
await meeting.goto(DEMO.url);
// The real side panel opens with a click on the toolbar icon, so for the
// practice run the panel gets its own window next to the meeting.
await worker.evaluate(() =>
  chrome.windows.create({
    url: chrome.runtime.getURL('panel/panel.html'),
    type: 'popup',
    width: 420,
    height: 900,
    left: 1030,
    top: 0,
  }),
);

console.log(
  INTERVIEW
    ? `Practice interview is open.

1. In the panel window: gear icon → paste your API key → Test key → back.
2. Optional: book icon → add your resume and notes (knowledge base).
3. In the meeting window: click "Next question". The answer appears in the
   panel a few seconds after the interviewer finishes.

Close the Chrome windows to stop.`
    : `Practice Teams meeting is open: "Weekly team sync", 4 people, 20 lines.

1. In the meeting window: click "Play all" (or "Next line" for one line).
   Captions are already on.
2. In the panel window: watch "Meeting record (recording · N)" go up.
3. Click "Download .md" to save the transcript.
4. Optional: gear icon → paste your API key → Test key → back.
   Then click "Summarize" (one cheap request with your key).
5. Click "Leave" in the meeting: the panel says the record was saved.

Meeting context is set to "General meeting". For the interview practice:
npm run demo -- --interview

Close the Chrome windows to stop.`,
);

await new Promise((resolve) => context.on('close', resolve));
