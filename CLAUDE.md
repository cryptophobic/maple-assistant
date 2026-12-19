# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A personal voice assistant for one user on one Mac: a global hotkey opens a conversation, the
assistant talks back, and (next) controls apps, windows and the IDE. Everything runs locally.
The conversation is in **English** on purpose — app and tool names are pronounced correctly.
The assistant is **Maple**, a fox (`PERSONA` in `brain/prompt.ts`, the Rive avatar); the system
prompt also holds a spoken user guide she explains from when asked how to use her — keep it in
step with the tools and hotkeys.

Built so far: the voice loop, the avatar, workspace tools (apps, windows, JetBrains IDEs),
Spotify, YouTube, and a daily check-in that keeps a journal. Not designed yet: analysing the
journal over time.

## Commands

Node comes from nvm (`.nvmrc`); a fresh shell needs `nvm use`.

```bash
npm run llm          # start LM Studio's server and load the chat model (not automatic after a reboot)
npm run dev          # the app with hot reload; starts services/audio itself if it is not running
npm run build        # typecheck + production bundle into out/
npm start            # run the production bundle
npm run typecheck
npm test                                              # node:test, runs the .ts files directly
node --test src/main/brain/voice-session.test.ts      # one file
node --test --test-name-pattern "barge-in" "src/**/*.test.ts"
node scripts/smoke.ts ["a line" ...]                  # brain end-to-end against the real LLM and audio server, no mic (YouTube only prints the video it would play)
JOURNAL_DIR=/tmp/j node scripts/smoke.ts --checkin "a line" ...   # the same, as a check-in; writes a journal entry
npm run spotify:login   # connect a Spotify account (also happens on first use of a Spotify tool)
npm run audio        # the audio server alone (first run: venv + ~340 MB of model files)
```

There is no linter. `scripts/smoke.ts` prints per-turn latency and is the quickest way to judge a
prompt, model or tool change.

To exercise the real window without a person, start it with a recorded file as the microphone
and drive it over CDP:
`npx electron-vite dev --remoteDebuggingPort 9333 --noSandbox -- --use-fake-device-for-media-stream --use-fake-ui-for-media-stream --use-file-for-fake-audio-capture=/abs/mic.wav%noloop`
(`--noSandbox` is needed only for Chromium to read that file).

## Architecture

Three processes, all on the host — nothing is containerized, because the models need the Apple
GPU and the tools need macOS itself:

```
Electron renderer  (src/renderer)   mic + Silero VAD, playback, avatar
      │ IPC (src/shared/protocol.ts, bridged by src/preload)
Electron main      (src/main)       the brain: VoiceSession, tools, adapters
      ├─ HTTP → LM Studio :1234            LLM (OpenAI-compatible)
      └─ HTTP → services/audio :8880       Whisper STT + Kokoro TTS (OpenAI-compatible, Python)
```

**One turn:** the renderer's VAD cuts one utterance and sends it as a WAV → `VoiceSession`
(`src/main/brain/voice-session.ts`) transcribes it, streams the LLM reply, and `SentenceSpeaker`
sends each sentence to TTS while the model is still generating the next → PCM frames go back, one
per sentence, and are played in order. Speaking over the assistant (barge-in) stops playback in
the renderer at once and aborts the turn in main.

Things that are deliberate and easy to break:

- **The history holds what was actually spoken, plus the tool calls that ran.** A reply cut off
  by the user is remembered as far as it got. The tool calls are not optional: with a history in
  which it "did" things without calling anything, the model stopped calling tools (3 of 5
  goodbyes came without `end_conversation`, each followed by 20 s of runaway generation). System
  prompt + history stay byte-identical between turns so LM Studio's prefix cache holds; per-turn
  context belongs at the tail, never in the system prompt.
- **Ports, not providers.** `brain/ports.ts` defines `Llm`, `Stt`, `Tts`; `adapters/` implements
  them over OpenAI-compatible HTTP. A hosted stack (ElevenLabs, GCP) is another adapter — do not
  add provider abstractions beyond these three interfaces. `services/audio` extends the OpenAI
  speech API with `response_format: "pcm"` + `sample_rate`.
