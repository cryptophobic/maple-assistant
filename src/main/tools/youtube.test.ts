import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { youtubeTools, type YoutubeAction } from './youtube.ts';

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
