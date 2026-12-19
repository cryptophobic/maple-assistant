import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { AvatarState, SessionMode } from '../../shared/protocol.ts';
import PlaceholderAvatar from './avatar/PlaceholderAvatar.tsx';
import { VoiceClient } from './voice.ts';

const RiveAvatar = lazy(() => import('./avatar/RiveAvatar.tsx'));

type Phase = 'off' | 'starting' | 'live';
interface Line {
  role: 'user' | 'agent';
  text: string;
}

const STATUS: Record<AvatarState, string> = {
  idle: 'Listening for you',
  listening: 'Listening…',
  thinking: 'Thinking…',
  speaking: '',
};

// "Control+Alt+Space" → "⌃⌥Space"
const prettyHotkey = (accelerator: string) =>
  accelerator
    .replace(/Command|Cmd|CommandOrControl|CmdOrCtrl/g, '⌘')
    .replace(/Control|Ctrl/g, '⌃')
    .replace(/Alt|Option/g, '⌥')
    .replace(/Shift/g, '⇧')
    .replaceAll('+', '');

const noLevel = () => 0;
const COMPACT_KEY = 'compact';

export default function App() {
  const [phase, setPhase] = useState<Phase>('off');
  const [mode, setMode] = useState<SessionMode>('assistant');
  const [avatarState, setAvatarState] = useState<AvatarState>('idle');
  const [lines, setLines] = useState<Line[]>([]);
  const [error, setError] = useState('');
  const [avatarFile, setAvatarFile] = useState<ArrayBuffer | null>(null);
  // The face alone, with no text and no background; remembered between runs.
  const [compact, setCompact] = useState(() => localStorage.getItem(COMPACT_KEY) === '1');
  const client = useRef<VoiceClient | null>(null);
  // The latest phase for the hotkey handler, which is subscribed once.
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const transcriptEnd = useRef<HTMLDivElement>(null);

  const stop = useCallback(async (hide: boolean) => {
    const running = client.current;
    client.current = null;
    setPhase('off');
    setAvatarState('idle');
    await running?.stop();
    if (hide) window.assistant.hideWindow();
  }, []);

  const start = useCallback(async (nextMode: SessionMode) => {
    setMode(nextMode);
    setError('');
    setLines([]);
    setPhase('starting');
    const next = new VoiceClient(nextMode, {
      onAvatarState: setAvatarState,
      onMessage: (line) => setLines((all) => [...all, line]),
      onError: setError,
      onEnded: () => void stop(true),
    });
    client.current = next;
    try {
      await next.start();
      // Stopped while starting (a second press of the hotkey).
      if (client.current === next) setPhase('live');
    } catch (e) {
      if (client.current !== next) return;
      await stop(false);
      // Electron prefixes errors that crossed IPC; the user needs only the message.
      setError((e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
    }
  }, [stop]);

  useEffect(() => {
    void window.assistant.getAvatarFile().then(setAvatarFile);
    const offToggle = window.assistant.onToggle((toggled) => {
      if (phaseRef.current === 'off') void start(toggled);
      else void stop(true);
    });
    const offStop = window.assistant.onStop(() => void stop(false));
    return () => {
      offToggle();
      offStop();
    };
  }, [start, stop]);

  useEffect(() => {
    transcriptEnd.current?.scrollIntoView({ block: 'end' });
  }, [lines]);

  useEffect(() => {
    localStorage.setItem(COMPACT_KEY, compact ? '1' : '0');
    window.assistant.setCompact(compact);
  }, [compact]);

  useEffect(() => window.assistant.onToggleCompact(() => setCompact((c) => !c)), []);

  const getLevel = client.current?.getOutputLevel ?? noLevel;
  const hotkey = prettyHotkey(window.assistant.hotkey);
  const status =
    error || (phase === 'off' ? `Press ${hotkey} to talk` : phase === 'starting' ? 'Starting…' : STATUS[avatarState]);

  const avatar = avatarFile ? (
    <Suspense fallback={null}>
      <RiveAvatar file={avatarFile} state={avatarState} getLevel={getLevel} />
    </Suspense>
  ) : (
    <PlaceholderAvatar state={avatarState} getLevel={getLevel} />
  );
  const viewButton = (
    <button className="view" title={compact ? 'Full view' : 'Face only'} onClick={() => setCompact(!compact)}>
      {compact ? '⤢' : '⤡'}
    </button>
  );

  if (compact) {
    return (
      <div className="app compact">
        {viewButton}
        <div className="avatar-slot">{avatar}</div>
        {/* No text in this view — except a failure, which would otherwise be invisible. */}
        {error && <div className="status error">{error}</div>}
      </div>
    );
  }

  return (
    <div className="app">
      {viewButton}
      <div className="avatar-slot">{avatar}</div>
      <div className={error ? 'status error' : 'status'}>{status}</div>
      {phase !== 'off' && mode === 'checkin' && <div className="mode">Daily check-in</div>}
      <div className="transcript">
        {lines.map((line, i) => (
          <div key={i} className={`line ${line.role}`}>
            {line.text}
          </div>
        ))}
        <div ref={transcriptEnd} />
      </div>
      <button
        className={phase === 'off' ? 'talk' : 'talk live'}
        disabled={phase === 'starting'}
        onClick={() => (phase === 'off' ? void start('assistant') : void stop(false))}
      >
        {phase === 'off' ? 'Talk' : 'Stop'}
      </button>
    </div>
  );
}
