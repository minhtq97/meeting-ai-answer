# Meeting AI Answer — User Guide

Version 2.3.0

This guide shows how to install the extension, record a whole Microsoft Teams (or Google Meet)
meeting, save it as a Markdown file, and summarize it with your own AI key.

---

## 1. What you need

- **Google Chrome** 116 or newer (or another Chromium browser, like Edge or Brave).
- **The meeting open in the browser.** The Teams desktop app is not supported. Open the meeting
  link in Chrome and pick **Continue on this browser**.
- **An API key** from one of these (only needed for answers and summaries, not for recording):
  - OpenAI: <https://platform.openai.com/api-keys>
  - Google Gemini: <https://aistudio.google.com/apikey>

---

## 2. Install the extension

1. Unzip `meeting-ai-answer-2.3.0.zip`. You get a folder named `meeting-ai-answer`.
2. Open `chrome://extensions` in Chrome.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and pick the `meeting-ai-answer` folder.
5. Click the puzzle icon in the toolbar and **pin** Meeting AI Answer.
6. Click its icon. The **side panel** opens on the right.

> Keep the folder where it is. Chrome loads the extension from it each time. To update, replace
> the folder and click the reload icon on the extension card in `chrome://extensions`.

---

## 3. Add your API key (attach your AI token)

1. In the side panel, click the **gear icon** (Settings).
2. **AI provider:** pick **OpenAI** or **Google Gemini**.
3. **API key:** paste your key.
4. Click **Test key**. You should see **"It works"**.
5. **Model** is used for live answers. **Summary model** is used for meeting summaries.

| Setting | OpenAI default | Gemini default | Why |
|---|---|---|---|
| Model (answers) | `gpt-5.4-mini` | `gemini-3.8-flash` | fast enough to read during the meeting |
| Summary model | `gpt-5.4-nano` | `gemini-3.5-flash-lite` | the cheapest model, speed does not matter |

Your key is saved only in this Chrome profile. It is sent only to the provider you picked.
The extension has no server of its own.

---

## 3b. Practice first (optional, needs Node.js 20+)

From the extension folder, run `npm install` once, then `npm run demo`. Chrome opens a
practice **Teams** meeting, "Weekly team sync", with four people, and the panel beside it.

1. Click **Play all** in the meeting. Captions are already on.
2. In the panel, watch **Meeting record (recording · N)** go up.
3. Click **Download .md**. Then add your key and try **Summarize**.
4. Click **Leave**. The panel says how many lines were saved.

`npm run demo -- --interview` opens the practice job interview (Google Meet) instead.

---

## 4. Record a whole meeting

1. Join the meeting in Chrome.
2. **Turn on live captions.** The extension reads the captions, so this step is required.
   - **Teams:** **More (…)** → **Language and speech** → **Turn on live captions**.
   - **Google Meet:** click **CC** at the bottom, or press `c`.
3. Click the extension icon to open the side panel. The dot at the top turns **green**.
4. Under **Meeting record**, check that **Record the whole meeting** is on (it is on by default).
   The title shows **(recording · N)**, where N is the number of lines saved.
5. Keep the panel open until the meeting ends.

What gets saved:

- **Every line from everyone**, with the speaker's name and the time.
- Your own lines too (shown with your name, or as **Me**).
- All lines from start to end. The **Live transcript** box shows only the newest 40 lines, but
  the record keeps all of them.

When you leave the call, the panel shows **"Meeting record saved: N lines"**.

### Important

| Do | Why |
|---|---|
| Keep the side panel open | Nothing is recorded while the panel is closed. |
| Keep the meeting tab visible | Teams stops showing captions in a hidden tab. |
| Keep captions on | No captions means no lines. |
| Tell people you record | The record holds what everyone said. Follow your company's rules. |

---

## 5. Download the transcript as a `.md` or `.html` file

