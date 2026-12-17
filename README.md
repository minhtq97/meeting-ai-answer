# Meeting AI Answer

A Chrome extension that reads the **live captions** of a **Google Meet** or **Microsoft Teams**
meeting in your browser, and answers the questions people ask with **your own OpenAI or Google
Gemini API key**.

- The live transcript and the answers appear in Chrome's **side panel**, next to the meeting.
- **Answers are made for interviews:** a direct answer, then easy bullet points, written as you
  speaking, so you can glance at them and answer.
- **Fast and cheap:** a short prompt, the lowest thinking level each model takes, and no new
  request for a question you already asked. Each card shows how many tokens it used.
- **Your knowledge base comes first.** Add your resume, project notes and prepared answers, and
  the AI builds answers from your real facts. It marks answers that are not in your notes.
- You can answer any caption line, the latest question, or your own question about the meeting.
- **Auto-answer** can answer new questions from other people as soon as they finish talking.
- **Meeting record:** every caption line from everyone is saved for the whole meeting. Download
  it as a Markdown (`.md`) file, and summarize it with your own key and a cheap model.
- It works with Google Meet (`meet.google.com`) and the Teams web app (`teams.microsoft.com`,
  `teams.cloud.microsoft`, `teams.live.com`). The Teams desktop app is not supported: open the
  meeting in Chrome instead.

New here? The step-by-step user guide is [GUIDE.md](GUIDE.md).

The design is in
[docs/superpowers/specs/2026-09-29-meeting-ai-answer-design.md](docs/superpowers/specs/2026-09-29-meeting-ai-answer-design.md).

<img src="docs/images/panel.png" alt="The side panel: live transcript lines and answer cards" width="340">

*The side panel, from the end-to-end test against a fake Google Meet page.*

## Install

1. Open `chrome://extensions` in Chrome (version 116 or newer).
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick this `meeting-ai-answer` folder.
4. Pin the extension, then click its icon. The side panel opens.

No build step or `npm install` is needed to use it.

## Try it first: practice Teams meeting

Run a practice meeting on your computer before a real one:

```bash
npm install && npm run demo
```

Playwright needs Node.js 20 or newer. If it says Chromium is missing, run
`npx playwright install chromium` once.

Chrome opens with the extension loaded and two windows:

- **A practice meeting** that looks like Microsoft Teams: a "Weekly team sync" with four
  people (Linh, David, Sara and you). They talk through live captions about a release, a
  design decision and action items. Click **Play all**, or **Next line** for one line. You can
  also pick a person and type anything they should say. **Leave** ends the call.
- **The extension panel** next to it. Watch **Meeting record** count the lines, then click
  **Download .md**. Add your key (gear icon) to try **Summarize** and the answers.

The practice run sets **Meeting context** to *General meeting*. For the old practice
interview (Google Meet, a mock interviewer asks common interview questions), run:

```bash
npm run demo -- --interview
```

Your key and knowledge base are kept in `.demo-profile/`, so you only add them once. That
folder is in `.gitignore`.

## Add your API key

1. In the side panel, click the gear icon to open **Settings**.
2. Pick **OpenAI** or **Google Gemini** and paste your key. You can get one here:
   - OpenAI: <https://platform.openai.com/api-keys>
   - Gemini: <https://aistudio.google.com/apikey>
3. Click **Test key**. You should see "It works".

The default models are `gpt-5.4-mini` and `gemini-3.8-flash`. Click **Load list** to see every
model your key can use. Each provider keeps its own key and model, so you can switch between
them.

## Add your knowledge base

Click the **book icon** in the panel. Then:

- **Add files:** `.txt`, `.md`, `.docx`, `.pdf`, `.csv`, `.json` or `.html`. Good choices are
  your resume, a list of your projects with numbers, answers you prepared, and the job
  description.
- **Or paste text** and give it a title.

How it works:

- **Answers use only your notes when they cover the question.** They keep your own wording,
  facts, numbers and examples, and add no outside information. The AI must not invent
  experience.
- **Notes first, with evidence:** your notes go to the AI as numbered sources (`S1`, `S2`, …).
  The AI must look there first, put the source after each point it took from your notes
  (a small **S2** tag; hover it to see the file), and end with the exact words it relied on.
  The card shows them in **Evidence from your notes**, and checks each quote against your
  notes on your computer: **✓ found word for word**, or **⚠ not found in your notes** when the
  AI quoted something your notes do not say. Points not from your notes are marked
  *(general)*. **Copy** leaves out the tags and the evidence.
- **From your notes:** when an answer has no evidence of its own, the card shows the matching
  passages from your knowledge base word for word. They come from a search on your computer, so they appear at
  once. Your notes are cut at each question (`Q12 …`, a heading, or a line that ends with `?`),
  so a passage shows one question and its answer.
