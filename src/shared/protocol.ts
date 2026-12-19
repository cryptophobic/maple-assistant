/** What crosses the IPC boundary between the brain (main) and the mic/speaker (renderer). */

/** `checkin` is the daily check-in: the assistant opens, mostly listens, and notes are saved at the end. */
export type SessionMode = 'assistant' | 'checkin';

export type AvatarState = 'idle' | 'listening' | 'thinking' | 'speaking';

/** Main → renderer. Agent speech travels separately, as raw PCM16 frames. */
export type SessionEvent =
  | { type: 'ready'; sampleRate: number }
  | { type: 'agent_start'; turnId: number }
  | { type: 'agent_end'; turnId: number }
  | { type: 'interrupted'; turnId: number }
  | { type: 'transcript'; role: 'user' | 'agent'; text: string }
  /** Stop listening now: music is about to play, and the mic would take it for the user. An `end` follows. */
  | { type: 'mute' }
  /** A failed turn, not a failed session: the conversation stays open. */
  | { type: 'error'; message: string }
  /** The assistant ended the conversation; close once queued speech has played. */
  | { type: 'end' };

export interface AssistantApi {
  /** Resolves once the brain has a session; rejects when the LLM or audio server is down. */
  startSession(mode: SessionMode): Promise<void>;
  endSession(): void;
  /** One complete user utterance as a 16 kHz mono WAV, cut by the renderer's VAD. */
  sendUtterance(wav: ArrayBuffer): void;
  /** The user started talking over the agent. */
  interrupt(): void;
  onEvent(listener: (event: SessionEvent) => void): () => void;
  /** One PCM16 LE mono frame (a sentence) at the `ready` event's sample rate. */
  onAudio(listener: (pcm: ArrayBuffer) => void): () => void;
  /** A global hotkey (or the tray) asked to start a conversation in this mode, or to end the running one. */
  onToggle(listener: (mode: SessionMode) => void): () => void;
  /** The window is being closed: end the conversation if one is running. */
  onStop(listener: () => void): () => void;
  /** `assets/avatar/avatar.riv` if it exists, else null (the placeholder is drawn). */
  getAvatarFile(): Promise<ArrayBuffer | null>;
  hideWindow(): void;
  /** Switches the window between the full view and the face alone on a transparent background. */
  setCompact(compact: boolean): void;
  /** The tray asked to switch between the two views. */
  onToggleCompact(listener: () => void): () => void;
  readonly hotkey: string;
}

export const IPC = {
  start: 'session:start',
  end: 'session:end',
  utterance: 'session:utterance',
  interrupt: 'session:interrupt',
  event: 'session:event',
  audio: 'session:audio',
  toggle: 'app:toggle',
  stop: 'app:stop',
  avatarFile: 'app:avatar-file',
  hide: 'app:hide',
  compact: 'app:compact',
  toggleCompact: 'app:toggle-compact',
} as const;
