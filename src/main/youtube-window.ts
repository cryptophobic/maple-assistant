import { BrowserWindow } from 'electron';
import type { YoutubeAction, YoutubePlayer } from './tools/youtube.ts';

// YouTube requires embedded players to identify themselves through the HTTP
// Referer header, which a desktop app does not send by default; without it the
// player shows "error 153". Its guidance for desktop apps is an https URL made
// from the app's ID.
const REFERRER = 'https://assistant.local.app/';
const SEEK_SECONDS = 30;
/** How long a freshly loaded video gets to either start or show an error. */
const SETTLE_TIMEOUT_MS = 6_000;

// Run inside the embed page. The <video> element is the stable part of it —
// the error screen (unknown video, embedding refused, missing Referer) carries
// no class worth matching, but under it the video never gets any data.
const PROBE = `(() => {
  const v = document.querySelector('video');
  if (!v || v.readyState === 0) return 'empty';
  return v.readyState >= 2 && !v.paused ? 'playing' : 'loading';
})()`;

const CONTROL: Record<Exclude<YoutubeAction, 'close'>, string> = {
  pause: 'v.pause()',
  resume: 'v.play()',
  forward: `v.currentTime = Math.min(v.duration || Infinity, v.currentTime + ${SEEK_SECONDS})`,
  back: `v.currentTime = Math.max(0, v.currentTime - ${SEEK_SECONDS})`,
};

/**
 * A window showing YouTube's own embed page for one video. The page is loaded
 * directly rather than inside an iframe of ours: the Referer can then be set on
 * the request itself, as YouTube asks of desktop apps, and no page of ours has
 * to allow remote scripts.
 */
export class YoutubeWindow implements YoutubePlayer {
  private win: BrowserWindow | null = null;

  async play(videoId: string): Promise<boolean> {
    const win = this.window();
    const url = `https://www.youtube.com/embed/${encodeURIComponent(videoId)}?autoplay=1&rel=0`;
    try {
      await win.loadURL(url, { httpReferrer: REFERRER });
    } catch {
      return false;
    }
    const deadline = Date.now() + SETTLE_TIMEOUT_MS;
    let state = 'empty';
    while (Date.now() < deadline) {
      if (win.isDestroyed()) return false;
      state = (await win.webContents.executeJavaScript(PROBE).catch(() => 'empty')) as string;
      if (state !== 'empty' && !win.isVisible()) win.showInactive();
      if (state === 'playing') return true;
      await new Promise((r) => setTimeout(r, 300));
    }
    // Data arriving but not playing yet is a slow connection; no data at all is
    // YouTube's error screen.
    return state === 'loading';
  }

  async control(action: YoutubeAction): Promise<boolean> {
    const win = this.win;
    if (!win || win.isDestroyed()) return false;
    if (action === 'close') {
      win.destroy();
      return true;
    }
    const script = `(() => { const v = document.querySelector('video'); if (!v) return false; ${CONTROL[action]}; return true; })()`;
    return (await win.webContents.executeJavaScript(script).catch(() => false)) as boolean;
  }

  close(): void {
    this.win?.destroy();
  }

  private window(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const win = new BrowserWindow({
      width: 960,
      height: 540,
      show: false,
      title: 'YouTube',
      backgroundColor: '#000000',
      webPreferences: {
        // A voice command is not a click, and playback has to start without one.
        autoplayPolicy: 'no-user-gesture-required',
        // The video keeps playing while the user works in another app.
        backgroundThrottling: false,
      },
    });
    // Links in the player (the YouTube logo, end-screen suggestions) would
    // navigate this bare window to the full site; they are not followed.
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.on('closed', () => {
      if (this.win === win) this.win = null;
    });
    this.win = win;
    return win;
  }
}
