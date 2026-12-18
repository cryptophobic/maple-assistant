import { defineTool, type Tool } from '../../brain/ports.ts';
import { run } from '../macos.ts';
import { NotConnectedError, SpotifyAuth, type SpotifyAuthOptions } from './auth.ts';
import { SpotifyClient, SpotifyError, type Device, type Item } from './client.ts';

const KINDS = ['track', 'artist', 'album', 'playlist'] as const;
type Kind = (typeof KINDS)[number];
const ACTIONS = ['pause', 'resume', 'next', 'previous'] as const;
const VOLUME_STEP = 15;
/** How long to wait for the Spotify app to register as a device after launching it. */
const DEVICE_WAIT_MS = 10_000;
/** Appended to the result of anything that starts music. */
const CLOSING = 'The microphone is now off and the conversation closes after your reply, so confirm in one short sentence.';
/** Spotify reports the old volume for a few seconds after a change. */
const VOLUME_SETTLE_MS = 8_000;

type SearchResult = Partial<Record<`${Kind}s` | 'best_match', { items: Array<Item | null> }>>;

function describe(item: Item): string {
  const by = item.artists?.map((a) => a.name).join(', ');
  if (item.type === 'track') return `the song "${item.name}"${by ? ` by ${by}` : ''}`;
  if (item.type === 'album') return `the album "${item.name}"${by ? ` by ${by}` : ''}`;
  if (item.type === 'artist') return `music by ${item.name}`;
  return `the playlist "${item.name}"`;
}

export interface Spotify {
  tools: Tool[];
  /** Pauses the music if it is playing, so the microphone hears only the user. Never throws. */
  pauseForListening(): Promise<void>;
  /** Resumes what pauseForListening paused, unless the user decided otherwise meanwhile. Never throws. */
  resumeAfterListening(): Promise<void>;
}

/**
 * Music and the microphone never run together: the VAD takes music for speech
 * (echo cancellation only removes sound this app plays itself). So music that
 * is playing is paused while the assistant listens, and a tool that starts
 * music calls `musicStarted`, which closes the conversation.
 */