- **Tools run in main**, on the host: `brain/tools.ts` assembles them from `src/main/tools/`. The
  model is a local 12B — every tool added costs accuracy on the others, so keep them few, with
  flat parameters, and let the tool do the fuzzy work: names arrive as speech recognition heard
  them ("pie charm") and `tools/fuzzy.ts` matches them to real apps, projects and files. Errors
  are returned as text starting with `ERROR:` and listing the valid choices, so the model can
  recover or ask.
- **A tool turn is two LLM rounds**, so three things keep it from feeling dead: a pre-synthesized
  "One moment." (`brain/acks.ts`) plays when a turn opens with a tool call (not for `quiet`
  tools); the LLM's cache is warmed with the system prompt + tool schemas at app start and at
  session start (cold, that prefix costs 4–9 s and grows with every tool); and a turn that ran tools but produced no words says "Done." /
  "Goodbye." itself. A tool result is suffixed with what was already said this turn and
  near-duplicate sentences are dropped (`chunking.ts`), because small models re-say their
  pre-tool sentence. After `end_conversation` no further LLM round runs.
- **Nothing the assistant can do changes the user's content, and what could is asked first.**
  The tools open, focus, read, play and move; none writes, deletes or sends. The JetBrains MCP
  servers offer far more (create files, apply patches, run terminal commands) — `tools/ide.ts`
  calls six named tools of theirs and the model cannot reach the rest; keep it that way. The one
  tool with unforeseeable effects, `ide_run` (a run configuration is arbitrary code), declares
  `confirm`, and `VoiceSession` — not the model — enforces it: the first call is answered with
  "ask the user", and the tool runs only if the user's next utterance is a plain yes. Give
  `confirm` to any future tool that writes, deletes, sends or executes. `ide_read_file` refuses
  secret files (`.env`, keys): their content would be spoken into the room.
- **macOS access** (`tools/macos.ts`): prefer the ObjC bridge in JXA (NSWorkspace,
  NSRunningApplication, NSScreen) — it needs no permission. Only `move_window` goes through
  System Events, which needs Accessibility granted to whatever launched the app (the terminal or
  WebStorm in dev); a refusal comes back as a hint for the user rather than a failure.
- **IDEs** (`tools/ide.ts`) are reached through each JetBrains IDE's built-in MCP server over
  loopback HTTP with a ~100-line client (`tools/mcp-client.ts`), no SDK. Every IDE tool needs a
  project path, and there is no "list projects" tool: a call without one is refused and the
  refusal lists the open projects — `Ide.openProjects()` parses that (and learns that Rider calls
  the parameter `rootFolder`). The ports in `DEFAULT_IDES` are the ones set in each IDE's MCP
  settings on this machine. `ide_read_file` exists because without it the model invented
  file contents from file names ("I've finished reviewing the characters"); it finds the file
  like `ide_open_file` does (leading spoken words may be folders, a trailing "markdown"/"file"
  is dropped, a tie goes to the one open in a tab), reads it from disk, and gives the model at
  most 8000 characters — the result stays in the history, and the context is 16k tokens.
- **Spotify** (`tools/spotify/`) is the Web API with Authorization Code + PKCE — no client
  secret is used, even if one sits in `.env`. Tokens live in
  `~/Library/Application Support/assistant/spotify-token.json` (0600), outside the repo; the
  refresh token dies 180 days after approval. The tools are built **once per app run**, not per
  conversation: refresh tokens rotate, so two `SpotifyAuth` instances would invalidate each
  other. Things the API imposes: the account needs Premium; a command needs a connected player,
  so with none the Spotify app is launched and waited for; search returns at most 10 items and
  `best_match` picks across kinds when the model gave no kind; a single track is started inside
  its album so playback continues; the reported volume lags a change by seconds, so the last
  value set is trusted for a while. A tool called while logged out opens the consent page and
  tells the user to approve and ask again.
