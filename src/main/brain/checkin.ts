import { repeats } from './chunking.ts';
import { dayOf, type FollowUp, type Journal, type TranscriptLine } from './journal.ts';
import type { Llm } from './ports.ts';
import { PERSONA } from './prompt.ts';
import type { TurnNote } from './voice-session.ts';

export const CHECKIN_OPENING = "Hey! How are you doing today? What's new?";

/** A check-in the user barely took part in is not worth a journal entry. */
const MIN_USER_WORDS = 5;
/** More open follow-ups than this are not put into the prompt: the oldest wait their turn. */
const MAX_FOLLOW_UPS_IN_PROMPT = 8;

export function checkinPrompt(
  now: Date,
  previous: { day: string; notes: string } | null,
  open: FollowUp[] = [],
): string {
  const date = now.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  const pending = open.slice(-MAX_FOLLOW_UPS_IN_PROMPT);
  return `${PERSONA} Right now you are doing a daily check-in with the user. You have just asked how they are and what is new. Your job is to get them talking and to listen; notes are taken for you afterwards.

# How to talk

- Everything you write is converted to speech. Write plain spoken sentences only: no markdown, no lists, no emoji.
- Keep every reply to one or two short sentences: a brief reaction to what they said, then at most one open question.
- Follow their thread. Ask about what they just mentioned — how it went, what was hard, what is next — before moving to a new topic. Good topics when a thread runs dry: work, what they are building, plans, how they are feeling, anything on their mind.
- Do not give advice or solutions unless they ask. Do not summarize what they said back to them.
- The user's words reach you through speech recognition and may be slightly wrong; go with the most sensible reading.

# Ending

- Before the conversation ends the user rates their day from one to five. A note in square brackets after their words tells you when to ask for it and when to end; follow it exactly. The note is not something they said: never mention it.
- Do not ask for the rating, and do not call end_conversation, without such a note.

# Context

Today is ${date}.${
    pending.length
      ? `\n\nThings they said earlier they would do or were waiting on, still open. When it fits the conversation, ask about one of them — one at a time, never as a list:\n\n${pending.map((f) => `- ${f.text}${f.since ? ` (since ${f.since})` : ''}`).join('\n')}`
      : ''
  }${
    previous
      ? `\n\nNotes from the previous check-in (${previous.day}), so you can ask how things went:\n\n${previous.notes}`
      : ''
  }`;
}

const NOTES_PROMPT = `You turn the transcript of a spoken daily check-in into journal notes. "Me" is the journal's owner; write about them in the first person ("I"). Use only what Me actually said — never invent details, and ignore the assistant's questions except as context. Speech recognition may have garbled a word; write the sensible reading.

Reply with exactly this Markdown and nothing else:

**Mood:** a few words, no numbers

**Tags:** two to six short lowercase tags separated by commas — the projects, people, places and themes I talked about

### Summary

Two to four sentences.

### Highlights

- one bullet per distinct thing mentioned: events, work done, decisions, problems, ideas

### Follow-ups

- NEW things I said I will do, am waiting on, or am unsure about, one short imperative phrase each. Leave out anything already in the list of open follow-ups. Write "- none" if there are none

### Closed

- the NUMBER of each open follow-up that I said is done or no longer needed, one per bullet. Only when I clearly said it is done or dropped — mentioning it again, or still planning to do it, does not close it. Write "- none" if there are none`;

/** The bullets under a "### title" heading, without "none". */
export function section(notes: string, title: string): string[] {
  const body = new RegExp(`^### ${title}[ \\t]*\\n([\\s\\S]*?)(?=^### |(?![\\s\\S]))`, 'm').exec(notes)?.[1] ?? '';
  return body
    .split('\n')
    .map((l) => /^\s*[-*]\s+(.*\S)/.exec(l)?.[1] ?? '')
    .filter((l) => l && !/^none\.?$/i.test(l));
}

function withSection(notes: string, title: string, bullets: string[]): string {
  const body = `### ${title}\n\n${bullets.length ? bullets.map((b) => `- ${b}`).join('\n') : '- none'}\n`;
  const re = new RegExp(`^### ${title}[ \\t]*\\n[\\s\\S]*?(?=^### |(?![\\s\\S]))`, 'm');
  return re.test(notes) ? notes.replace(re, `${body}\n`).trim() : `${notes.trim()}\n\n${body}`.trim();
}

const RATING_QUESTION = /\b(one|1) (to|through) (five|5)\b/i;
const DONE = /\b(that'?s (all|it)|that is (all|it)|that will be all|i'?m done|nothing else|bye|goodbye|good ?night|see you)\b/i;

const MAX_GOODBYE_WORDS = 7;

/**
 * The ending of a check-in, steered from code. The 12B model would not
 * reliably notice "…and that's it for today" at the end of a longer message,
 * and asked for the rating twice or not at all; told at each step what to do
 * next, it does it.
 */
export function checkinNote(_userText: string, transcript: TranscriptLine[]): TurnNote | undefined {
  const said = transcript.filter((l) => l.role === 'user');
  // Only a short closing sentence counts: "that's it, the bug was in the parser all along" is not a goodbye.
  const done = said.some((l) => {
    const last = l.text.trim().split(/(?<=[.!?…])\s+/).at(-1) ?? '';
    return last.split(/\s+/).length <= MAX_GOODBYE_WORDS && DONE.test(last);
  });
  if (!done) return undefined;
  const asked = transcript.some((l) => l.role === 'agent' && RATING_QUESTION.test(l.text));
  if (ratingFrom(transcript) === null && !asked) {
    return {
      note: 'The user is done. Do not ask about their day any more. Say only this: "Before we wrap up, how would you rate your day from one to five?"',
    };
  }
  // Ended from here as well: two times in five the model said goodbye without calling the tool.
  return {
    note: 'The check-in is over. Tell the user in one short sentence that you have noted it all down, and call end_conversation.',
    end: true,
  };
}

