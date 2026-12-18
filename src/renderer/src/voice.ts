import { MicVAD } from '@ricky0123/vad-web';
import type { AvatarState, SessionEvent, SessionMode } from '../../shared/protocol.ts';

/**
 * The renderer's half of a conversation. Split of work:
 *   - here: the mic and Silero VAD (cuts one utterance per turn, detects
 *     barge-in) and playback of the agent's PCM;
 *   - main process: STT, the LLM, TTS, tools.
 */

export interface VoiceCallbacks {
  onAvatarState(state: AvatarState): void;
  /** Finalized turns only. */
  onMessage(msg: { role: 'user' | 'agent'; text: string }): void;
  onError(message: string): void;
  /** The assistant ended the conversation and its goodbye has finished playing. */
  onEnded(): void;
}

/**
 * How long a pause ends the user's turn. Commands are short, so 600 ms keeps
 * the assistant quick (the library default, 1400 ms, would cost more than the
 * whole turn in the brain). In a check-in the user is thinking aloud, and
 * being answered at every breath is the opposite of being listened to.
 */
const REDEMPTION_MS: Record<SessionMode, number> = { assistant: 600, checkin: 1600 };

const MIC_SAMPLE_RATE = 16_000;
// Served by the app itself (copied by electron.vite.config.ts), not a CDN.
const VAD_ASSETS = new URL('vad/', document.baseURI).href;
// A turn the brain found empty normally ends with agent_end; this is the
// backstop for a turn that never reports back.
const THINKING_TIMEOUT_MS = 15_000;
// Speech RMS sits around 0.03–0.2; this maps it onto 0..1 for a mouth.
const LEVEL_GAIN = 6;

/** Float32 [-1, 1] @ 16 kHz from the VAD → a 16-bit mono WAV file. */
function encodeWav(samples: Float32Array): ArrayBuffer {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, MIC_SAMPLE_RATE, true);
  view.setUint32(28, MIC_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]!));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buffer;
}

export class VoiceClient {
  private vad: MicVAD | null = null;
  private readonly audioCtx = new AudioContext();
  private readonly analyser = this.audioCtx.createAnalyser();
  private readonly levelBuffer: Float32Array<ArrayBuffer>;
  private readonly playing = new Set<AudioBufferSourceNode>();
  private readonly unsubscribe: Array<() => void> = [];
  private readonly callbacks: VoiceCallbacks;
  private readonly mode: SessionMode;
  private sampleRate = 24_000;
  private nextStart = 0;
  private avatarState: AvatarState = 'idle';
  private thinkingTimer: ReturnType<typeof setTimeout> | null = null;
  /** Set on barge-in: frames of the cut-off turn still in flight are dropped until agent_start. */
  private dropAudio = false;
  /** The brain asked to close; honoured once playback has drained. */
  private endPending = false;
  private stopped = false;

  constructor(mode: SessionMode, callbacks: VoiceCallbacks) {
    this.mode = mode;
    this.callbacks = callbacks;
    this.analyser.fftSize = 512;
    this.levelBuffer = new Float32Array(this.analyser.fftSize);
    this.analyser.connect(this.audioCtx.destination);
  }

  /** Loudness of the agent audio playing right now, 0..1. */
  getOutputLevel = (): number => {
    if (this.playing.size === 0) return 0;
    this.analyser.getFloatTimeDomainData(this.levelBuffer);
    let sum = 0;
    for (const v of this.levelBuffer) sum += v * v;
    return Math.min(1, Math.sqrt(sum / this.levelBuffer.length) * LEVEL_GAIN);
  };

