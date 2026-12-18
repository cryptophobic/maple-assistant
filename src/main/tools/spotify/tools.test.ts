import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { createSpotify } from './tools.ts';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A logged-in Spotify whose API is a stub: records "METHOD /path" and answers the playback state. */
async function harness(isPlaying: boolean) {
  const calls: string[] = [];
  let musicStarted = 0;
  globalThis.fetch = (async (input: URL, init?: RequestInit) => {
    const path = input.pathname.replace('/v1', '');
    calls.push(`${init?.method} ${path}`);
    if (path === '/me/player' && init?.method === 'GET') {
      return Response.json({ is_playing: isPlaying, item: null, device: { id: 'd', name: 'Mac', volume_percent: 50 } });
    }
    if (path === '/me/player/devices') {
      return Response.json({ devices: [{ id: 'd', name: 'Mac', type: 'Computer', is_active: true, is_restricted: false }] });
    }
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const tokenFile = join(await mkdtemp(join(tmpdir(), 'spotify-')), 'token.json');
  await writeFile(tokenFile, JSON.stringify({ accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3_600_000 }));
  const spotify = createSpotify(
    { clientId: 'id', redirectUri: 'http://127.0.0.1:8888/callback', tokenFile },
    { musicStarted: () => musicStarted++ },
  );
  const control = spotify.tools.find((t) => t.schema.function.name === 'spotify_control')!;
  return { spotify, control, calls, started: () => musicStarted };
}

test('music that is playing is paused while listening and resumed afterwards', async () => {
  const h = await harness(true);
  await h.spotify.pauseForListening();
  await h.spotify.resumeAfterListening();
  await h.spotify.resumeAfterListening(); // only once

  assert.deepEqual(h.calls, ['GET /me/player', 'PUT /me/player/pause', 'PUT /me/player/play']);
});

test('music that was not playing is left alone', async () => {
  const h = await harness(false);
  await h.spotify.pauseForListening();
  await h.spotify.resumeAfterListening();

  assert.deepEqual(h.calls, ['GET /me/player']);
});

test('"pause the music" during the conversation keeps it paused afterwards', async () => {
  const h = await harness(true);
  await h.spotify.pauseForListening();
  assert.equal(await h.control.run({ action: 'pause' }), 'Paused.');
  await h.spotify.resumeAfterListening();

  // One pause request (ours); the user's "pause" needs none, and nothing resumes.
  assert.deepEqual(h.calls, ['GET /me/player', 'PUT /me/player/pause']);
  assert.equal(h.started(), 0);
});

test('starting music closes the conversation and leaves nothing to resume', async () => {
  const h = await harness(true);
  await h.spotify.pauseForListening();
  assert.match(await h.control.run({ action: 'next' }), /^Skipped to the next track\./);
  await h.spotify.resumeAfterListening();

  assert.equal(h.started(), 1);
  assert.deepEqual(h.calls.slice(2), ['POST /me/player/next']);
});

test('without a login, listening simply goes ahead', async () => {
  globalThis.fetch = (async () => assert.fail('no request expected')) as typeof fetch;
  const spotify = createSpotify(
    { clientId: 'id', redirectUri: 'http://127.0.0.1:8888/callback', tokenFile: join(tmpdir(), 'no-such-token.json') },
    { musicStarted: () => undefined },
  );
  await spotify.pauseForListening();
  await spotify.resumeAfterListening();
});