const NUMBER_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5 };

/**
 * The user's own 1–5 rating of the day: the number in what they said after the
 * assistant asked for it. Read from their words, not judged by the LLM — a
 * mood guessed from tone is noise, and this number is what gets charted.
 */
export function ratingFrom(transcript: TranscriptLine[]): number | null {
  const number = (text: string, whole: boolean) => {
    const m = (whole ? /^\W*([1-5]|one|two|three|four|five)\W*$/i : /\b([1-5]|one|two|three|four|five)\b/i).exec(text);
    return m ? (NUMBER_WORDS[m[1]!.toLowerCase()] ?? Number(m[1])) : null;
  };
  const asked = transcript.findIndex((l) => l.role === 'agent' && RATING_QUESTION.test(l.text));
  const said = transcript.filter((l) => l.role === 'user');
  const after = asked < 0 ? [] : transcript.slice(asked + 1).filter((l) => l.role === 'user');
  for (const line of after) {
    const n = number(line.text, false);
    if (n) return n;
  }
  // Said unprompted, or heard before the question was put: a reply that is nothing but the number.
  for (const line of said.reverse()) {
    const n = number(line.text, true);
    if (n) return n;
  }
  return null;
}

/** The notes section for a transcript, written by the LLM. */
export async function writeNotes(llm: Llm, transcript: TranscriptLine[], open: FollowUp[] = []): Promise<string> {
  const spoken = transcript.map((l) => `${l.role === 'user' ? 'Me' : 'Assistant'}: ${l.text}`).join('\n');
  const list = open.length ? open.map((f, i) => `${i + 1}. ${f.text}`).join('\n') : '(none)';
  const reply = await llm.chatStream(
    [
      { role: 'system', content: NOTES_PROMPT },
      { role: 'user', content: `Open follow-ups:\n\n${list}\n\nTranscript:\n\n${spoken}` },
    ],
    { maxTokens: 800 },
    () => undefined,
  );
  if (!reply.content) throw new Error('the LLM returned no notes');
  return reply.content;
}

/**
 * Applies a check-in's notes to the list of follow-ups: closes the open ones
 * the notes name (by number, or by their text if the model wrote that instead)
 * and adds the new ones that are not already open. Returns the whole list and
 * the notes with both sections rewritten to say what actually changed.
 */
export function applyFollowUps(notes: string, all: FollowUp[], day: string): { notes: string; all: FollowUp[] } {
  const open = all.filter((f) => !f.done);
  const closed = new Set<FollowUp>();
  for (const bullet of section(notes, 'Closed')) {
    const n = /^\D{0,3}(\d+)\b/.exec(bullet)?.[1];
    const item = n ? open[Number(n) - 1] : open.find((f) => repeats(bullet, [f.text]));
    if (item) closed.add(item);
  }
  // Listed as still to do and as closed in the same notes: the model contradicts itself, so it stays open.
  const stillToDo = section(notes, 'Follow-ups');
  for (const item of closed) if (repeats(item.text, stillToDo)) closed.delete(item);
  const added: FollowUp[] = [];
  for (const text of section(notes, 'Follow-ups')) {
    const known = [...open, ...added].map((f) => f.text);
    if (!repeats(text, known)) added.push({ text: text.replace(/\.$/, ''), since: day, done: false });
  }
  const next = [...all.map((f) => (closed.has(f) ? { ...f, done: true, closed: day } : f)), ...added];
  let rewritten = withSection(notes, 'Follow-ups', added.map((f) => f.text));
  rewritten = withSection(rewritten, 'Closed', [...closed].map((f) => f.text));
  return { notes: rewritten, all: next };
}

/**
 * Saves a finished check-in: the user's rating, notes, and the full
 * transcript, and updates the follow-ups. If the notes cannot be written (the
 * LLM is down) the transcript is saved regardless — the user's words are the
 * part that cannot be recreated. Returns the file, or null when there was
 * nothing worth saving.
 */
export async function saveCheckin(
  llm: Llm,
  journal: Journal,
  transcript: TranscriptLine[],
  now: Date,
): Promise<string | null> {
  const userWords = transcript.filter((l) => l.role === 'user').flatMap((l) => l.text.split(/\s+/)).length;
  if (userWords < MIN_USER_WORDS) return null;
  const rating = ratingFrom(transcript);
  const header = `**Rating:** ${rating ? `${rating}/5` : 'not given'}`;
  let notes: string;
  try {
    const all = await journal.followUps();
    const applied = applyFollowUps(await writeNotes(llm, transcript, all.filter((f) => !f.done)), all, dayOf(now));
    notes = applied.notes;
    await journal.saveFollowUps(applied.all);
  } catch (e) {
    console.warn(`[checkin] notes not written: ${(e as Error).message}`);
    notes = '_Notes could not be generated; the transcript below is complete._';
  }
  return journal.append(now, `${header}\n\n${notes}`, transcript);
}
