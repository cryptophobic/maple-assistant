import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  net,
  Notification,
  protocol,
  screen,
  session,
  systemPreferences,
  Tray,
} from 'electron';
import { IPC, type SessionEvent, type SessionMode } from '../shared/protocol.ts';
import { OpenAiAudio } from './adapters/openai-audio.ts';
import { OpenAiLlm } from './adapters/openai-llm.ts';
import { AudioServer } from './audio-server.ts';
import { Acks } from './brain/acks.ts';
import { CHECKIN_OPENING, checkinNote, checkinPrompt, saveCheckin } from './brain/checkin.ts';
import { Journal } from './brain/journal.ts';
import { systemPrompt } from './brain/prompt.ts';
import { buildTools } from './brain/tools.ts';
import { VoiceSession, warmUp } from './brain/voice-session.ts';
import { loadConfig } from './config.ts';
import { createSpotify } from './tools/spotify/tools.ts';
import { YoutubeWindow } from './youtube-window.ts';

const config = loadConfig(app.getAppPath());
const llm = new OpenAiLlm(config.llm);
const audio = new OpenAiAudio(config.audio);
const audioServer = new AudioServer(config.root, audio);
const acks = new Acks(audio);
const youtube = new YoutubeWindow();
const journal = new Journal(config.checkin.journalDir);
/** As configured, so Maple names the real keys when asked how to use her. */
const HOTKEYS = { talk: config.hotkey, checkin: config.checkin.hotkey };

const RENDERER_DIR = join(import.meta.dirname, '../renderer');
const AVATAR_FILE = join(config.root, 'assets/avatar/avatar.riv');
const WINDOW = { width: 340, height: 620, margin: 24 };
/** The compact view: the face alone, on whatever is behind the window. */
const COMPACT = { width: 240, height: 260 };

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let voice: VoiceSession | null = null;
let voiceMode: SessionMode = 'assistant';
/** Check-ins being written to the journal; quitting waits for them. */
const saving = new Set<Promise<unknown>>();
// Built once, not per conversation: the Spotify tools hold a login whose
// refresh token rotates, and two copies would invalidate each other.
const spotify = config.spotify ? createSpotify(config.spotify, { musicStarted: () => voice?.endAfterReply() }) : null;
const tools = buildTools(
  { endConversation: () => voice?.endAfterTurn() },
  spotify?.tools,
  config.youtubeApiKey ? { apiKey: config.youtubeApiKey, player: youtube, channel: config.youtubeChannel } : undefined,
);

// The built renderer is served from app://renderer/ rather than file://: the VAD
// fetches its model and WASM and loads an AudioWorklet, none of which work from
// file URLs.
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

function createWindow(): BrowserWindow {
  const { workArea } = screen.getPrimaryDisplay();
  const w = new BrowserWindow({
    width: WINDOW.width,
    height: WINDOW.height,
    x: workArea.x + workArea.width - WINDOW.width - WINDOW.margin,
    y: workArea.y + workArea.height - WINDOW.height - WINDOW.margin,
    show: false,
    alwaysOnTop: true,
    resizable: false,
    fullscreenable: false,
    titleBarStyle: 'hiddenInset',
    // Transparent for the compact view; the full view paints its own panel. This
    // can only be chosen when the window is created, so both views share it.
    transparent: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.mjs'),
      // An ES-module preload cannot run sandboxed.
      sandbox: false,
      additionalArguments: [`--assistant-hotkey=${config.hotkey}`],
      // The window is usually not focused — the user is in the app being
      // controlled — and a throttled renderer would stall the VAD and playback.
      backgroundThrottling: false,
    },
  });
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  void w.loadURL(devUrl ?? 'app://renderer/index.html');
  w.once('ready-to-show', () => w.show());
  // The renderer has no terminal of its own: its problems surface in this log.
  w.webContents.on('console-message', (e) => {
    if (e.level === 'warning' || e.level === 'error') console.log(`[renderer] ${e.message}`);
  });
  // Closing the window ends the conversation but keeps the app (and the hotkey) alive.
  w.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    w.webContents.send(IPC.stop);
    w.hide();
  });
  return w;
}

let quitting = false;

/** The hotkeys and the tray land here: the renderer owns the mic, so it decides start vs end. */
function toggle(mode: SessionMode): void {
  if (!win) return;
  if (!win.isVisible()) win.showInactive();
  win.webContents.send(IPC.toggle, mode);
}

/** `resumeMusic` is false only when another conversation starts right away and would pause it again. */
function endVoice(resumeMusic = true): void {
  const ended = voice;
  voice = null;
  if (!ended) return;
  ended.close();
  if (resumeMusic) void spotify?.resumeAfterListening();
  if (voiceMode !== 'checkin') return;
  // Notes take the LLM several seconds; the conversation is already over for the user.
  const save = saveCheckin(llm, journal, ended.transcript(), new Date())
    .then((file) => file && console.log(`[checkin] saved to ${file}`))
    .catch((e: Error) => console.error(`[checkin] not saved: ${e.message}`))
    .finally(() => saving.delete(save));
  saving.add(save);
}

