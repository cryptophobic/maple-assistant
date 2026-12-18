import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chunkEnd, repeats } from './chunking.ts';

test('the first chunk may end at a clause once it is long enough', () => {
  const text = 'Sure, I can do that for you, just a second. ';
  assert.equal(text.slice(0, chunkEnd(text, true)), 'Sure, I can do that for you, ');
});

test('later chunks end only at a sentence', () => {
  const text = 'Sure, I can do that for you, just a second. Next one';
  assert.equal(text.slice(0, chunkEnd(text, false)), 'Sure, I can do that for you, just a second. ');
});

test('a short sentence is held and joined to the next', () => {
  const text = 'Okay. Opening it right now. ';
  assert.equal(text.slice(0, chunkEnd(text, false)), text);
});

test('an unfinished sentence is not cut', () => {
  assert.equal(chunkEnd('This sentence has no end yet', false), -1);
  // No whitespace after the dot yet: the next delta may continue "3.5".
  assert.equal(chunkEnd('You have about 3.', false), -1);
});

test('a decimal point is not a sentence end', () => {
  const text = 'You have about 3.5 gigabytes free. ';
  assert.equal(chunkEnd(text, false), text.length);
});

test('repeats catches a re-said sentence but not a shared lead-in', () => {
  const said = ['Sure, opening Spotify for you now.'];
  assert.equal(repeats('Sure, opening Spotify for you.', said), true);
  assert.equal(repeats('Spotify is playing your liked songs.', said), false);
  // One word is too little to score: only an exact re-say counts.
  assert.equal(repeats('Okay.', ['Okay, opening it.']), false);
  assert.equal(repeats('Goodbye.', ['See you. Goodbye.']), true);
});