export function createSpotify(options: SpotifyAuthOptions, hooks: { musicStarted(): void }): Spotify {
  const auth = new SpotifyAuth(options);
  /** True while the music is paused only because the assistant is listening. */
  let pausedForListening = false;
  /** The user took over playback: whatever we paused is no longer ours to resume. */
  const startedByUser = () => {
    pausedForListening = false;
    hooks.musicStarted();
  };
  const api = new SpotifyClient(auth);
  /** The volume we last set: "down" then "up" read back too early would otherwise step from the stale value. */
  let lastVolume: { percent: number; at: number } | null = null;

  /**
   * The device to play on: the active one, else this Mac's Spotify app —
   * launched if it is not running, since the Web API can only command a
   * player that is already connected.
   */
  async function device(): Promise<Device | null> {
    const pick = (devices: Device[]) => {
      const usable = devices.filter((d) => d.id && !d.is_restricted);
      return usable.find((d) => d.is_active) ?? usable.find((d) => d.type === 'Computer') ?? usable[0] ?? null;
    };
    let found = pick(await api.devices());
    if (found) return found;
    await run('open', ['-g', '-a', 'Spotify']);
    const deadline = Date.now() + DEVICE_WAIT_MS;
    while (!found && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1000));
      found = pick(await api.devices());
    }
    return found;
  }

  /** Runs a tool body, turning Spotify's failures into something the model can say. */
  async function guarded(body: () => Promise<string>): Promise<string> {
    try {
      return await body();
    } catch (e) {
      if (e instanceof NotConnectedError) {
        // The login needs the user's browser; it completes in the background.
        auth.startLogin().catch((err: Error) => console.warn(`[spotify] ${err.message}`));
        return (
          'ERROR: Spotify is not connected yet. A login page has just been opened in the browser. ' +
          'Tell the user to approve it there and then ask again.'
        );
      }
      if (e instanceof SpotifyError) {
        if (e.status === 403 && /premium/i.test(e.message + e.reason)) {
          return 'ERROR: Spotify refused: controlling playback needs a Spotify Premium account.';
        }
        if (e.status === 404) return 'ERROR: Spotify has no active player. Ask the user to start playback in the Spotify app once.';
        if (e.status === 429) return 'ERROR: Spotify is rate-limiting requests right now. Try again in a minute.';
        return `ERROR: Spotify refused (${e.status}): ${e.message}`;
      }
      throw e;
    }
  }

  const tools = [
    defineTool(
      'spotify_play',
      'Find music on Spotify and play it. Use kind "track" for a song, "artist" for an artist\'s music, "album" for ' +
        'an album, "playlist" for a mood, genre or activity. Leave kind out if unsure.',
      {
        query: { type: 'string', description: 'What to play, e.g. "Bohemian Rhapsody Queen" or "relaxing jazz"' },
        kind: { type: 'string', enum: KINDS, description: 'Optional: what kind of thing to look for' },
      },
      ['query'],
      ({ query, kind }) =>
        guarded(async () => {
          const q = String(query ?? '').trim();
          if (!q) return 'ERROR: say what to play.';
          const wanted = KINDS.includes(kind as Kind) ? (kind as Kind) : null;
          const found = await api.request<SearchResult>('GET', '/search', {
            q,
            type: wanted ?? KINDS.join(','),
            limit: 5,
            // Without a kind, Spotify's own pick across all kinds beats guessing here.
            best_match: wanted ? undefined : true,
          });
          const firstOf = (k: Kind) => found?.[`${k}s`]?.items.find((i) => i) ?? null;
          const item = wanted
            ? firstOf(wanted)
            : (found?.best_match?.items.find((i) => i && KINDS.includes(i.type)) ??
              firstOf('track') ??
              firstOf('artist') ??
              firstOf('album') ??
              firstOf('playlist'));
          if (!item) return `ERROR: Spotify found nothing for "${q}".`;

          const target = await device();
          if (!target) return 'ERROR: no Spotify player is available. The Spotify app did not start in time.';
          // A lone track would stop after three minutes; started inside its
          // album, playback carries on.
          const body =
            item.type === 'track'
              ? item.album?.uri
                ? { context_uri: item.album.uri, offset: { uri: item.uri } }
                : { uris: [item.uri] }
              : { context_uri: item.uri };
          await api.request('PUT', '/me/player/play', { device_id: target.id ?? undefined }, body);
          startedByUser();
          return `Playing ${describe(item)} on ${target.name}. ${CLOSING}`;
        }),
    ),
    defineTool(
      'spotify_control',
      'Control Spotify playback: pause, resume, skip to the next track, or go back to the previous one.',
      { action: { type: 'string', enum: ACTIONS, description: 'What to do' } },
      ['action'],
      ({ action }) =>
        guarded(async () => {
          switch (action) {
            case 'pause':
              // Already paused for listening: asking Spotify again would be refused.
              if (!pausedForListening) await api.request('PUT', '/me/player/pause');
              pausedForListening = false;
              return 'Paused.';
            case 'resume': {
              const target = await device();
              if (!target) return 'ERROR: no Spotify player is available.';
              await api.request('PUT', '/me/player/play', { device_id: target.id ?? undefined });
              startedByUser();
              return `Playback resumed. ${CLOSING}`;
            }
            case 'next':
              // Skipping starts playback even from a pause.
              await api.request('POST', '/me/player/next');
              startedByUser();
              return `Skipped to the next track. ${CLOSING}`;
            case 'previous':
              await api.request('POST', '/me/player/previous');
              startedByUser();
              return `Went back to the previous track. ${CLOSING}`;
            default:
              return `ERROR: action must be one of ${ACTIONS.join(', ')}.`;
          }
        }),
    ),
    defineTool(
      'spotify_volume',
      'Change the Spotify volume. Level is "up", "down", or a number from 0 to 100.',
      { level: { type: 'string', description: '"up", "down", or a number from 0 to 100' } },
      ['level'],
      ({ level }) =>
        guarded(async () => {
          const wanted = String(level ?? '').trim().toLowerCase();
          const current = (await api.playback())?.device;
          if (!current) return 'ERROR: nothing is playing on Spotify.';
          if (!current.supports_volume) return `ERROR: the volume of ${current.name} cannot be changed remotely.`;
          const recent = lastVolume && Date.now() - lastVolume.at < VOLUME_SETTLE_MS ? lastVolume.percent : null;
          const now = recent ?? current.volume_percent ?? 50;
          const target = wanted === 'up' ? now + VOLUME_STEP : wanted === 'down' ? now - VOLUME_STEP : Number.parseInt(wanted, 10);
          if (Number.isNaN(target)) return 'ERROR: level must be "up", "down", or a number from 0 to 100.';
          const percent = Math.max(0, Math.min(100, target));
          await api.request('PUT', '/me/player/volume', { volume_percent: percent });
          lastVolume = { percent, at: Date.now() };
          return `Spotify volume is now ${percent} percent.`;
        }),
    ),
    defineTool(
      'spotify_now_playing',
      'What is playing on Spotify right now.',
      {},
      [],
      () =>
        guarded(async () => {
          const playback = await api.playback();
          if (!playback?.item) return 'Nothing is playing on Spotify.';
          return `${playback.is_playing ? 'Playing' : 'Paused'}: ${describe(playback.item)}, on ${playback.device.name}.`;
        }),
    ),
  ];

  return {
    tools,
    async pauseForListening() {
      try {
        if (pausedForListening || !(await api.playback())?.is_playing) return;
        await api.request('PUT', '/me/player/pause');
        pausedForListening = true;
      } catch {
        // Not logged in, offline, nothing to pause: listening goes ahead regardless.
      }
    },
    async resumeAfterListening() {
      if (!pausedForListening) return;
      pausedForListening = false;
      await api.request('PUT', '/me/player/play').catch((e: Error) => console.warn(`[spotify] could not resume: ${e.message}`));
    },
  };
}

export { SpotifyAuth };