- **Music and the microphone never overlap** (`createSpotify` in `tools/spotify/tools.ts`). When
  a conversation starts, playing music is paused before the renderer opens the mic, and resumed
  when the conversation ends — unless the user said "pause" meanwhile, which makes the pause
  theirs. Pausing was chosen over lowering the volume: quiet music still triggers the VAD, and
  not every device allows remote volume. A tool that starts music (play, resume, next, previous)
  calls `musicStarted` → `VoiceSession.endAfterReply()`, which mutes the mic **immediately** (a
  `mute` event) and closes the conversation after the assistant's confirmation: the confirmation
  is spoken over the music, so muting after it would be too late. Unlike `endAfterTurn()` (the
  goodbye) it lets the second LLM round run.
- **YouTube** is two halves. `tools/youtube.ts` searches with the Data API (an API key; the
  default quota is 100 searches a day) and talks to a `YoutubePlayer` interface;
  `youtube-window.ts` implements it as a separate window that loads YouTube's own embed page for
  the video and drives its `<video>` element with `executeJavaScript`. The embed page is loaded
  directly, not in an iframe of ours, so the request can carry a `Referer` — YouTube requires
  one from embedded players and a desktop app sends none (without it, and for an unknown or
  non-embeddable video, the page shows an error and the video element never gets data, which is
  how `play()` detects failure and the tool moves to the next result). With `YOUTUBE_CHANNEL`
  set, `youtube_play` gains a `my_channel` flag: the channel's uploads playlist is listed (1
  quota unit, a search costs 100) and the title is matched locally by its words (`pickVideo`).
  An API key reads public data only; private playlists or subscriptions would need OAuth.
- **Two session modes** (`SessionMode` in `shared/protocol.ts`), each with its own hotkey. The
  mode travels main → renderer with the toggle and back with `startSession`, because both halves
  differ: in `checkin` the brain uses `brain/checkin.ts`'s prompt, an opening line (the
  assistant speaks first) and only `end_conversation` — with workspace tools on offer, "I spent
  the day in PyCharm" would open PyCharm — and the renderer's VAD waits 1.6 s of silence instead
  of 0.6 s, since someone thinking aloud must not be answered at every breath.
- **The journal** (`brain/journal.ts`) is plain Markdown in `JOURNAL_DIR` (outside the repo — it
  is personal): one file per day, one `## Check-in — HH:MM` section per check-in. A section is
  `**Rating:** n/5`, `**Mood:**`, `**Tags:**`, then `### Summary`, `### Highlights`,
  `### Follow-ups` (new ones only) and `### Closed`, then the full transcript in a `<details>`
  block. Anything that analyses the journal later parses these files, so keep the format stable.
  The notes are written by the LLM after the conversation ends; the transcript is saved even when
  that fails. Saving runs after the session is closed; quitting waits for it.
