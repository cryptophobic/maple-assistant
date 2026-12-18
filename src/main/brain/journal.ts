import { appendFile, mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

export interface TranscriptLine {
  role: 'user' | 'agent';
  text: string;
}

const pad = (n: number) => String(n).padStart(2, '0');
/** Local calendar day, which is what "today's check-in" means to the user. */
const dayOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const ENTRY_HEADING = /^## Check-in — /m;
const TRANSCRIPT_START = '<details><summary>Transcript</summary>';

/**
 * The check-in journal: one Markdown file per day, one section per check-in.
 * Plain files on purpose — the user reads them, and whatever analyses them
 * later needs no database. Each entry is notes first, then the full
 * transcript folded away, so nothing said is lost to a bad summary.
 */
export class Journal {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  fileFor(date: Date): string {
    return join(this.dir, `${dayOf(date)}.md`);
  }

  async append(date: Date, notes: string, transcript: TranscriptLine[]): Promise<string> {
    const file = this.fileFor(date);
    await mkdir(this.dir, { recursive: true });
    const isNew = !(await stat(file).catch(() => null));
    const title = date.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    const spoken = transcript.map((l) => `**${l.role === 'user' ? 'Me' : 'Assistant'}:** ${l.text}`).join('\n\n');
    const entry = [
      `## Check-in — ${pad(date.getHours())}:${pad(date.getMinutes())}`,
      notes.trim(),
      `${TRANSCRIPT_START}\n\n${spoken}\n\n</details>`,
    ].join('\n\n');
    await appendFile(file, `${isNew ? `# ${title}\n\n` : '\n'}${entry}\n`);
    return file;
  }

  async hasEntryOn(date: Date): Promise<boolean> {
    return Boolean(await stat(this.fileFor(date)).catch(() => null));
  }

  /** The notes (not the transcript) of the most recent check-in, and its day. */
  async latest(): Promise<{ day: string; notes: string } | null> {
    const files = (await readdir(this.dir).catch(() => [] as string[]))
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
      .sort();
    const newest = files.at(-1);
    if (!newest) return null;
    const text = await readFile(join(this.dir, newest), 'utf8');
    const last = text.split(ENTRY_HEADING).at(-1) ?? '';
    // Drop the heading's own line (the time) and everything from the transcript on.
    const notes = last.slice(last.indexOf('\n') + 1).split(TRANSCRIPT_START)[0]!.trim();
    return notes ? { day: newest.slice(0, 10), notes } : null;
  }
}