/** Once a day, at the configured time, nudges the user if they have not checked in yet. */
function scheduleReminder(): void {
  const at = /^(\d{1,2}):(\d{2})$/.exec(config.checkin.reminderTime ?? '');
  if (!at) return;
  let remindedOn = '';
  setInterval(() => {
    const now = new Date();
    const today = now.toDateString();
    if (remindedOn === today || voice) return;
    if (now.getHours() * 60 + now.getMinutes() < Number(at[1]) * 60 + Number(at[2])) return;
    remindedOn = today;
    void journal.hasEntryOn(now).then((done) => {
      if (done) return;
      const note = new Notification({ title: 'Daily check-in', body: 'How was your day? Click to talk.' });
      note.on('click', () => toggle('checkin'));
      note.show();
    });
  }, 60_000);
}

function registerIpc(): void {
  ipcMain.handle(IPC.start, async (e, mode: SessionMode) => {
    endVoice(false);
    // The renderer opens the mic only after this resolves, so the music is already off by then.
    await Promise.all([audioServer.ensure().then(() => acks.prepare()), llm.ping(), spotify?.pauseForListening()]);
    const checkin = mode === 'checkin';
    const now = new Date();
    const sender = e.sender;
    const transport = {
      event: (event: SessionEvent) => !sender.isDestroyed() && sender.send(IPC.event, event),
      audio: (pcm: Buffer) => !sender.isDestroyed() && sender.send(IPC.audio, pcm),
    };
    voiceMode = mode;
    voice = new VoiceSession(
      transport,
      {
        systemPrompt: checkin ? checkinPrompt(now, await journal.latest(), (await journal.followUps()).filter((f) => !f.done)) : systemPrompt(now, HOTKEYS),
        openingLine: checkin ? CHECKIN_OPENING : '',
        // A check-in is for listening: with the workspace tools on offer, "I
        // spent the day in PyCharm" would open PyCharm.
        tools: checkin ? tools.filter((t) => t.schema.function.name === 'end_conversation') : tools,
        maxReplyTokens: config.maxReplyTokens,
        ack: acks.next,
        turnNote: checkin ? checkinNote : undefined,
      },
      { llm, stt: audio, tts: audio },
    );
    voice.start();
  });
  ipcMain.on(IPC.end, () => endVoice());
  ipcMain.on(IPC.utterance, (_e, wav: ArrayBuffer) => voice?.handleUtterance(Buffer.from(wav)));
  ipcMain.on(IPC.interrupt, () => voice?.interrupt());
  ipcMain.on(IPC.hide, () => win?.hide());
  ipcMain.on(IPC.compact, (_e, compact: boolean) => {
    if (!win) return;
    const size = compact ? COMPACT : WINDOW;
    const now = win.getBounds();
    // The bottom-right corner stays where it is: that is where the face sits in both views.
    win.setBounds({ x: now.x + now.width - size.width, y: now.y + now.height - size.height, ...size });
    win.setWindowButtonVisibility(!compact);
    // A shadow is drawn once around the opaque pixels and would trail behind the moving face.
    win.setHasShadow(!compact);
  });
  ipcMain.handle(IPC.avatarFile, async () => {
    if (!existsSync(AVATAR_FILE)) return null;
    const file = await readFile(AVATAR_FILE);
    return file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength);
  });
}

void app.whenReady().then(async () => {
  protocol.handle('app', (request) => {
    const file = join(RENDERER_DIR, decodeURIComponent(new URL(request.url).pathname));
    if (!file.startsWith(RENDERER_DIR + sep)) return new Response(null, { status: 403 });
    return net.fetch(pathToFileURL(file).toString());
  });

  // Only this app's own page is ever loaded, and all it asks for is the microphone.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, allow) => allow(permission === 'media'));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'media');
  if (process.platform === 'darwin') await systemPreferences.askForMediaAccess('microphone');

  registerIpc();
  win = createWindow();

  const hotkeys: Array<[string, SessionMode]> = [
    [config.hotkey, 'assistant'],
    [config.checkin.hotkey, 'checkin'],
  ];
  for (const [accelerator, mode] of hotkeys) {
    if (!globalShortcut.register(accelerator, () => toggle(mode))) {
      console.error(`[app] could not register the hotkey ${accelerator} — another app holds it`);
    }
  }
  scheduleReminder();
  tray = new Tray(nativeImage.createEmpty());
  tray.setTitle('◉');
  tray.setToolTip(`Maple (${config.hotkey})`);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: `Talk / stop  (${config.hotkey})`, click: () => toggle('assistant') },
      { label: `Daily check-in  (${config.checkin.hotkey})`, click: () => toggle('checkin') },
      { label: 'Face only / full view', click: () => win?.webContents.send(IPC.toggleCompact) },
      { type: 'separator' },
      { label: 'Quit', role: 'quit' },
    ]),
  );

  warmUp(llm, systemPrompt(new Date(), HOTKEYS), tools);
  // Warm the audio server up in the background so the first conversation does not wait for it.
  audioServer
    .ensure()
    .then(() => acks.prepare())
    .catch((e: Error) => console.error(`[audio] ${e.message}`));
});

app.on('before-quit', (e) => {
  quitting = true;
  endVoice();
  youtube.close();
  // A check-in whose notes are still being written must reach the journal first.
  if (saving.size) {
    e.preventDefault();
    void Promise.allSettled([...saving]).then(() => app.quit());
    return;
  }
  audioServer.stop();
});
app.on('will-quit', () => globalShortcut.unregisterAll());
// The app lives in the tray; with the window hidden there is still nothing to quit for.
app.on('window-all-closed', () => undefined);
