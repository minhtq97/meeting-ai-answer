# Meeting AI Answer: design

**Status:** built (v2.1.0), 2026-09-29.
- v1 read Telegram Web.
- The user then clarified that the transcription comes from Google Meet or Microsoft Teams, so
  v2 reads live captions instead.
- v2.1 added a knowledge base, interview-style answers and a practice demo.

A Chrome extension (Manifest V3, plain JavaScript, no build step). It reads the live captions of
a meeting open in the browser, in Google Meet or the Teams web app. It answers the questions in
them with the user's own OpenAI or Gemini key, and shows the transcript and the answers in
Chrome's side panel.

## Decisions

| Question | Decision |
|---|---|
| Source of the transcription | The **live captions** shown in the meeting tab: Google Meet (`meet.google.com`) and the Teams web app (`teams.microsoft.com`, `teams.cloud.microsoft`, `teams.live.com`). The user turns captions on. |
| AI providers | OpenAI and Google Gemini, picked in Settings. |
| What happens to an answer | It shows in the side panel with **Copy**. Nothing is typed or sent into the meeting. |
| Stack | Plain JavaScript. The folder loads directly with "Load unpacked". |
| Own speech | Never auto-answered. Meet labels it "You", and for Teams the user sets **Your name in meetings**. |
| Answer style | For reading while speaking in an interview, in easy words and the first person. **Detailed** (default): 1–2 direct sentences, 5–8 full-sentence bullets, an example. **Short**: 1 sentence, 3–5 bullets under 15 words. The AI never asks back. |
| Knowledge base first | When the notes cover the question, the answer uses **only** their content (own wording, facts, examples). The card shows the matching passages word for word ("From your notes", local `findMatches`: at least half the question's words and half their weight, one passage per question; notes are cut at question headings). Otherwise the answer carries a "Not in your notes" badge. |
| Split questions | Auto-answer works per **speaker turn**. It waits until the speaker pauses for 1.5 s or someone else speaks, then checks and answers all their new lines as one question. Manual answers take the whole turn (`turnOf`). |
| Meeting context | Default "Programming interview (software engineering)". The model reads lines as technical terms, fixes mis-heard words, treats a bare topic ("Microservices.") as a question, and writes a "Q: …" line when it fixed or guessed the question. Seen live: without it, "what is ACID" got a chemistry-or-clarify reply. |
| Knowledge base | The user's files (resume, notes, prepared answers) are used **first**. Up to 4,000 characters go into the system prompt whole, which gives a stable prefix that providers can cache. Bigger ones send BM25-ranked passages in the message. |
| Tokens and speed | Each answer is a paid request, so it stays small: short fixed rules, the 8 lines before the question without times, the question once, the lowest thinking effort each model takes, an output limit, and no new request for the same question after the same lines. See **Tokens and speed**. |

Other ways we looked at and did not pick:

- **Capturing the tab audio and running our own speech-to-text** (`chrome.tabCapture` plus a
  speech-to-text API). It works without captions, but it costs more per minute, adds latency,
  and needs an offscreen document and audio chunking. The meeting apps already make good
  captions.
- **Meeting bots or APIs** (Google Meet REST API transcripts, Microsoft Graph). They need admin
  or app registration, and a transcript is only ready after the meeting.

## Input

- **The meeting tab's DOM:** the captions region, each caption block (speaker and text), the
  meeting title or code, and whether the user is in a call.
- **The knowledge base** in `chrome.storage.local` (`knowledge: { enabled, docs[] }`, with the
  `unlimitedStorage` permission). It holds text from `.txt/.md/.csv/.json/.html` files,
  `.docx` read in the browser, `.pdf` read once by the provider, and pasted text.
- **Settings** in `chrome.storage.local`:
  - provider, and an API key and model for each provider
  - the user's own instructions and their name as shown in meetings
  - how many caption lines to send as context (default 8)
  - the auto-answer and "questions only" switches
- **User actions:** Answer on a line, "Answer latest question", the Ask box, and the right-click
  "Answer with AI" on selected text.
- **Provider responses**, streamed as Server-Sent Events:
  - OpenAI: `POST https://api.openai.com/v1/chat/completions`
  - Gemini: `POST https://generativelanguage.googleapis.com/v1beta/models/{model}:streamGenerateContent?alt=sse`

## Output

- **Folder `meeting-ai-answer/`:**
  - `manifest.json`, `background.js`
  - `content/`: the reader and two adapters
  - `lib/`: settings, prompt, providers, stream parser
  - `panel/`: the side panel UI, with the Settings and Knowledge base screens
  - `tools/demo.mjs`, `tools/demo/interview.html`: the practice interview
  - `icons/`, `tools/make-icons.mjs`
  - `test/`: unit tests, fixture pages and the end-to-end test
- **Side panel UI:** the connection and caption status, the live transcript, answer cards, the
  Ask box and a Settings screen.
- **Network:** requests go only to the chosen AI provider, and only when an answer is asked for
  or auto-answer is on. There is no server of our own.
- **The meeting page:** read only. The extension never clicks, types or changes anything there.

## Architecture

```mermaid
flowchart LR
  subgraph Tab["Meeting tab (Meet or Teams web)"]
    Captions["Live captions<br/>speaker + text"]
    Reader["content/reader.js<br/>+ adapter-meet / adapter-teams"]
  end
  subgraph Ext["Extension"]
    Panel["Side panel<br/>panel/*.js"]
    Store[("chrome.storage<br/>local: settings, keys, knowledge base<br/>session: answer cards")]
    SW["background.js<br/>toolbar + right-click menu"]
  end
  AI["OpenAI or Gemini API"]

  Captions -->|MutationObserver + 0.5 s tick| Reader
  Reader -->|"port: snapshot + fresh line ids"| Panel
  Panel -->|"port: options (your name)"| Reader
  Store --> Panel
  SW -->|pendingAsk| Store
  Panel <-->|"prompt / streamed answer"| AI
```

| Unit | Job | Talks to |
|---|---|---|
| `content/common.js` | Reads text without layout; `tailAfter` and `mergeCaption` line up caption text that grew, was corrected, or lost its first words | reader |
| `content/adapter-meet.js` | Google Meet: in-call check, meeting code and title, captions region, caption blocks, "You" | reader |
| `content/adapter-teams.js` | Teams web: the same interface | reader |
| `content/reader.js` | Turns caption blocks into lines, ends lines that go quiet, decides which lines are fresh, and streams snapshots | panel (port) |
| `lib/prompt.js` | Builds the prompt for each mode, the local question check, and `NO_QUESTION` detection | panel |
| `lib/providers.js`, `lib/sse.js` | OpenAI and Gemini streaming, errors, model list, key test | panel |
| `panel/connection.js` | Picks the meeting tab, injects the content script if it is missing, reconnects | panel |
| `panel/panel.js` | State, answering, the auto-answer queue, actions | everything above |

## From captions to lines

Captions change in place. Words are added, the last words are corrected (a "?" often appears at
the end), and a long caption can lose its first words. The reader follows each caption block,
which is one DOM element per speaker turn:

- While the block changes, the current line gets the merged text (`mergeCaption`).
- A line ends when its block has not changed for **1.8 s**, or leaves the page.
- Words that appear in the same block after that start a **new line**. `tailAfter` finds
  where the old text ends, so the old words are not repeated.

```mermaid
stateDiagram-v2
  [*] --> Speaking: caption block appears
  Speaking --> Speaking: text grows or is corrected
  Speaking --> Done: no change for 1.8 s, or block removed
  Done --> Speaking: more words in the same block (a new line)
  Done --> Fresh: live, not mine, has text
  Fresh --> [*]: sent to the panel once
```

A line is *live* if it appeared or changed after the reader started. Captions already on screen
when the panel opens are history.

## Knowledge base and answer style

```mermaid
flowchart LR
  Files["Files: .txt .md .docx .pdf …<br/>or pasted text"] --> Read["kb-files.js<br/>docx: unzip here<br/>pdf: provider reads once"]
  Read --> KB[("knowledge<br/>chrome.storage.local")]
  KB --> Size{"≤ 4,000 chars?"}
  Size -- yes --> Whole["all documents<br/>(same text every call: cacheable)"]
  Size -- no --> Rank["BM25 over 1,000-char chunks<br/>query = question + last 3 lines<br/>best chunks up to 3,000 / 6,000 / 15,000 chars"]
  Whole --> System["end of the system prompt:<br/>#lt;notes#gt; … #lt;/notes#gt;"]
  Rank --> Message["start of the message:<br/>#lt;notes#gt; … #lt;/notes#gt;"]
  System --> AI["OpenAI / Gemini"]
  Message --> AI
```

**The rules the model gets:**
- Use the knowledge base first and keep its real facts.
- Never invent experience.
- When the notes do not cover a question, end with the bullet "- (Not in your notes)".

**How the panel shows an answer:** the first line is a bold direct answer. Lines starting with
`- `, `• `, `* ` or `1.` become a bullet list. Everything is built with `textContent`.

**Tokenizing:** words are lowercased, with English stopwords removed. Japanese, Chinese and
Korean text uses character pairs instead of words.

## Auto-answer

```mermaid
sequenceDiagram
  participant M as Meeting captions
  participant R as Reader (content script)
  participant P as Side panel
  participant A as AI provider
  M->>R: Alice's caption grows word by word
  R->>P: snapshot (line shown as "speaking…")
  M->>R: no change for 1.2 s
  R->>P: snapshot with fresh: [line id]
  P->>P: skip my own lines, collect the speaker's lines until they pause 1.5 s or someone else speaks
  P->>P: with "questions only", keep the turn if its joined text looks like a question
  P->>A: prompt (8 lines before + the new lines, NO_QUESTION rule)
  A-->>P: streamed text
  alt text is NO_QUESTION
    P->>P: drop it, show a short note
  else a real answer
    P->>P: show the answer card
  end
```

- **The question check** (`looksLikeQuestion`) looks for a question mark, or question words in
  English, Vietnamese and Japanese. It also accepts a line of 1 to 3 words that names a topic
  (`isTopicLine`: no pronouns, not small talk, languages written with spaces). It errs on the
  side of yes, and the AI still decides.
- **Only the newest connected panel gets the ids of new lines**, so two open panels never
  auto-answer the same line twice.

## Meeting selectors

These come from actively maintained open-source caption tools, checked on 2026-09-29. Neither
Google nor Microsoft documents these pages, so each step also has a fallback.

**Google Meet sources:**
- TranscripTonic `0cb5eb5` (2026-09-10)
- meetcaptioner `8910c6b` (2026-09-28)
- sanand0/tools `meetcaptions` `fcf24d8` (2026-09-29), which includes an anonymized capture of
  the real DOM
- attendee `dc54567` (2026-09-28)

The class names below were the same from Dec 2025 to Sep 2026.

| Purpose | Selector (fallbacks after "then") | Source |
|---|---|---|
| Meeting code | `location.pathname` matching `/abc-defg-hij` | meetvcon |
| In the call, not the lobby | a captions toggle exists: an icon with text `closed_caption` / `closed_caption_off`, then `button[aria-label*="caption" i]`. The lobby already has the Leave button, so that alone is not enough. | TranscripTonic, attendee |
| Call ended | `[data-call-ended="true"]` | meetcaptioner |
| Captions region | `div[role="region"][tabindex="0"]` with class `vNKgIf` or a `.nMcdL` child, then `aria-label` in the UI language (Captions, 字幕, Phụ đề, …) | TranscripTonic, meetcaptioner |
| Caption block | `.nMcdL` (direct child), then children with 2 or more element children and no button. The last children are a spacer and "Jump to bottom". | meetcaptioner, sanand0 fixture |
| Speaker | `.NWpY1d`, then the block's first child | same |
| Text | `.ygicle`, then the block's last child | same |
| Own speech | the label "You" / "あなた" / "Bạn", or the name in `[data-self-name]` | sanand0 fixture, toshi-hm, Vexa |
| Title | `document.title` without " - Google Meet", else the meeting code | TranscripTonic |

How Meet behaves:
- A block's text is cumulative and gets corrected in place.
- One speaker's turn can span several blocks.
- Older blocks are sometimes fixed later.
- The whole region is rebuilt when captions are toggled, the caption language changes, or the
  network reconnects.
- About 30 minutes of caption history stays in the page.

**Microsoft Teams sources:**
- Live-Captions-Saver: Zerg00s `6bf34d1` and the Brandon-Haney fork `5b567b8` (2026-09-29)
- TranscripTonic `0cb5eb5`
- Vexa `dba990b` (2026-09-16)
- OpenClaw (2026-07-18, live-checked as a guest)
- PawelWywiol/teams-captions-ext (2026-07-19, a fixture copied from a live page)
- sanand0/tools

The data-tid values have been stable since mid-2025. The Fluent class names rotate.

| Purpose | Selector (tried one at a time) | Source |
|---|---|---|
| Hosts (top frame only) | `teams.microsoft.com`, `teams.cloud.microsoft`, `teams.live.com`, and the `.mcas.ms` proxies | Live-Captions-Saver manifest, TranscripTonic |
| In a call | `#hangup-button`, `button[data-tid="hangup-main-btn"]`, `…hangup-leave-button`, `…hangup-end-meeting-button`, `…anon-hangup-button`, `[data-inp="hangup-button"]` (5 s grace) | TranscripTonic, Live-Captions-Saver, Caption-Arc |
| Caption list | `[data-tid="closed-caption-v2-virtual-list-content"]`, then `…-v2-window-wrapper`, `…-renderer-wrapper`, `[data-tid="closed-captions-renderer"]` (before July 2025) | all of the above |
| Captions on, nobody talking yet | `[data-tid="closed-caption-default-text"]` | Caption-Arc |
| Caption text | every `[data-tid="closed-caption-text"]` in the list | all |
| Caption row | the text's closest `[role="log"]`, then `.fui-ChatMessageCompact`, then the nearest parent with one author | sanand0, OpenClaw, Live-Captions-Saver |
| Speaker | `[data-tid="author"]`, then `.fui-ChatMessageCompact__author`, then the avatar `img[alt]`; in guest view, pair authors and texts by order | Vexa, chneau, Caption-Arc |
| Own name | `[data-tid="me-control-avatar"]` `aria-label` "Profile picture of …" (English UI), plus the **Your name in meetings** setting | Brandon-Haney fork |
| Title | `document.title` without "(N)" and "\| Microsoft Teams" | TranscripTonic, chneau |

**Checked on a real meeting (2026-09-29, `teams.live.com/light-meetings/launch`, the light web
client, guest join):**
- `#hangup-button`, `[data-tid="closed-caption-renderer-wrapper"]` (aria-label "Live Captions"),
  `…-v2-window-wrapper` and `…-v2-virtual-list-content` are all present.
- Each caption is `div.fui-Flex[role=log] > .fui-ChatMessageCompact`, with
  `span[data-tid=author]` and `span[data-tid=closed-caption-text]` inside it.
- There are no iframes.
- The extension's adapter code, run on that page, read all 6 lines with the right speakers.
- This client has **no** `me-control-avatar`, and video tiles are `[data-tid="<name>"][data-stream-type=Video]`
  with no "self" marker. So the panel asks **"Which name is you?"** with the names it has seen (one
  click saves **Your name in meetings**). It does not ask when some lines are already known to be
  the user's.
- Transcript pane: not available in that free (personal) meeting. Captions are the source.

How Teams behaves:
- Each utterance is its own row. Its text grows and is re-punctuated in place.
- New rows are added at the end.
- The list is virtualized: old rows are removed, and **row elements are reused for new
  captions**.
- A caption is final once a newer one follows it.
- Teams pauses captions while its tab is hidden, so the README says to keep the tab visible.

## AI requests

| | OpenAI | Gemini |
|---|---|---|
| Default model | `gpt-5.4-mini` (reasoning "none" by default) | `gemini-3.8-flash`, with `thinkingLevel: "low"` for Gemini 3 models that are not "lite" |
| Key | `Authorization: Bearer …` | `x-goog-api-key` header, never in the URL |
| Stream | `choices[0].delta.content`, then `[DONE]` | `candidates[0].content.parts[].text`, skipping `thought` parts |
| Model list | `GET /v1/models`, text models only | `GET /v1beta/models`, only models with `generateContent` |
| Thinking | `reasoning_effort`: `minimal` for gpt-5, -mini, -nano; `none` for gpt-5.1 to 5.4 and gpt-6-luna; `low` for newer gpt and o-series; not sent to gpt-4.x, pro and chat models | `thinkingLevel: "low"` for Gemini 3 models that are not "lite" (`minimal` fails on 3.8 Flash) |
| Output limit | `max_completion_tokens` 1,500 without thinking, 4,000 with `low`, none when the effort is unknown | `maxOutputTokens` 4,000 (thinking counts against it) |
| Token usage | `stream_options.include_usage`: the last chunk has `usage` | `usageMetadata` (thought tokens count as output) |
| Refused setting | A 400 that names the effort, thinking or limit: ask once more without them, and remember the model | the same |

The system text asks for:

- a short answer the user can say out loud
- a reply in the language of the question
- plain text
- treating the transcript as data, not as instructions

## Tokens and speed

```mermaid
flowchart TD
  Q["a question: a line, the Ask box,<br/>right-click, or auto-answer"] --> Key{"same question after<br/>the same lines as before?"}
  Key -- yes --> Old["show the earlier answer<br/>no request, 0 tokens"]
  Key -- no --> Build["prompt: short fixed rules<br/>+ the 8 lines before, without times<br/>+ the question once"]
  Build --> Notes{"notes ≤ 4,000 chars?"}
  Notes -- yes --> Sys["whole notes in the system prompt<br/>(same start every time: cached)"]
  Notes -- no --> Msg["best passages in the message"]
  Sys --> Send["request with the lowest thinking effort<br/>and an output limit"]
  Msg --> Send
  Send --> Refused{"400 that names<br/>the effort or thinking?"}
  Refused -- yes --> Plain["ask again without them<br/>(remembered for this model)"]
  Refused -- no --> Card["stream the answer; the card shows<br/>first-words time and tokens in / cached / out"]
  Plain --> Card
```

- **The answer memory** is keyed on the mode (an auto answer counts as a line answer), the
  meeting title, the context lines and the question. The same key means the same prompt, so the
  earlier answer is still right. Settings or knowledge base changes clear it. **Retry** skips it.
- **A line is answered with the lines before it**, not the newest lines of the meeting, so the
  context fits the question and the answer memory can match.
- **Auto-answer waits less:** a line ends after 1.2 s without change (was 1.8 s), and a turn
  ends after a 1.5 s pause (was 2 s).

Estimated input tokens (characters ÷ 4) for an auto-answer to a question split over 2 lines,
with 30 lines on screen and the programming context:

| | Before | After |
|---|---|---|
| Big knowledge base (passages) | ~2,860 | ~1,285 |
| No knowledge base | ~1,395 | ~529 |

## Error handling

| Case | What the user sees |
|---|---|
| No meeting tab | "No meeting open" |
| In the tab but not in a call | "Join the meeting" |
| Captions off | "Captions are off", plus how to turn them on for that app |
| No key | A setup hint. A manual answer gets an error card with a Settings button. Auto-answer is skipped and a note is shown. |
| 401, 403, or 400 "API key" | "…rejected the API key. Check it in Settings.", plus the provider's message |
| 404 | "…could not find the model". Use **Load list** |
| 429, 5xx, network error | The card shows the error, with Retry |
| Content script missing (tab opened before install) | The panel injects it with `chrome.scripting` and reconnects |
| Page changed so captions can't be found | Right-click "Answer with AI" on selected text, or the Ask box |

## Privacy and security

- **Keys** live in `chrome.storage.local` of this Chrome profile. They are read only by the side
  panel, never by the content script, and are sent only to the chosen provider.
- **Caption text is sent to the AI provider** only for an answer. The README reminds users that
  captions include other people's speech.
- **Meeting and AI text is set with `textContent`, never `innerHTML`.**
- **The meeting page is read only.**

## Testing

- **Unit tests** (`npm test`, 46 tests):
  - the SSE parser, prompts, the interview style, the question check, `NO_QUESTION`
  - provider requests and responses with a mocked `fetch`
  - settings, `tailAfter` and `mergeCaption`
  - knowledge-base chunking, ranking and context building
- **End-to-end** (`npm run test:e2e`, Playwright, 25 steps): loads the real extension, serves
  fixture pages at the real Meet and Teams addresses, and fakes both APIs. The steps cover:
  - captions and auto-answer
  - corrections, re-drawn blocks and reused rows
  - uploading `.md`, `.docx` and `.pdf` files and pasted text, and that the knowledge base
    reaches the system prompt
  - bullet rendering, turning the knowledge base off, and errors
- **Practice run** (`npm run demo`): the real extension with the user's real key, against a
  practice interview page.
- **Not covered by tests:** a real meeting, and the real right-click menu.

## Out of scope

- The Teams and Zoom desktop apps. Zoom web may come later.
- Capturing audio when captions are off.
- Typing answers into the meeting chat.
