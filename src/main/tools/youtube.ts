import { defineTool, type Tool } from '../brain/ports.ts';
import { similarity } from './fuzzy.ts';

const API = 'https://www.googleapis.com/youtube/v3';
const SEARCH_URL = `${API}/search`;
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

interface ChannelVideo {
  id: string;
  title: string;
}

/** A word of the title that the query word plausibly is ("combat" for "Combat:", "wayfarer" heard as "wayfair"). */
const WORD_MATCH = 0.75;

/**
 * The video of the user's channel that `query` names: the one whose title
 * holds the most of the query's words. Titles are long ("Wayfarer devlog 3 —
 * the combat system") and spoken as "the combat video", so whole-title
 * similarity would never match. A tie goes to the newer video (the list is
 * newest first). Undefined when less than half of the words are found.
 */
export function pickVideo(query: string, videos: ChannelVideo[]): ChannelVideo | undefined {
  const words = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2 && !FILLER.has(w));
  const wanted = words(query);
  if (wanted.length === 0) return undefined;
  let top: { video: ChannelVideo; score: number } | undefined;
  for (const video of videos) {
    const title = words(video.title);
    const found = wanted.filter((w) => title.some((t) => similarity(w, t) >= WORD_MATCH)).length;
    const score = found / wanted.length;
    if (score >= 0.5 && score > (top?.score ?? 0)) top = { video, score };
  }
  return top?.video;
}

const FILLER = new Set(['the', 'video', 'videos', 'about', 'one', 'that', 'with', 'from', 'channel', 'youtube']);

export interface YoutubeOptions {
  apiKey: string;
  player: YoutubePlayer;
  /** The user's own channel: a handle ("@name") or a channel ID ("UC…"). Its public videos can be asked for by title. */
  channel?: string;
}

export function youtubeTools(options: YoutubeOptions): Tool[] {
  const { apiKey, player, channel } = options;

  async function api<T>(path: string, params: Record<string, string>): Promise<T> {
    const url = new URL(`${API}/${path}`);
    url.search = new URLSearchParams({ ...params, key: apiKey }).toString();
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    const data = (await res.json()) as T & { error?: { message?: string } };
    if (!res.ok) throw new Error(`YouTube answered ${res.status}: ${data.error?.message ?? 'unknown error'}`);
    return data;
  }

  /** Every channel has an "uploads" playlist; listing it costs 1 quota unit, where a search costs 100. */
  let uploads: string | undefined;
  async function channelVideos(): Promise<ChannelVideo[]> {
    if (!uploads) {
      if (/^UC[\w-]{22}$/.test(channel!)) {
        uploads = `UU${channel!.slice(2)}`;
      } else {
        const found = await api<{ items?: Array<{ contentDetails?: { relatedPlaylists?: { uploads?: string } } }> }>(
          'channels',
          { part: 'contentDetails', forHandle: channel!.startsWith('@') ? channel! : `@${channel}` },
        );
        uploads = found.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
        if (!uploads) throw new Error(`there is no YouTube channel ${channel}`);
      }
    }
    const list = await api<{ items?: Array<{ snippet?: { title?: string; resourceId?: { videoId?: string } } }> }>(
      'playlistItems',
      { part: 'snippet', playlistId: uploads, maxResults: '50' },
    );
    return (list.items ?? []).flatMap((i) =>
      i.snippet?.resourceId?.videoId ? [{ id: i.snippet.resourceId.videoId, title: i.snippet.title ?? '' }] : [],
    );
  }

  async function playMine(q: string): Promise<string> {
    let videos: ChannelVideo[];
    try {
      videos = await channelVideos();
    } catch (e) {
      return `ERROR: could not list the user's channel: ${(e as Error).message}`;
    }
    if (videos.length === 0) return "ERROR: the user's channel has no public videos.";
    const video = q ? pickVideo(q, videos) : videos[0];
    if (!video) {
      const recent = videos.slice(0, 6).map((v) => `"${v.title}"`).join(', ');
      return `ERROR: no video on the user's channel matches "${q}". The most recent ones: ${recent}. Ask which one, or call again with words from a title.`;
    }
    if (!(await player.play(video.id))) return `ERROR: "${video.title}" could not be played here.`;
    return `Playing "${video.title}" from the user's own channel.`;
  }

  return [
    defineTool(
      'youtube_play',
      'Find a video on YouTube and play it in a window. Use it when the user asks for a video, or names YouTube.',
      {
        query: { type: 'string', description: 'What to look for, e.g. "lofi hip hop radio" or "how to tie a tie"' },
        ...(channel
          ? {
              my_channel: {
                type: 'boolean',
                description:
                  'true when the user asks for a video of their own ("my video", "my channel"). The query is then words from its title; leave the query empty for their latest video.',
              },
            }
          : {}),
      },
      channel ? [] : ['query'],
      async ({ query, my_channel }) => {
        const q = String(query ?? '').trim();
        if (channel && (my_channel === true || my_channel === 'true')) return playMine(q);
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
