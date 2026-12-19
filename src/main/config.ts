import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Everything is local by default; `.env` in the project root overrides it. */
export function loadConfig(root: string) {
  const envFile = join(root, '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const env = process.env;
  return {
    root,
    /** Electron accelerator syntax. */
    hotkey: env.HOTKEY ?? 'Control+Alt+Space',
    checkin: {
      hotkey: env.CHECKIN_HOTKEY ?? 'Control+Alt+C',
      /** Where the journal's Markdown files go — outside the repository: they are personal. */
      // A .env is not a shell: "~/journal" arrives unexpanded.
      journalDir: (env.JOURNAL_DIR ?? '~/assistant-journal').replace(/^~(?=\/|$)/, homedir()),
      /** "HH:MM": remind once a day at this time if there was no check-in yet. Unset: no reminder. */
      reminderTime: env.CHECKIN_TIME,
    },
    llm: {
      baseUrl: env.LLM_BASE_URL ?? 'http://127.0.0.1:1234/v1',
      model: env.LLM_MODEL ?? 'google/gemma-4-12b-qat',
      apiKey: env.LLM_API_KEY,
      reasoningEffort: env.LLM_REASONING_EFFORT ?? 'none',
    },
    audio: {
      baseUrl: env.AUDIO_BASE_URL ?? 'http://127.0.0.1:8880/v1',
      voice: env.TTS_VOICE ?? 'af_heart',
      language: env.STT_LANGUAGE ?? 'en',
      // Kokoro's native rate, so the audio server does not resample.
      sampleRate: Number(env.TTS_SAMPLE_RATE ?? 24_000),
    },
    /** Spotify Web API app (PKCE: the client secret is not used). Undefined turns the Spotify tools off. */
    spotify: env.SPOTIFY_CLIENT_ID
      ? {
          clientId: env.SPOTIFY_CLIENT_ID,
          redirectUri: env.SPOTIFY_REDIRECT_URI ?? 'http://127.0.0.1:8888/callback',
        }
      : undefined,
    /** YouTube Data API key, for search. Undefined turns the YouTube tools off. */
    youtubeApiKey: env.YOUTUBE_API_KEY,
    /** The user's own channel, "@handle" or "UC…" — makes "play my latest video" work. */
    youtubeChannel: env.YOUTUBE_CHANNEL,
    /** ~4 chars/token in English: a spoken reply should rarely get near this. */
    maxReplyTokens: Number(env.MAX_REPLY_TOKENS ?? 300),
  };
}

export type Config = ReturnType<typeof loadConfig>;
