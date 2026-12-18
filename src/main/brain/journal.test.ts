import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyFollowUps, checkinNote, ratingFrom, saveCheckin } from './checkin.ts';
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
  assert.match(text, /^# Friday, December 18, 2026\n\n## Check-in — 09:05\n\n\*\*Rating:\*\* not given\n\n\*\*Mood:\*\* good/);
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
    notes: '**Rating:** not given\n\n**Mood:** tired\n\n### Follow-ups\n\n- call the bank\n\n### Closed\n\n- none',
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

test('the rating is the number the user said after being asked for it', () => {
  const ask: TranscriptLine = { role: 'agent', text: 'Before we wrap up, how would you rate your day from one to five?' };
  assert.equal(ratingFrom([...TALK, ask, { role: 'user', text: "Hmm, I'd say four." }]), 4);
  assert.equal(ratingFrom([...TALK, ask, { role: 'user', text: 'A solid 3 out of 5.' }]), 3);
  assert.equal(ratingFrom([...TALK, ask, { role: 'user', text: 'I would rather not.' }]), null);
  assert.equal(ratingFrom([...TALK, { role: 'user', text: '3.' }, ask, { role: 'user', text: 'Bye.' }]), 3);
  // "one" before the question is not a rating.
  assert.equal(ratingFrom([{ role: 'user', text: 'That one was hard.' }, ...TALK]), null);
});

test('follow-ups stay open until a check-in closes them, and are not added twice', async () => {
  const journal = await newJournal();
  const first = '**Mood:** ok\n\n### Follow-ups\n\n- Call the dentist\n- Draw the avatar in Rive\n\n### Closed\n\n- none';
  await saveCheckin(llm(first), journal, TALK, new Date(2026, 11, 17, 20, 0));
  const second = '**Mood:** ok\n\n### Follow-ups\n\n- Call the dentist.\n- Book flights\n\n### Closed\n\n- 2';
  const rated: TranscriptLine[] = [...TALK, { role: 'agent', text: 'Rate your day from one to five?' }, { role: 'user', text: 'Five.' }];
  const file = await saveCheckin(llm(second), journal, rated, evening);

  assert.deepEqual(await journal.followUps(), [
    { text: 'Call the dentist', since: '2026-12-17', done: false },
    { text: 'Book flights', since: '2026-12-18', done: false },
    { text: 'Draw the avatar in Rive', since: '2026-12-17', done: true, closed: '2026-12-18' },
  ]);
  const entry = await readFile(file!, 'utf8');
  assert.match(entry, /\*\*Rating:\*\* 5\/5/);
  // The entry says what changed, in words: the new item only, and the closed one by name.
  assert.match(entry, /### Follow-ups\n\n- Book flights\n\n### Closed\n\n- Draw the avatar in Rive/);
});

test('a follow-up ticked by hand in the file counts as done', async () => {
  const journal = await newJournal();
  await journal.saveFollowUps([{ text: 'Call the dentist', since: '2026-12-17', done: false }]);
  const path = join(journal.dir, 'follow-ups.md');
  await writeFile(path, (await readFile(path, 'utf8')).replace('- [ ]', '- [x]'));

  assert.deepEqual(await journal.followUps(), [{ text: 'Call the dentist', since: '2026-12-17', done: true }]);
  assert.equal(applyFollowUps('### Closed\n\n- 1', await journal.followUps(), '2026-12-18').all[0]!.closed, undefined);
});

test('the ending is steered step by step: ask for the rating once, then end', () => {
  const ask: TranscriptLine = { role: 'agent', text: 'Before we wrap up, how would you rate your day from one to five?' };
  const note = (lines: TranscriptLine[]) => checkinNote(lines.at(-1)!.text, lines)?.note;
  const done: TranscriptLine = { role: 'user', text: "I also want a new microphone. That's it for today." };

  assert.equal(note(TALK), undefined);
  assert.equal(note([...TALK, { role: 'user', text: "That's it, the bug was in the parser all along." }]), undefined);
  assert.match(note([...TALK, done])!, /how would you rate your day/);
  assert.match(note([...TALK, done, ask, { role: 'user', text: 'Four.' }])!, /call end_conversation/);
  // Declined, or just "bye" again: asked once is enough.
  assert.match(note([...TALK, done, ask, { role: 'user', text: 'No idea.' }])!, /call end_conversation/);
  // Rated without being asked: nothing left to ask.
  assert.match(note([...TALK, { role: 'user', text: 'Four.' }, { role: 'user', text: 'Okay, bye.' }])!, /call end_conversation/);
});

test('a follow-up the notes both repeat and close stays open', () => {
  const all = [{ text: 'Buy a new microphone', since: '2026-12-17', done: false }];
  const notes = '### Follow-ups\n\n- Buy a new microphone\n\n### Closed\n\n- 1';
  assert.deepEqual(applyFollowUps(notes, all, '2026-12-18').all, all);
});
