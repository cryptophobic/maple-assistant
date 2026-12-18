import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { saveCheckin } from './checkin.ts';
import { Journal, type TranscriptLine } from './journal.ts';
import type { Llm } from './ports.ts';

const newJournal = async () => new Journal(await mkdtemp(join(tmpdir(), 'journal-')));
const llm = (reply: string | Error): Llm => ({
  chatStream: async () => {
    if (reply instanceof Error) throw reply;
    return { content: reply, toolCalls: [] };
  },
});
const TALK: TranscriptLine[] = [
  { role: 'agent', text: 'How are you?' },
  { role: 'user', text: 'Pretty good, I finished the Spotify integration today.' },
];
const morning = new Date(2026, 11, 18, 9, 5);
const evening = new Date(2026, 11, 18, 19, 42);

test('a day is one file, a check-in is one section with notes and the transcript', async () => {
  const journal = await newJournal();
  const file = await saveCheckin(llm('**Mood:** good\n\n### Summary\n\nShipped Spotify.'), journal, TALK, morning);
  await saveCheckin(llm('**Mood:** tired'), journal, TALK, evening);

  assert.equal(file, join(journal.dir, '2026-12-18.md'));
  const text = await readFile(file!, 'utf8');
  assert.match(text, /^# Friday, December 18, 2026\n\n## Check-in — 09:05\n\n\*\*Mood:\*\* good/);
  assert.match(text, /\*\*Me:\*\* Pretty good, I finished the Spotify integration today\./);
  assert.equal(text.match(/^## Check-in — /gm)?.length, 2);
  assert.equal(text.match(/^# /gm)?.length, 1);
});

test('latest returns the notes of the newest check-in without its transcript', async () => {
  const journal = await newJournal();
  assert.equal(await journal.latest(), null);
  await saveCheckin(llm('**Mood:** good'), journal, TALK, new Date(2026, 11, 17, 20, 0));
  await saveCheckin(llm('**Mood:** early'), journal, TALK, morning);
  await saveCheckin(llm('**Mood:** tired\n\n### Follow-ups\n\n- call the bank'), journal, TALK, evening);

  assert.deepEqual(await journal.latest(), {
    day: '2026-12-18',
    notes: '**Mood:** tired\n\n### Follow-ups\n\n- call the bank',
  });
  assert.equal(await journal.hasEntryOn(morning), true);
  assert.equal(await journal.hasEntryOn(new Date(2026, 11, 19)), false);
});

test('the transcript is saved even when the notes cannot be written', async () => {
  const journal = await newJournal();
  const file = await saveCheckin(llm(new Error('LLM down')), journal, TALK, morning);

  const text = await readFile(file!, 'utf8');
  assert.match(text, /Notes could not be generated/);
  assert.match(text, /\*\*Me:\*\* Pretty good/);
});

test('a check-in the user said next to nothing in is not saved', async () => {
  const journal = await newJournal();
  const quiet: TranscriptLine[] = [{ role: 'agent', text: 'How are you?' }, { role: 'user', text: 'Fine, bye.' }];

  assert.equal(await saveCheckin(llm('notes'), journal, quiet, morning), null);
  assert.equal(await journal.hasEntryOn(morning), false);
});
