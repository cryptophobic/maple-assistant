# Maple

A voice assistant that lives on a Mac. Press a hotkey, talk, and she talks back — and opens
apps, moves windows, works with JetBrains IDEs, plays music and video, and keeps a daily journal.

Maple is a fox. All of her AI runs on the laptop: speech recognition (Whisper), the language
model (Gemma 12B in LM Studio) and the voice (Kokoro). Nothing you say is sent to a cloud model.
She speaks and understands English.

## What she does

| Say | What happens |
|---|---|
| "Open Safari", "quit Calculator", "what is running" | apps |
| "Move this window to the left half", "make PyCharm full screen" | windows |
| "Open the assistant project", "open the voice session file", "what is open in the IDE" | WebStorm, PyCharm, Rider |
| "Read the characters file and tell me what you think" | reads a file from an open project and discusses it |
| "Play some baroque music", "next song", "turn it up" | Spotify |
| "Play a video about tying a tie on YouTube", "play my latest video" | YouTube, in its own window |
| "How do I use you?" | she explains herself |

A second hotkey starts a **daily check-in**: Maple asks about your day, listens, asks you to rate
it from one to five, and writes a journal entry — notes, tags, and the full transcript — as plain
Markdown. Things you said you would do are kept in a list and she asks about them next time.

## Requirements

- A Mac with Apple Silicon and about 10 GB of free memory (measured on a MacBook Pro M5, 32 GB)
- [LM Studio](https://lmstudio.ai) with the model `google/gemma-4-12b-qat` downloaded
- Node.js 26 — the repository has an `.nvmrc`, so `nvm install` picks the right version
- Python 3.12 (`brew install python@3.12`)

## Setup

```bash
git clone https://github.com/cryptophobic/maple-assistant.git
cd maple-assistant
nvm install          # or: nvm use
npm install
cp .env.dist .env    # optional — see "Configuration"
```

## Running

```bash
npm run llm    # starts LM Studio's server and loads the model; needed again after a reboot
npm run dev    # starts Maple; the audio server starts with her
```

The first start takes a few minutes: the audio server creates its Python environment and
downloads about 340 MB of voice models, and Whisper downloads itself on first use.

macOS will ask for the **microphone**. Moving windows also needs **Accessibility** for the app
that launched Maple (your terminal or IDE): System Settings → Privacy & Security → Accessibility.

| Keys | |
|---|---|
| `Control+Option+Space` | start a conversation; press again, or say goodbye, to end it |
| `Control+Option+C` | start the daily check-in |

The `⤡` button in the corner of the window (or the menu bar icon) switches to a compact view:
Maple's face alone, floating over your desktop, with no text and no background. Hover over her
and press `⤢` to get the full window back.

You can interrupt Maple by simply speaking. The first reply after a start is slow (up to ten
seconds) while the model reads its instructions; after that she answers in about two seconds.

## Configuration

Everything is optional and lives in `.env` — `.env.dist` lists every setting with comments.

- **Spotify** (Premium only). Create an app in the
  [Spotify dashboard](https://developer.spotify.com/dashboard) with the redirect URI
  `http://127.0.0.1:8888/callback`, put its Client ID into `SPOTIFY_CLIENT_ID`, and run
  `npm run spotify:login` once. No client secret is used. Music is paused while Maple listens,
  and a conversation closes when she starts music, so the microphone never hears it.
- **YouTube.** Create an API key in the [Google Cloud console](https://console.cloud.google.com)
  with *YouTube Data API v3* enabled and put it into `YOUTUBE_API_KEY`. Set `YOUTUBE_CHANNEL` to
  your handle to ask for your own videos. The free quota allows about 100 searches a day.
- **JetBrains IDEs.** Enable the built-in MCP server in each IDE (Settings → Tools → MCP Server)
  and make its port match `DEFAULT_IDES` in `src/main/tools/ide.ts` — the ports there are the
  ones from the author's machine.
- **Journal.** Written to `~/assistant-journal` unless `JOURNAL_DIR` says otherwise. The files
  are yours to read and edit; ticking a box in `follow-ups.md` closes that item.

## Safety

Maple can open, focus, read, play and move things. She has no tool that writes, deletes or sends
anything. Starting a run configuration — the one action that runs code — waits for you to say
yes, and that is enforced by the program, not left to the model. She refuses to read files that
hold secrets, such as `.env`.

## The avatar

The fox is a [Rive](https://rive.app) file at `assets/avatar/avatar.riv`. Replace it with your
own character: the names it must expose are listed in [docs/avatar.md](docs/avatar.md). Without
the file a simple placeholder face is drawn.

## Development

```bash
npm test             # unit tests
npm run typecheck
npm run build        # production bundle; npm start runs it
node scripts/smoke.ts "Open Calculator." "Thanks, bye."   # a spoken conversation without a microphone
```

How the pieces fit together, and the decisions that are easy to break, are described in
[CLAUDE.md](CLAUDE.md).

## Known limits

- Any sound from the speakers that Maple did not play herself — a film, a call — is taken for
  your voice. Use headphones, or end the conversation first.
- A 12B model makes mistakes: it mishears names, and now and then answers when it should act.
- macOS on Apple Silicon only.

## License

[MIT](LICENSE)
