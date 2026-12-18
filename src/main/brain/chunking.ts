/** Cutting a streamed reply into pieces worth sending to TTS. */

// A sentence shorter than this is held and joined to the next, so TTS gets
// phrases with natural prosody rather than "Sure." on its own.
const MIN_SENTENCE_CHARS = 20;
// The first chunk of a turn may end at a clause (comma, dash, colon) once it is
// this long: a short first chunk is what gets the user hearing something
// sooner. Later chunks are whole sentences — better prosody, and by then
// playback is ahead of synthesis anyway.
const FIRST_CHUNK_MIN_CHARS = 25;
// Word-set overlap above which a chunk counts as a re-say of an earlier sentence.
const REPEAT_SIMILARITY = 0.7;

/** End index of the first speakable chunk in `text`, or -1 if there is none yet. */
export function chunkEnd(text: string, first: boolean): number {
  const re = first ? /[.!?…,;:—–]+["”)]*\s+|\n+/g : /[.!?…]+["”)]*\s+|\n+/g;
  const min = first ? FIRST_CHUNK_MIN_CHARS : MIN_SENTENCE_CHARS;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const end = m.index + m[0].length;
    if (end >= min) return end;
  }
  return -1;
}

function wordSet(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}'’]+/gu) ?? []);
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / (a.size + b.size - shared);
}

/**
 * After a tool call a small model tends to re-say its pre-tool sentence in the
 * next round ("Sure, opening Spotify." twice). True when `chunk` mostly matches
 * a sentence in `said`.
 */
export function repeats(chunk: string, said: string[]): boolean {
  const words = wordSet(chunk);
  const sentences = said.flatMap((s) => s.split(/(?<=[.!?…])\s+/));
  // One word is too little for an overlap score: «Okay.» would match any
  // sentence that is just «Okay, …». Only an exact re-say counts.
  if (words.size < 2) return sentences.some((s) => s.trim().toLowerCase() === chunk.trim().toLowerCase());
  return sentences.some((s) => jaccard(words, wordSet(s)) >= REPEAT_SIMILARITY);
}
