import type { Tts } from './ports.ts';

// Chosen before the answer exists, so each must fit a request ("open Spotify")
// as well as a question ("what is running?").
const PHRASES = ['One moment.', 'Sure, one sec.', 'Okay, just a second.'];

/** Short phrases synthesized once and replayed while a tool runs. */
export class Acks {
  private clips: Buffer[] = [];
  private preparing: Promise<void> | null = null;
  private last = -1;
  private readonly tts: Tts;

  constructor(tts: Tts) {
    this.tts = tts;
  }

  /** Safe to call repeatedly; a failure just leaves the assistant without acks until the next call. */
  prepare(): Promise<void> {
    if (this.clips.length) return Promise.resolve();
    this.preparing ??= Promise.all(PHRASES.map((p) => this.tts.speak(p)))
      .then((clips) => void (this.clips = clips))
      .catch(() => undefined)
      .finally(() => (this.preparing = null));
    return this.preparing;
  }

  /** A clip, never the same one twice in a row; null until prepare() has finished. */
  next = (): Buffer | null => {
    if (this.clips.length === 0) return null;
    this.last = (this.last + 1 + Math.floor(Math.random() * (this.clips.length - 1))) % this.clips.length;
    return this.clips[this.last] ?? null;
  };
}