- **Not in your notes:** when your notes do not cover a question, the answer is a general one
  and carries a red **Not in your notes** badge, so you know to be careful.
- **PDF:** a PDF is read **once**, when you add it, by the AI provider you picked, so add your
  key first. `.docx` is read in the browser.
- **Size:** up to 4,000 characters (about 700 words) are sent whole with each answer. A bigger
  knowledge base, even millions of words, sends only the parts that best match the question:
  about 500, 1,000 or 2,500 words, picked with **Sent with each answer**.
- **On or off:** turn it off with **Use my knowledge base in answers**, and remove documents
  with **Remove**.

## Voice mode: German and English mixed

Meet and Teams captions understand **one** spoken language. When people mix German and English
in one sentence, the captions translate or garble the other language. Voice mode fixes this:

1. Join the meeting. **Then** click the extension icon while the meeting tab is in front. Chrome
   lets the extension hear a tab only after you click its icon on that tab, and it forgets this
   when the page changes (for example, when you go from the lobby into the call).
2. Click **Listen to audio (German + English)** in the side panel. Or press **Alt+Shift+L** on the
   meeting tab: it opens the panel and starts listening in one step.
3. The extension listens to the meeting tab's sound, cuts it at pauses, and sends each piece
   to the speech model of your provider. You still hear the meeting as normal.
4. Each line keeps every word in the language it was said in, and shows a badge:
   **DE**, **EN** or **DE+EN**.

```
meeting tab audio  ->  cut at pauses  ->  gpt-4o-transcribe / Gemini  ->  transcript line
                       (long turns: at a      "never translate, keep each word's language"
                        pause between         + names and terms + what was said just before
                        sentences)
```

- **Who speaks:** keep the meeting's captions on too. Each voice line then gets the name of the
  person whose captions cover most of its time (captions show up about 1.2 s late, which is
  taken into account). The words come from voice mode, the name from the captions, so names
  are right even when the caption text is garbled. Without captions, lines say **Meeting**.
- **Captions are optional.** Answers, auto-answer and the meeting record work with these lines too.
- **Your microphone:** turn on **Also write down my microphone** to add your own lines (they are
  never auto-answered). Use headphones, so the meeting sound does not get into the microphone.
  The first time, Chrome asks for the microphone in a new tab.
- **No fake "Me" lines:** without headphones, the microphone hears the meeting from your speakers.
  Echo is caught by **sound** before anything is sent: when the microphone's loudness rises and
  falls with the meeting audio a moment later, that piece is dropped (this works even when the
  echo would be written in other words, like "Interesting" -> "Interessant"). Lines from the
  microphone are marked **Me · mic**. A mic line is also dropped when the meeting said the same
  words at the same time. Talking over someone while the speakers are loud can be dropped too;
  headphones avoid all of this. The
  microphone also needs more and louder sound than the meeting audio, and a short line the
  model was not sure of (OpenAI) is dropped, so a breath or a keyboard click does not become
  "Interessant.".
- **Models:** in Settings, **Speech model**. OpenAI `gpt-4o-transcribe` is the most exact
  (about $0.006 per minute of speech), `gpt-4o-mini-transcribe` costs half. With Gemini, your
  Gemini model listens to the audio.
- **Other languages:** change **Spoken languages** in Settings, for example `German, English, Vietnamese`.
- **Names and terms:** add people's names and product words in Settings (for example
  `Jürgen, Siobhan, Kubernetes, SAP S/4HANA`). The speech model then spells them right.
