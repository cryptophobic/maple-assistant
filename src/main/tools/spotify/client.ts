import type { SpotifyAuth } from './auth.ts';

const API = 'https://api.spotify.com/v1';

/** A Spotify API failure, with the HTTP status the tools branch on. */
export class SpotifyError extends Error {
  readonly status: number;
  readonly reason: string;

  constructor(status: number, message: string, reason = '') {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

export interface Device {
  id: string | null;
  name: string;
  type: string;
  is_active: boolean;
  is_restricted: boolean;
  volume_percent: number | null;
  supports_volume: boolean;
}

export interface Item {
  type: 'track' | 'artist' | 'album' | 'playlist';
  uri: string;
  name: string;
  artists?: Array<{ name: string }>;
  album?: { uri: string; name: string };
  owner?: { display_name: string | null };
}

export interface Playback {
  is_playing: boolean;
  item: Item | null;
  device: Device;
}

type Query = Record<string, string | number | boolean | undefined>;

export class SpotifyClient {
  private readonly auth: SpotifyAuth;

  constructor(auth: SpotifyAuth) {
    this.auth = auth;
  }

  /** null for an empty (204) answer. */
  async request<T>(method: string, path: string, query: Query = {}, body?: unknown): Promise<T | null> {
    const url = new URL(API + path);
    for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v));
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${await this.auth.accessToken()}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10_000),
      });
      // A token revoked or expired early: refresh once and retry.
      if (res.status === 401 && attempt === 0) {
        this.auth.invalidate();
        continue;
      }
      const text = await res.text();
      if (res.ok) {
        // Player commands answer 204, and some answer 200 with a non-JSON body.
        try {
          return text ? (JSON.parse(text) as T) : null;
        } catch {
          return null;
        }
      }
      let message = text.slice(0, 200);
      let reason = '';
      try {
        const error = (JSON.parse(text) as { error?: { message?: string; reason?: string } }).error;
        message = error?.message ?? message;
        reason = error?.reason ?? '';
      } catch {
        // not JSON: keep the raw text
      }
      throw new SpotifyError(res.status, message, reason);
    }
  }

  async devices(): Promise<Device[]> {
    return (await this.request<{ devices: Device[] }>('GET', '/me/player/devices'))?.devices ?? [];
  }

  /** null when nothing is playing or paused anywhere. */
  playback(): Promise<Playback | null> {
    return this.request<Playback>('GET', '/me/player');
  }
}
