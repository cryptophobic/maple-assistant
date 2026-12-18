import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { pickVideo, youtubeTools, type YoutubeAction } from './youtube.ts';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Answers the search request with `body`, and records the URL asked for. */
function stubSearch(status: number, body: unknown): { url?: URL } {
  const seen: { url?: URL } = {};
  globalThis.fetch = (async (input: URL) => {
    seen.url = input;
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return seen;
}

function tools(playable: string[] = []) {
  const played: string[] = [];
  const controls: YoutubeAction[] = [];
  const [play, control] = youtubeTools({
    apiKey: 'KEY',
    player: {
      play: async (id) => (played.push(id), playable.includes(id)),
      control: async (action) => (controls.push(action), played.length > 0),
    },
  });
  return { play: play!, control: control!, played, controls };
}

const video = (videoId: string, title: string) => ({ id: { videoId }, snippet: { title, channelTitle: 'Chan' } });

test('plays the first result that can be played, and speaks its title plainly', async () => {
  const seen = stubSearch(200, { items: [video('a', 'Blocked'), { id: {} }, video('b', 'Don&#39;t Stop &amp; Go')] });
  const t = tools(['b']);

  assert.equal(await t.play.run({ query: 'some song' }), 'Playing "Don\'t Stop & Go" from the channel Chan.');
  assert.deepEqual(t.played, ['a', 'b']);
  assert.equal(seen.url?.searchParams.get('q'), 'some song');
  assert.equal(seen.url?.searchParams.get('videoEmbeddable'), 'true');
});

test('search failures come back as errors the model can say', async () => {
  const t = tools();
  stubSearch(403, { error: { message: 'exceeded', errors: [{ reason: 'quotaExceeded' }] } });
  assert.match(await t.play.run({ query: 'x' }), /^ERROR: the daily YouTube search limit/);
  stubSearch(200, { items: [] });
  assert.match(await t.play.run({ query: 'x' }), /^ERROR: YouTube found nothing/);
  stubSearch(200, { items: [video('a', 'A')] });
  assert.match(await t.play.run({ query: 'x' }), /none of them could be played/);
});

test('control reports when there is no video', async () => {
  const t = tools();
  assert.equal(await t.control.run({ action: 'pause' }), 'ERROR: no YouTube video is open.');
  assert.match(await t.control.run({ action: 'rewind' }), /^ERROR: action must be one of/);
  assert.deepEqual(t.controls, ['pause']);
});

test('a video of the user\'s channel is found by words from its title; no words means the latest', async () => {
  const asked: string[] = [];
  globalThis.fetch = (async (input: URL) => {
    asked.push(`${input.pathname.split('/').at(-1)}?${input.searchParams.get('forHandle') ?? input.searchParams.get('playlistId')}`);
    if (input.pathname.endsWith('/channels')) {
      return Response.json({ items: [{ contentDetails: { relatedPlaylists: { uploads: 'UUabc' } } }] });
    }
    const item = (videoId: string, title: string) => ({ snippet: { title, resourceId: { videoId } } });
    return Response.json({ items: [item('new', 'Devlog 3: the combat system'), item('old', 'Devlog 1: world map')] });
  }) as typeof fetch;
  const played: string[] = [];
  const [play] = youtubeTools({
    apiKey: 'KEY',
    channel: 'me',
    player: { play: async (id) => (played.push(id), true), control: async () => true },
  });

  assert.equal(await play!.run({ my_channel: true }), 'Playing "Devlog 3: the combat system" from the user\'s own channel.');
  assert.match(await play!.run({ my_channel: true, query: 'the video about the world map' }), /Devlog 1: world map/);
  assert.match(await play!.run({ my_channel: true, query: 'cooking pasta' }), /^ERROR: no video .* The most recent ones: "Devlog 3/);
  assert.deepEqual(played, ['new', 'old']);
  // The handle is resolved once; each listing is the cheap playlist call, never a search.
  assert.deepEqual(asked, ['channels?@me', 'playlistItems?UUabc', 'playlistItems?UUabc', 'playlistItems?UUabc']);
});

test('title words survive speech recognition, and a tie goes to the newer video', () => {
  const videos = [
    { id: '3', title: 'Wayfarer devlog 3 — combat' },
    { id: '2', title: 'Wayfarer devlog 2 — inventory' },
  ];
  assert.equal(pickVideo('wayfair inventory', videos)?.id, '2');
  assert.equal(pickVideo('wayfarer devlog', videos)?.id, '3');
  assert.equal(pickVideo('the video', videos), undefined);
});