- If a piece fails because the provider is busy (429) or has a server error, it is sent once more.
- Words that speech models invent for silence ("Vielen Dank fürs Zuschauen", "Untertitel der
  Amara.org-Community") are removed.
- If Chrome says *"Extension has not been invoked for the current page"*, go to the meeting tab,
  click the extension icon once, and press **Listen** again (or press **Alt+Shift+L**).
- Pieces with more words than the audio can hold, and phrases models invent for silence, are dropped.

## Answer language

Under **Answer latest question**, pick the language of the answers:

- **Auto** (the default): the AI answers in the language of the question.
- **English:** always answer in English, even when the meeting is in Vietnamese.
- **Tiếng Việt:** always answer in Vietnamese, even when the meeting is in English. Technical
  terms like "microservices" or "REST API" stay in English.

You can switch at any time during the meeting. The next answer uses the new language.

## Other settings

**Answer length:** **Detailed** (the default) gives 1–2 direct sentences, 5–8 full-sentence
bullets, and a real example. **Short** gives one sentence and 3–5 short bullets.

**Meeting context** tells the AI what the meeting is about. The default is *Programming
interview (software engineering)*, and there are presets for frontend, backend, data and DevOps.
Pick *General meeting* for other meetings. With a context, the AI:

- reads words as technical terms ("what is ACID" means database transactions, not chemistry)
- fixes words the captions mis-hear ("Keep Microsystems" is probably "microservices")
- treats a line that only names a topic, like "Dependency injection", as a question
- shows the question it understood on a first line starting with **Q:**
- never asks you to clarify, but answers the most likely meaning
- adds a short code block when they ask for code

Two more settings help a lot:

- **Your instructions** are added to every request. For example: *The interview is for
  a senior backend role.* You can also change the answer style here, for
  example *Give only 3 bullets*.
- **Your name in meetings** is your name as Teams shows it in captions. Your own lines are then
  never auto-answered. Google Meet already marks them as "You". In Teams, the panel also asks
  **"Which name is you?"** the first time, so one click sets it.

## Speed and cost

Every answer is a paid request to your provider, so the extension keeps each one small:

- **A short prompt:** short fixed rules, the 8 caption lines before the question (no times),
  and the question only once. A typical answer with a big knowledge base sends about 1,300
  input tokens instead of 2,900 before.
- **Little thinking:** each model gets the lowest thinking level it accepts, so the first words
  come sooner. `gpt-5.4-mini` does not think; Gemini 3 thinks at "low". If a model does not take
  the setting, the extension asks again without it and remembers that model.
- **Caching:** a small knowledge base is sent as the same text each time, first in the prompt.
  OpenAI caches a repeated start of a prompt from 1,024 tokens, and Gemini does the same above
  a size that depends on the model. Cached tokens are faster and cost less.
- **A question you already asked** after the same caption lines shows the earlier answer at
  once, with *asked before: no new request*. **Retry** asks again.
- **A limit on answer length** stops a runaway answer. If an answer hits it, the card says *cut
  short at the token limit*.

Each card shows the time to the first words and the tokens used, for example
*1,285 (1,024 cached) in / 310 out tokens*.

To spend even less: use **Short** answers, keep **Only lines that look like questions** on,
send **Small** parts of a big knowledge base, and pick a mini, nano or flash model.

## Use it

1. Join the meeting in Chrome and **turn on captions**:
   - **Google Meet:** click the **CC** button at the bottom, or press `c`.
   - **Teams:** click **More (…)**, then **Language and speech**, then **Turn on live captions**.
2. Click the extension icon. The status turns green, and the live transcript fills in as people
   speak.
3. Get an answer in any of these ways:
   - **Answer latest question**
   - **Answer** on any line in the transcript
   - the **Ask** box at the bottom, for your own question about the meeting (for example
     *"Summarize what they asked so far"*)
   - select text on the meeting page, right-click, then **Answer with AI**
4. Read the answer, or click **Copy**.

### Auto-answer

With **Auto-answer new questions** on, what someone else says goes to the AI when they finish
their turn: after about 1.5 seconds of silence, or when someone else (you too) starts talking.

- **Questions split over several lines are answered as one.** Teams and Meet start a new caption
  line when the speaker pauses, so *"So tell me about…"* and *"…your experience with
  Kubernetes"* can be two lines. All the lines of the turn are checked and answered together.
  **Answer** on a line and **Answer latest question** also take the whole turn.

- **Only lines that look like questions** is on by default. The extension first checks the line
  for a question mark or a question word (English, Vietnamese and Japanese), so it calls the AI
  far less often. Turn it off to let the AI judge every line, which catches more but costs more.
- If there is no real question, nothing is shown. There is only a short note.
- Captions that were already on screen when you opened the panel are not auto-answered.

The extension reads the meeting only while the side panel is open. Keep the meeting tab
visible: Teams pauses captions while its tab is hidden.

## Meeting record

While the side panel is open, the extension saves **every caption line from everyone** for the
whole meeting, in this browser. The live transcript in the panel shows only the newest lines;
the record keeps all of them, also lines that Teams removes from its caption list.

Under **Meeting record** in the panel:

- **Record the whole meeting** is on by default. Turn it off to save nothing.
- **Pick a record:** the meeting that is recording now has a ● in front. The last 50 meetings
  are kept. Joining the same Google Meet again within 2 hours continues its record.
- **File type:** **Markdown** (for notes apps, GitHub or another AI tool) or **HTML** (one file that
  opens in any browser, also offline, and can be printed).
- **Download .md** or **Download .html** saves the record, for example a Markdown file like `2026-10-20 1002 Weekly sync.md`:

  ```markdown
  # Weekly sync

  - **Platform:** Microsoft Teams
  - **Date:** 2026-10-20
  - **Time:** 10:02 – 10:47 (45 min)
  - **Participants:** Alice Nguyen, Bob Lee, Me
  - **Caption lines:** 312

  ## Transcript

  **Alice Nguyen** · 10:02
  When can we ship the new version?

  **Bob Lee** · 10:03
  I think Friday.
  ```

  Give this file to any AI tool to summarize it later, or use **Summarize + diagram**.
- **Summarize + diagram** sends the record to your AI provider with **your own API key** (from Settings),
  adds a summary (overview, key points, decisions, action items, open questions) and a
  **diagram** of how topics led to decisions, tasks and open questions at the top of the file, and downloads it again. It first shows how many tokens it will send, and asks.
- **The diagram** is Mermaid in the `.md` file (GitHub, Notion and Obsidian draw it) and a picture
  in the `.html` file. If the AI gives no usable diagram, the status says so.
- **Delete** removes a record from this browser.

**Summaries cost little:**

- They use the **Summary model** in Settings, a separate model from the one for answers. The
  defaults are the cheapest ones: `gpt-5.4-nano` and `gemini-3.5-flash-lite`.
- The transcript is sent in a short form: one line per speaker turn, and a time only at the
  start of a turn.
- A meeting up to about 30,000 tokens (around 2 hours) takes **one request**. A longer one is
  sent in parts of about 12,000 tokens; each part gets short notes, and one last request joins
  the notes. It stops at the first error, so you pay for no more requests.
- The summary is in the language set in **Answer in** (Auto: the language of the meeting).

The record is made only while the side panel is open, like the live transcript. When the
meeting ends, the panel says how many lines were saved.

## Privacy

- **Your API key** is stored only in this Chrome profile (`chrome.storage.local`). It is sent
  only to the provider you picked. Scripts in the meeting pages cannot read it, but it is not
  encrypted: someone who can use this Chrome profile can read it.
- **Caption text** is sent to that provider only when an answer is asked for, or by
  auto-answer. The prompt holds the 8 lines said before the question by default; change this
  with **Caption lines sent as context**.
- **Your knowledge base** is stored only in this Chrome profile, and goes to your AI provider
  with each answer.
- The captions include what other people say. Follow your company's rules on AI tools and
  recording, and tell people when that is required.
- Some interviews do not allow AI help. Check before you use it.
- **Answer cards** are kept in session storage, which is cleared when Chrome closes.
- **Meeting records** are kept in this Chrome profile (`chrome.storage.local`) until you delete
  them. They go to your AI provider only when you click **Summarize**. A record holds what
  everyone said: tell people when you record, and follow your company's rules.
- The extension has no server of its own. Its pages can connect only to OpenAI and Google Gemini
  (set in `manifest.json`).

## Troubleshooting

| You see | Try |
|---|---|
| "No meeting open" | Open the meeting in this Chrome window. The Teams desktop app is not supported. |
| "Captions are off" | Turn on captions in the meeting (see **Use it** above). |
| "Can't read the meeting" | Reload the meeting tab. This happens with tabs opened before the extension was installed or reloaded. |
| Captions are on but no lines appear | Meet or Teams may have changed their page. Select caption text, right-click, then use **Answer with AI**, or type the question in the Ask box. |
| My own questions get answered | Click your name in **Which name is you?** in the panel, or fill in **Your name in meetings** in Settings exactly as Teams shows it (for a guest: the name you typed, for example "Ray"). |
| "rejected the API key" | Check the key in Settings and click **Test key**. |
| "could not find the model" | Click **Load list** in Settings and pick a model. |

## Development

```bash
npm test
```

Runs the unit tests with Node's built-in test runner (Node 18 or newer, no dependencies).

```bash
npm install && npx playwright install chromium && npm run test:e2e
```

Runs the end-to-end test. It loads the real extension into Chromium, serves the fake meeting
pages in `test/fixtures/` at the real Meet and Teams addresses, and fakes the OpenAI and Gemini
APIs. Add `HEADED=1` to watch it, or `E2E_SCREENSHOTS=<dir>` to save screenshots.

```bash
npm run icons
```

Redraws `icons/*.png`.

| Path | What it is |
|---|---|
| `manifest.json`, `background.js` | Manifest V3 setup, toolbar button, right-click menu |
| `content/` | Reads captions: `reader.js` plus one adapter each for Google Meet and Teams |
| `lib/` | Settings, prompt, OpenAI/Gemini client, stream parser, knowledge base (`knowledge.js`, `kb-files.js`), meeting record and summary (`transcript.js`) |
| `panel/` | The side panel UI |
| `test/` | Unit tests, fixture pages and the end-to-end test |
| `tools/demo.mjs`, `tools/demo/` | The practice Teams meeting (`npm run demo`) and interview (`npm run demo -- --interview`) |
