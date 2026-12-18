import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { defineTool, type Tool } from '../brain/ports.ts';
import { best, closest } from './fuzzy.ts';
import { jxa, run } from './macos.ts';

const APP_DIRS = [
  '/Applications',
  '/Applications/Utilities',
  '/System/Applications',
  '/System/Applications/Utilities',
  join(homedir(), 'Applications'),
];

export interface RunningApp {
  name: string;
  pid: number;
  frontmost: boolean;
}

/** Names of installed apps (bundle names without ".app"). */
export async function installedApps(): Promise<string[]> {
  const lists = await Promise.all(APP_DIRS.map((dir) => readdir(dir).catch(() => [] as string[])));
  return [...new Set(lists.flat().filter((f) => f.endsWith('.app')).map((f) => f.slice(0, -4)))];
}

/** Apps with a Dock icon, the frontmost first. No permission needed. */
export function runningApps(): Promise<RunningApp[]> {
  return jxa<RunningApp[]>(`
    ObjC.import('AppKit');
    function run() {
      const apps = ObjC.unwrap($.NSWorkspace.sharedWorkspace.runningApplications);
      const out = [];
      for (const a of apps) {
        if (a.activationPolicy !== $.NSApplicationActivationPolicyRegular) continue;
        out.push({ name: ObjC.unwrap(a.localizedName), pid: a.processIdentifier, frontmost: a.active });
      }
      out.sort((x, y) => Number(y.frontmost) - Number(x.frontmost));
      return JSON.stringify(out);
    }`);
}

/** Asks a running app to quit or hide, by pid. Quitting is the polite kind: the app may ask to save. */
function signalApp(pid: number, action: 'terminate' | 'hide'): Promise<boolean> {
  return jxa<boolean>(
    `ObjC.import('AppKit');
    function run(argv) {
      const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(argv[0]));
      return JSON.stringify(app.isNil() ? false : Boolean(app[argv[1]]));
    }`,
    [String(pid), action],
  );
}

async function findRunning(name: string): Promise<RunningApp | string> {
  const running = await runningApps();
  return (
    best(name, running, (a) => a.name) ??
    `ERROR: no running app is called "${name}". Running apps: ${running.map((a) => a.name).join(', ')}.`
  );
}

const APP_NAME = { type: 'string', description: 'Name of the app, e.g. "Safari" or "WebStorm"' };

export function appTools(): Tool[] {
  return [
    defineTool(
      'open_app',
      'Open an app, or bring it to the front if it is already running.',
      { name: APP_NAME },
      ['name'],
      async ({ name }) => {
        const wanted = String(name ?? '');
        const installed = await installedApps();
        const app = best(wanted, installed, (a) => a);
        if (!app) {
          return `ERROR: no app called "${wanted}" is installed. Closest names: ${closest(wanted, installed, (a) => a).join(', ')}.`;
        }
        await run('open', ['-a', app]);
        return `${app} is open and in front.`;
      },
    ),
    defineTool('quit_app', 'Quit a running app.', { name: APP_NAME }, ['name'], async ({ name }) => {
      const app = await findRunning(String(name ?? ''));
      if (typeof app === 'string') return app;
      await signalApp(app.pid, 'terminate');
      return `Asked ${app.name} to quit. It may ask the user about unsaved changes.`;
    }),
    defineTool('hide_app', 'Hide all windows of a running app.', { name: APP_NAME }, ['name'], async ({ name }) => {
      const app = await findRunning(String(name ?? ''));
      if (typeof app === 'string') return app;
      await signalApp(app.pid, 'hide');
      return `${app.name} is hidden.`;
    }),
    defineTool(
      'list_apps',
      'List the apps that are running now and which one is in front.',
      {},
      [],
      async () => {
        const running = await runningApps();
        const front = running.find((a) => a.frontmost);
        return `In front: ${front?.name ?? 'none'}. Running: ${running.map((a) => a.name).join(', ')}.`;
      },
    ),
  ];
}