  async start(): Promise<void> {
    // The microphone first: a refused permission should fail before the brain
    // spins up a session.
    this.vad = await MicVAD.new({
      model: 'v5',
      baseAssetPath: VAD_ASSETS,
      onnxWASMBasePath: VAD_ASSETS,
      startOnLoad: false,
      // Echo cancellation is what lets the mic stay open while the agent talks
      // without the agent's own voice triggering a barge-in.
      getStream: () =>
        navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        }),
      positiveSpeechThreshold: 0.5,
      negativeSpeechThreshold: 0.35,
      redemptionMs: REDEMPTION_MS[this.mode],
      preSpeechPadMs: 300,
      minSpeechMs: 250,
      onSpeechStart: () => {
        // Barge-in waits for onSpeechRealStart; the avatar can react at once.
        if (!this.agentAudible()) this.setAvatarState('listening');
      },
      onVADMisfire: () => {
        if (this.avatarState === 'listening') this.setAvatarState(this.agentAudible() ? 'speaking' : 'idle');
      },
      onSpeechRealStart: () => {
        if (this.agentAudible()) this.bargeIn();
      },
      onSpeechEnd: (audio: Float32Array) => {
        if (this.agentAudible()) this.bargeIn();
        window.assistant.sendUtterance(encodeWav(audio));
        this.setAvatarState('thinking');
      },
    });

    this.unsubscribe.push(
      window.assistant.onEvent((event) => this.onEvent(event)),
      window.assistant.onAudio((pcm) => this.onAudio(pcm)),
    );
    await window.assistant.startSession(this.mode);
    if (this.stopped) return;
    await this.audioCtx.resume();
    await this.vad.start();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    window.assistant.endSession();
    for (const off of this.unsubscribe) off();
    if (this.thinkingTimer) clearTimeout(this.thinkingTimer);
    const vad = this.vad;
    this.vad = null;
    this.silence();
    await vad?.destroy().catch(() => undefined);
    if (this.audioCtx.state !== 'closed') await this.audioCtx.close().catch(() => undefined);
  }

  private onEvent(event: SessionEvent): void {
    switch (event.type) {
      case 'ready':
        this.sampleRate = event.sampleRate;
        break;
      case 'agent_start':
        this.dropAudio = false;
        break;
      case 'agent_end':
        // Nothing was said (an empty clip, or a failed turn): stop "thinking".
        if (!this.agentAudible() && this.avatarState === 'thinking') this.setAvatarState('idle');
        break;
      case 'interrupted':
        // Normally after our own barge-in; if the brain cut the turn on its
        // own, the playback still has to stop here.
        this.silence();
        this.dropAudio = true;
        break;
      case 'transcript':
        if (event.text.trim()) this.callbacks.onMessage({ role: event.role, text: event.text });
        break;
      case 'mute':
        void this.vad?.pause();
        break;
      case 'error':
        this.callbacks.onError(event.message);
        break;
      case 'end':
        this.endPending = true;
        if (!this.agentAudible()) this.callbacks.onEnded();
        break;
    }
  }

  /** Queues one PCM16 frame right after whatever is already scheduled. */
  private onAudio(pcm: ArrayBuffer): void {
    if (this.dropAudio || this.stopped) return;
    const samples = new Int16Array(pcm, 0, Math.floor(pcm.byteLength / 2));
    if (samples.length === 0) return;
    const buffer = this.audioCtx.createBuffer(1, samples.length, this.sampleRate);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) channel[i] = samples[i]! / 0x8000;
    const source = this.audioCtx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.analyser);
    const startAt = Math.max(this.audioCtx.currentTime + 0.02, this.nextStart);
    source.start(startAt);
    this.nextStart = startAt + buffer.duration;
    this.playing.add(source);
    this.setAvatarState('speaking');
    source.onended = () => {
      this.playing.delete(source);
      if (this.playing.size > 0) return;
      if (this.avatarState === 'speaking') this.setAvatarState('idle');
      if (this.endPending && !this.stopped) this.callbacks.onEnded();
    };
  }

  private agentAudible(): boolean {
    return this.playing.size > 0;
  }

  /** The user spoke over the agent: silence it here at once, then tell the brain. */
  private bargeIn(): void {
    this.silence();
    this.setAvatarState('listening');
    this.dropAudio = true;
    // Talking over the goodbye means the user is not done after all.
    this.endPending = false;
    window.assistant.interrupt();
  }

  private silence(): void {
    for (const source of this.playing) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // already stopped
      }
    }
    this.playing.clear();
    this.nextStart = 0;
  }

  private setAvatarState(state: AvatarState): void {
    if (this.thinkingTimer) {
      clearTimeout(this.thinkingTimer);
      this.thinkingTimer = null;
    }
    if (state === 'thinking') {
      this.thinkingTimer = setTimeout(() => this.setAvatarState('idle'), THINKING_TIMEOUT_MS);
    }
    if (state === this.avatarState) return;
    this.avatarState = state;
    this.callbacks.onAvatarState(state);
  }
}
