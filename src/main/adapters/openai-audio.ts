import type { Stt, Tts } from '../brain/ports.ts';

const TIMEOUT_MS = 30_000;

export interface OpenAiAudioOptions {
  baseUrl: string;
  voice: string;
  language: string;
  sampleRate: number;
}

/**
 * STT and TTS over the OpenAI audio API, as served by services/audio. Two
 * extensions the real OpenAI API lacks are used for speech: `response_format:
 * "pcm"` at a chosen `sample_rate`.
 */
export class OpenAiAudio implements Stt, Tts {
  readonly sampleRate: number;
  private readonly opts: OpenAiAudioOptions;

  constructor(opts: OpenAiAudioOptions) {
    this.opts = opts;
    this.sampleRate = opts.sampleRate;
  }

  async isUp(): Promise<boolean> {
    const url = this.opts.baseUrl.replace(/\/v1\/?$/, '/health');
    const res = await fetch(url, { signal: AbortSignal.timeout(2000) }).catch(() => null);
    return res?.ok ?? false;
  }

  async transcribe(wav: Buffer, signal?: AbortSignal): Promise<string> {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(wav)]), 'turn.wav');
    form.append('model', 'whisper');
    form.append('language', this.opts.language);
    const startedAt = Date.now();
    const res = await this.post('/audio/transcriptions', form, signal);
    const text = ((await res.json()) as { text?: string }).text?.trim() ?? '';
    console.log(`[stt] ${Date.now() - startedAt}ms: "${text.slice(0, 80)}"`);
    return text;
  }

  async speak(text: string, signal?: AbortSignal): Promise<Buffer> {
    const startedAt = Date.now();
    const res = await this.post(
      '/audio/speech',
      JSON.stringify({ input: text, voice: this.opts.voice, response_format: 'pcm', sample_rate: this.sampleRate }),
      signal,
      { 'Content-Type': 'application/json' },
    );
    const pcm = Buffer.from(await res.arrayBuffer());
    console.log(
      `[tts] ${Date.now() - startedAt}ms → ${(pcm.length / 2 / this.sampleRate).toFixed(1)}s: "${text.slice(0, 60)}"`,
    );
    return pcm;
  }

  private async post(
    path: string,
    body: FormData | string,
    signal?: AbortSignal,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const res = await fetch(`${this.opts.baseUrl}${path}`, {
      method: 'POST',
      headers,
      body,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Audio server ${res.status}: ${text.slice(0, 200)}`);
    }
    return res;
  }
}
