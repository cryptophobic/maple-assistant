import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import type { OpenAiAudio } from './adapters/openai-audio.ts';

const STARTUP_TIMEOUT_MS = 180_000;

/**
 * Makes sure services/audio is running: uses the one already up, otherwise
 * starts it and stops it again on quit. The first start downloads models.
 */
export class AudioServer {
  private child: ChildProcess | null = null;
  private starting: Promise<void> | null = null;
  private readonly root: string;
  private readonly client: OpenAiAudio;

  constructor(root: string, client: OpenAiAudio) {
    this.root = root;
    this.client = client;
  }

  ensure(): Promise<void> {
    this.starting ??= this.start().catch((e) => {
      this.starting = null;
      throw e;
    });
    return this.starting;
  }

  stop(): void {
    this.child?.kill();
    this.child = null;
  }

  private async start(): Promise<void> {
    if (await this.client.isUp()) return;
    console.log('[audio] starting services/audio …');
    const child = spawn(join(this.root, 'services/audio/start.sh'), { stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;
    let exited = false;
    child.on('exit', (code) => {
      exited = true;
      this.child = null;
      this.starting = null;
      console.log(`[audio] exited (${code})`);
    });
    child.stdout?.on('data', (d: Buffer) => process.stdout.write(`[audio] ${d}`));
    child.stderr?.on('data', (d: Buffer) => process.stderr.write(`[audio] ${d}`));

    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (exited) throw new Error('The audio server failed to start — see the [audio] lines in the log.');
      if (await this.client.isUp()) return;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error('The audio server did not come up in time.');
  }
}
