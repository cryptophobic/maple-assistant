import { defineTool, type Tool } from '../brain/ports.ts';

const SEARCH_URL = 'https://www.googleapis.com/youtube/v3/search';
const ACTIONS = ['pause', 'resume', 'forward', 'back', 'close'] as const;
export type YoutubeAction = (typeof ACTIONS)[number];
/** Search results tried in order when a video turns out not to play (embedding refused, region-locked). */
const MAX_ATTEMPTS = 3;

/**
 * The window that shows the video. It lives in the Electron layer
 * (`youtube-window.ts`); the tools only know this much about it.
 */
export interface YoutubePlayer {
  /** Loads and starts a video; false when the player reports it cannot be played. */
  play(videoId: string): Promise<boolean>;
  /** false when there is no video to act on. */
  control(action: YoutubeAction): Promise<boolean>;
}

interface SearchResponse {
  items?: Array<{ id?: { videoId?: string }; snippet?: { title?: string; channelTitle?: string } }>;
  error?: { message?: string; errors?: Array<{ reason?: string }> };
}

/** YouTube sends titles HTML-escaped ("Don&#39;t"); spoken aloud they must be plain. */
function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

export function youtubeTools(options: { apiKey: string; player: YoutubePlayer }): Tool[] {
  const { apiKey, player } = options;
  return [
    defineTool(
      'youtube_play',
      'Find a video on YouTube and play it in a window. Use it when the user asks for a video, or names YouTube.',
      { query: { type: 'string', description: 'What to look for, e.g. "lofi hip hop radio" or "how to tie a tie"' } },
      ['query'],
      async ({ query }) => {
        const q = String(query ?? '').trim();
        if (!q) return 'ERROR: say what to look for.';
        const url = new URL(SEARCH_URL);
        url.search = new URLSearchParams({
          part: 'snippet',
          type: 'video',
          // Videos whose owner forbids embedding would load as an error screen.
          videoEmbeddable: 'true',
          maxResults: '5',
          q,
          key: apiKey,
        }).toString();
        const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
        const data = (await res.json()) as SearchResponse;
        if (!res.ok) {
          const reason = data.error?.errors?.[0]?.reason ?? '';
          if (/quota/i.test(reason)) return 'ERROR: the daily YouTube search limit is used up. It resets at midnight Pacific time.';
          return `ERROR: YouTube search failed (${res.status}): ${data.error?.message ?? 'unknown error'}`;
        }
        const videos = (data.items ?? []).filter((i) => i.id?.videoId);
        if (videos.length === 0) return `ERROR: YouTube found nothing for "${q}".`;
        for (const video of videos.slice(0, MAX_ATTEMPTS)) {
          if (await player.play(video.id!.videoId!)) {
            const title = decodeEntities(video.snippet?.title ?? 'a video');
            return `Playing "${title}" from the channel ${decodeEntities(video.snippet?.channelTitle ?? 'unknown')}.`;
          }
        }
        return `ERROR: found videos for "${q}", but none of them could be played here.`;
      },
    ),
    defineTool(
      'youtube_control',
      'Control the YouTube video that is playing: pause, resume, jump 30 seconds forward or back, or close the video window.',
      { action: { type: 'string', enum: ACTIONS, description: 'What to do' } },
      ['action'],
      async ({ action }) => {
        if (!ACTIONS.includes(action as YoutubeAction)) return `ERROR: action must be one of ${ACTIONS.join(', ')}.`;
        if (!(await player.control(action as YoutubeAction))) return 'ERROR: no YouTube video is open.';
        return {
          pause: 'The video is paused.',
          resume: 'The video is playing again.',
          forward: 'Jumped 30 seconds forward.',
          back: 'Jumped 30 seconds back.',
          close: 'Closed the video.',
        }[action as YoutubeAction];
      },
    ),
  ];
}