- **The rating is the user's own**, never the LLM's judgement: `ratingFrom` reads the number out
  of what they answered to "rate your day from one to five". The ending is steered from code
  (`checkinNote`, passed as `VoiceSession`'s `turnNote`): a bracketed note appended to the user's
  message says "ask for the rating now" or "end now" — and the last one also ends the session
  itself (`end: true`), since the model said goodbye without `end_conversation` 2 times in 5. From the system prompt alone the model
  missed "…and that's it for today" at the end of a longer message and asked twice or never.
- **Follow-ups carry over between days** in `JOURNAL_DIR/follow-ups.md`, a Markdown task list the
  user may tick or edit by hand. The notes prompt gets the open ones numbered and answers with
  new items and the numbers it considers closed; `applyFollowUps` drops duplicates and refuses
  to close an item the same notes still list as to do (the model did that). The open ones and
  the previous entry's notes go into the next check-in's prompt so the assistant can ask.
- **Brain code must stay runnable by plain `node`** (tests and `scripts/smoke.ts` rely on it):
  erasable TypeScript only (`erasableSyntaxOnly` — no parameter properties, enums, namespaces) and
  relative imports with the `.ts` extension. Only `src/main/index.ts` and `youtube-window.ts` may import `electron`; what a tool needs from
  Electron reaches it as an interface (`YoutubePlayer`).
- **The renderer is served from `app://renderer/`**, not `file://`, in production: the VAD fetches
  its model and WASM and loads an AudioWorklet. Those assets and Rive's WASM are copied from
  `node_modules` into `src/renderer/public/{vad,rive}` (gitignored) by `electron.vite.config.ts`.
- **The window is shown without focus** and has `backgroundThrottling: false` — the user stays in
  the app being controlled, and a throttled renderer would stall the VAD.
- **Two views of one window**: the full one, and a compact one that is the face alone on a
  transparent background (the `⤡` button, or the tray). The window is created `transparent` —
  that cannot be changed later — so the full view paints its own panel on `.app`. Switching only
  resizes the window (its bottom-right corner stays put) and hides the traffic lights and the
  shadow; the renderer, and a conversation in progress, carry on. The choice is kept in
  `localStorage`. The compact view shows no text except an error.
- **The avatar** follows a fixed Rive contract (`docs/avatar.md`); `assets/avatar/avatar.riv`
  replaces the placeholder with no code change. Main reads the file and passes the bytes over IPC.

## Configuration

Defaults are in `src/main/config.ts`; a `.env` in the project root overrides them.

| Variable | Default | |
|---|---|---|
| `HOTKEY` | `Control+Alt+Space` | Electron accelerator; toggles the conversation |
| `CHECKIN_HOTKEY` | `Control+Alt+C` | starts the daily check-in (or ends the running conversation) |
| `JOURNAL_DIR` | `~/assistant-journal` | where check-ins are saved |
| `CHECKIN_TIME` | — | `HH:MM`; a notification once a day at that time if there was no check-in yet |
| `LLM_BASE_URL` / `LLM_MODEL` | `http://127.0.0.1:1234/v1` / `google/gemma-4-12b-qat` | |
| `LLM_REASONING_EFFORT` | `none` | with reasoning on, Gemma thinks for seconds before speaking |
| `AUDIO_BASE_URL` | `http://127.0.0.1:8880/v1` | |
| `TTS_VOICE` / `STT_LANGUAGE` | `af_heart` / `en` | voices: `GET :8880/v1/audio/voices` |
| `MAX_REPLY_TOKENS` | `300` | per LLM round |
| `YOUTUBE_API_KEY` | — | YouTube Data API v3 key, for search; unset turns the YouTube tools off |
| `YOUTUBE_CHANNEL` | — | the user's own channel, `@handle` or `UC…`; enables "play my latest video" |
| `SPOTIFY_CLIENT_ID` | — | unset turns the Spotify tools off; redirect URI `http://127.0.0.1:8888/callback` (`SPOTIFY_REDIRECT_URI`) must match the dashboard |

## Audio server (`services/audio`)

Python 3.12 in its own `.venv`; `start.sh` creates it and downloads Kokoro's model files into
`models/` on first run. One process, loopback only, no auth. STT is mlx-whisper (all MLX calls on
one dedicated thread — MLX binds GPU streams to the thread that created them); TTS is Kokoro on
onnxruntime (CPU). Whisper invents text on silence, so clips under an RMS floor return empty.

Measured on this machine (MacBook Pro M5, 32 GB): STT ~0.35 s per utterance, TTS 0.25–1 s per
sentence, LLM first token 0.2–1.2 s; first audio ~1.8 s after the end of the user's utterance (1.4–2.5 s
on a tool turn, where it is the ack), plus the VAD's 0.6 s of silence that ends a turn. Audio server ~2.8 GB RAM, the LLM ~7 GB.

## Known issues

- **Other sound still reaches the microphone.** Echo cancellation only removes audio this app
  plays itself, so the VAD takes any other sound source for the user's speech. Spotify is handled
  (see "Music and the microphone never overlap" above); a film in the browser or a call is not.
  Whether YouTube's sound — played inside the app — is cancelled has not been checked.

## Not verified yet

The voice loop, the workspace tools and Spotify were confirmed by the user with a real
microphone. Still unverified: `ide_run` starting a real configuration (only refusals were
exercised); Spotify launching the desktop app as a fallback player (the Chrome web player was
always the active device); and YouTube with a live microphone — it was run end to end in the
real app (search, play, pause, close) only with recorded speech as the microphone, so whether
the video's own sound triggers the VAD is unknown. The check-in was likewise run in the real
app with recorded speech (hotkey, opening line, journal entry); the `CHECKIN_TIME` reminder
notification has not been seen firing.
