import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

/** Runs a command and returns its trimmed stdout; a non-zero exit rejects with stderr as the message. */
export async function run(command: string, args: string[], timeoutMs = 10_000): Promise<string> {
  try {
    const { stdout } = await exec(command, args, { timeout: timeoutMs });
    return stdout.trim();
  } catch (e) {
    const err = e as Error & { stderr?: string };
    throw new Error(err.stderr?.trim() || err.message);
  }
}

/**
 * Runs JavaScript for Automation and returns what its `run(argv)` returned,
 * parsed from JSON. Scripts use the ObjC bridge (NSWorkspace, NSScreen) where
 * they can, because that needs no permission; anything through System Events
 * needs the user to grant Accessibility.
 */
export async function jxa<T>(script: string, args: string[] = []): Promise<T> {
  const out = await run('osascript', ['-l', 'JavaScript', '-e', script, ...args]);
  return JSON.parse(out) as T;
}

/** True when an osascript failure is macOS refusing Accessibility or Automation. */
export function isPermissionError(e: unknown): boolean {
  return /assistive access|not authorized|-25211|-1743|-1719/i.test((e as Error).message);
}

export const ACCESSIBILITY_HINT =
  'ERROR: macOS has not allowed this yet. Tell the user to open System Settings, Privacy & Security, ' +
  'Accessibility, and enable the app they started the assistant from, then try again.';
