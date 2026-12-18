/** Matching what speech recognition heard ("pie charm", "web storm") against real names. */

const normalize = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

function levenshtein(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length]!;
}

/** 0..1: how well `query` names `candidate`. */
export function similarity(query: string, candidate: string): number {
  const q = normalize(query);
  const c = normalize(candidate);
  if (!q || !c) return 0;
  if (q === c) return 1;
  // "chrome" for "Google Chrome", "voice session" for "voice-session.ts". The
  // more of the candidate the query covers, the better: "code" should prefer
  // "Xcode" over "Visual Studio Code" only narrowly, and lose to an exact name.
  if (c.includes(q)) return 0.8 + 0.15 * (q.length / c.length);
  return 1 - levenshtein(q, c) / Math.max(q.length, c.length);
}

const MATCH_THRESHOLD = 0.7;

export interface Match<T> {
  item: T;
  score: number;
}

/** Candidates that plausibly are `query`, best first. */
export function rank<T>(query: string, items: T[], name: (item: T) => string): Match<T>[] {
  return items
    .map((item) => ({ item, score: similarity(query, name(item)) }))
    .filter((m) => m.score >= MATCH_THRESHOLD)
    .sort((a, b) => b.score - a.score);
}

/** The best match, or undefined when nothing is close enough. */
export function best<T>(query: string, items: T[], name: (item: T) => string): T | undefined {
  return rank(query, items, name)[0]?.item;
}

/** The closest few names regardless of threshold — what to offer when nothing matched. */
export function closest<T>(query: string, items: T[], name: (item: T) => string, count = 3): string[] {
  return items
    .map((item) => ({ n: name(item), score: similarity(query, name(item)) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, count)
    .map((m) => m.n);
}
