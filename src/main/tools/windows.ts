import { defineTool, type Tool } from '../brain/ports.ts';
import { runningApps } from './apps.ts';
import { best } from './fuzzy.ts';
import { ACCESSIBILITY_HINT, isPermissionError, jxa } from './macos.ts';

const POSITIONS = ['left', 'right', 'full', 'center', 'minimize'] as const;
type Position = (typeof POSITIONS)[number];

/**
 * Moves the front window of the process `pid`. Geometry comes from NSScreen
 * (bottom-left origin) and is flipped to the top-left origin Accessibility
 * uses. "full" fills the visible area; it is not macOS full-screen mode, which
 * would move the window to its own Space.
 */
const MOVE_WINDOW = `
  ObjC.import('AppKit');
  function run(argv) {
    const pid = Number(argv[0]), where = argv[1];
    const proc = Application('System Events').processes.whose({ unixId: pid })[0];
    if (proc.windows.length === 0) return JSON.stringify('no-window');
    const win = proc.windows[0];
    if (where === 'minimize') {
      win.attributes.byName('AXMinimized').value = true;
      return JSON.stringify('ok');
    }
    const primary = $.NSScreen.screens.objectAtIndex(0).frame;
    const v = $.NSScreen.mainScreen.visibleFrame;
    const x = v.origin.x, w = v.size.width, h = v.size.height;
    const y = primary.size.height - (v.origin.y + h);
    const half = Math.floor(w / 2);
    const box = {
      left: [x, y, half, h],
      right: [x + half, y, w - half, h],
      full: [x, y, w, h],
      center: [x + Math.floor(w * 0.15), y + Math.floor(h * 0.1), Math.floor(w * 0.7), Math.floor(h * 0.8)],
    }[where];
    // Twice: a window moved onto a new edge can clamp its size on the first pass.
    for (let i = 0; i < 2; i++) {
      win.position = [box[0], box[1]];
      win.size = [box[2], box[3]];
    }
    return JSON.stringify('ok');
  }`;

export function windowTools(): Tool[] {
  return [
    defineTool(
      'move_window',
      "Move or resize an app's front window: to the left or right half of the screen, to fill the screen, " +
        'to the center, or minimize it. Without an app name it acts on the app in front.',
      {
        position: { type: 'string', enum: POSITIONS, description: 'Where the window should go' },
        app: { type: 'string', description: 'Optional app name; defaults to the app in front' },
      },
      ['position'],
      async ({ position, app }) => {
        const where = String(position ?? '') as Position;
        if (!POSITIONS.includes(where)) return `ERROR: position must be one of ${POSITIONS.join(', ')}.`;
        const running = (await runningApps()).filter((a) => a.pid !== process.pid);
        const wanted = typeof app === 'string' ? app.trim() : '';
        const target = wanted ? best(wanted, running, (a) => a.name) : (running.find((a) => a.frontmost) ?? running[0]);
        if (!target) {
          return wanted
            ? `ERROR: no running app is called "${wanted}". Running apps: ${running.map((a) => a.name).join(', ')}.`
            : 'ERROR: no app is in front.';
        }
        try {
          const result = await jxa<string>(MOVE_WINDOW, [String(target.pid), where]);
          if (result === 'no-window') return `ERROR: ${target.name} has no open window.`;
        } catch (e) {
          if (isPermissionError(e)) return ACCESSIBILITY_HINT;
          throw e;
        }
        return where === 'minimize' ? `Minimized the ${target.name} window.` : `Moved the ${target.name} window: ${where}.`;
      },
    ),
  ];
}
