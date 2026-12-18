import assert from 'node:assert/strict';
import { test } from 'node:test';
import { best, rank } from './fuzzy.ts';

const APPS = ['PyCharm', 'WebStorm', 'Google Chrome', 'Xcode', 'Visual Studio Code', 'Terminal', 'Telegram', 'Notes'];
const pick = (heard: string) => best(heard, APPS, (a) => a);

test('names as speech recognition writes them still match', () => {
  assert.equal(pick('pie charm'), 'PyCharm');
  assert.equal(pick('web storm'), 'WebStorm');
  assert.equal(pick('the terminal'), 'Terminal');
});

test('part of a name is enough', () => {
  assert.equal(pick('chrome'), 'Google Chrome');
  assert.equal(pick('vs code'), undefined); // an abbreviation is not a part
  assert.equal(pick('studio code'), 'Visual Studio Code');
});

test('an exact name beats a longer name that contains it', () => {
  assert.equal(best('notes', ['Yonaka Notes', 'Notes'], (a) => a), 'Notes');
});

test('an unrelated name matches nothing', () => {
  assert.equal(pick('foobar'), undefined);
});

test('rank orders a file above its test file', () => {
  const files = ['voice-session.test.ts', 'voice-session.ts'];
  assert.deepEqual(
    rank('voice session', files, (f) => f).map((m) => m.item),
    ['voice-session.ts', 'voice-session.test.ts'],
  );
});
