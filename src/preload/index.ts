import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC, type AssistantApi, type SessionEvent, type SessionMode } from '../shared/protocol.ts';

const HOTKEY_ARG = '--assistant-hotkey=';

function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
  const handler = (_e: IpcRendererEvent, payload: T) => listener(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.off(channel, handler);
}

const api: AssistantApi = {
  startSession: (mode) => ipcRenderer.invoke(IPC.start, mode) as Promise<void>,
  endSession: () => ipcRenderer.send(IPC.end),
  sendUtterance: (wav) => ipcRenderer.send(IPC.utterance, wav),
  interrupt: () => ipcRenderer.send(IPC.interrupt),
  onEvent: (listener) => subscribe<SessionEvent>(IPC.event, listener),
  // A Buffer sent from main arrives as a Uint8Array view; hand over exactly its bytes.
  onAudio: (listener) =>
    subscribe<Uint8Array>(IPC.audio, (pcm) =>
      listener(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength) as ArrayBuffer),
    ),
  onToggle: (listener) => subscribe<SessionMode>(IPC.toggle, listener),
  onStop: (listener) => subscribe<void>(IPC.stop, listener),
  getAvatarFile: () => ipcRenderer.invoke(IPC.avatarFile) as Promise<ArrayBuffer | null>,
  hideWindow: () => ipcRenderer.send(IPC.hide),
  setCompact: (compact) => ipcRenderer.send(IPC.compact, compact),
  onToggleCompact: (listener) => subscribe<void>(IPC.toggleCompact, listener),
  // Passed by main as a process argument: the preload has no access to main's config.
  hotkey: process.argv.find((a) => a.startsWith(HOTKEY_ARG))?.slice(HOTKEY_ARG.length) ?? '',
};

contextBridge.exposeInMainWorld('assistant', api);