1. Under **Meeting record**, pick a meeting in the list. The one recording now has a **●**.
2. Pick the **File type**: **Markdown**, or **HTML** to open it in any browser.
3. Click **Download .md** or **Download .html**.

The file goes to your Downloads folder, named like `2026-10-20 1002 Weekly sync.md`:

```markdown
# Weekly sync

- **Platform:** Microsoft Teams
- **Date:** 2026-10-20
- **Time:** 10:02 – 10:47 (45 min)
- **Participants:** Alice Nguyen, Bob Lee, Me
- **Caption lines:** 312

> Made from live captions, which can mis-hear words.

## Transcript

**Alice Nguyen** · 10:02
When can we ship the new version?

**Bob Lee** · 10:03
I think Friday.
```

You can download a record at any time, also during the meeting. Give the file to any AI tool
(ChatGPT, Claude, Gemini…) later to summarize it, or use **Summarize** below.

---

## 6. Summarize with your own key (at a low cost)

1. Pick the meeting under **Meeting record**.
2. Click **Summarize + diagram**.
3. A box shows the model, the estimated input tokens, and the number of requests. Click **OK**
   to go on, or **Cancel**.
4. Wait for **"Summary and diagram added and downloaded"**. Click **Stop** to cancel while it runs.

The new `.md` file has a **Summary** section above the transcript:

```markdown
## Summary

### Overview
The team planned the release for Friday.

### Key points
- …

### Decisions
- …

### Action items
- [ ] Carol Diaz: plan testing (due Thursday)

### Open questions
- …

_Summary by gpt-5.4-nano · 9,840 in / 410 out tokens._
```

It also has a **Diagram** of how topics led to decisions, action items and open questions. The
`.md` file holds it as Mermaid (GitHub, Notion and Obsidian draw it), the `.html` file as a picture.

The summary is saved with the record, so a later download includes it too.

### How the cost is kept low

- **A cheap model:** the **Summary model** in Settings, separate from the answer model.
- **A short transcript:** one line per speaker turn, and a time only at the start of a turn.
- **One request** for a meeting up to about 30,000 tokens (around 2 hours).
- **A long meeting** is sent in parts of about 12,000 tokens. Each part gets short notes, and
  one last request joins them. It stops at the first error, so you pay for no extra requests.
- **You see the cost first:** the token estimate is shown before anything is sent.

**Summary language:** it follows **Answer in** on the main panel. **Auto** uses the language
of the meeting, and **English** or **Tiếng Việt** always uses that language.

---

## 7. Manage records

- The **last 50 meetings** are kept. Older ones are removed.
- **Delete** removes the picked record from this browser. It cannot be undone.
- Joining the **same Google Meet link again within 2 hours** continues the same record. A later
  call gets a new record.
- Turn off **Record the whole meeting** to stop saving. Turn it on again to continue.

---

## 8. Troubleshooting

| You see | Try |
|---|---|
| "No meeting open" | Open the meeting in this Chrome window, not the Teams desktop app. |
| "Captions are off" | Turn on live captions in the meeting (step 4). |
| "Can't read the meeting" | Reload the meeting tab. |
| The line count stops going up | Show the meeting tab (Teams pauses hidden tabs), and check that captions are on. |
| No **Meeting record** list | No meeting was recorded yet. Join a meeting with captions on and the panel open. |
| Summarize says "Add your API key" | Add the key in Settings (step 3). |
| "rejected the API key" | Check the key and click **Test key**. |
| "could not find the model" | In Settings, click **Load list** and pick a model your key can use for **Summary model**. |
| "rate limit or quota reached (429)" | Wait a moment, or check the billing for your key. |

---

## 9. Privacy

- **Records** are kept only in this Chrome profile, until you delete them.
- A record is sent to your AI provider **only when you click Summarize**.
- **Your API key** is kept only in this Chrome profile and is sent only to that provider.
- Captions include what other people say. Tell people when you record, and follow your
  company's rules on recording and AI tools.

For all other features (live answers, auto-answer, knowledge base), see `README.md`.
