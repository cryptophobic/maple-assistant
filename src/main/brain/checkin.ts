import type { Journal, TranscriptLine } from './journal.ts';
import type { Llm } from './ports.ts';

export const CHECKIN_OPENING = "Hey! How are you doing today? What's new?";

/** A check-in the user barely took part in is not worth a journal entry. */
const MIN_USER_WORDS = 5;

export function checkinPrompt(now: Date, previous: { day: string; notes: string } | null): string {
  const date = now.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  return `You are a personal voice assistant doing a daily check-in with the user. You have just asked how they are and what is new. Your job is to get them talking and to listen; notes are taken for you afterwards.

# How to talk

- Everything you write is converted to speech. Write plain spoken sentences only: no markdown, no lists, no emoji.
- Keep every reply to one or two short sentences: a brief reaction to what they said, then at most one open question.
- Follow their thread. Ask about what they just mentioned — how it went, what was hard, what is next — before moving to a new topic. Good topics when a thread runs dry: work, what they are building, plans, how they are feeling, anything on their mind.
- Do not give advice or solutions unless they ask. Do not summarize what they said back to them.
- The user's words reach you through speech recognition and may be slightly wrong; go with the most sensible reading.
- When the user says they are done or says goodbye, tell them in one sentence that you have noted it all down, and call end_conversation.

# Context

Today is ${date}.${
    previous
      ? `\n\nNotes from the previous check-in (${previous.day}), so you can ask how things went:\n\n${previous.notes}`
      : ''
  }`;
}

const NOTES_PROMPT = `You turn the transcript of a spoken daily check-in into journal notes. "Me" is the journal's owner; write about them in the first person ("I"). Use only what Me actually said — never invent details, and ignore the assistant's questions except as context. Speech recognition may have garbled a word; write the sensible reading.

Reply with exactly this Markdown and nothing else:

**Mood:** a few words

### Summary

Two to four sentences.

### Highlights

- one bullet per distinct thing mentioned: events, work done, decisions, problems, ideas

### Follow-ups

- things I said I will do, am waiting on, or am unsure about; write "- none" if there are none`;

/** The notes section for a transcript, written by the LLM. */
export async function writeNotes(llm: Llm, transcript: TranscriptLine[]): Promise<string> {
  const spoken = transcript.map((l) => `${l.role === 'user' ? 'Me' : 'Assistant'}: ${l.text}`).join('\n');
  const reply = await llm.chatStream(
    [
      { role: 'system', content: NOTES_PROMPT },
      { role: 'user', content: `Transcript:\n\n${spoken}` },
    ],
    { maxTokens: 700 },
    () => undefined,
  );
  if (!reply.content) throw new Error('the LLM returned no notes');
  return reply.content;
}

/**
 * Saves a finished check-in: notes plus the full transcript. If the notes
 * cannot be written (the LLM is down) the transcript is saved regardless — the
 * user's words are the part that cannot be recreated. Returns the file, or
 * null when there was nothing worth saving.
 */
export async function saveCheckin(
  llm: Llm,
  journal: Journal,
  transcript: TranscriptLine[],
  now: Date,
): Promise<string | null> {
  const userWords = transcript.filter((l) => l.role === 'user').flatMap((l) => l.text.split(/\s+/)).length;
  if (userWords < MIN_USER_WORDS) return null;
  let notes: string;
  try {
    notes = await writeNotes(llm, transcript);
  } catch (e) {
    console.warn(`[checkin] notes not written: ${(e as Error).message}`);
    notes = '_Notes could not be generated; the transcript below is complete._';
  }
  return journal.append(now, notes, transcript);
}
