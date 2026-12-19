import { useEffect, useRef } from 'react';
import {
  Alignment,
  Fit,
  Layout,
  RuntimeLoader,
  useRive,
  type ViewModelInstanceNumber,
} from '@rive-app/react-canvas';
import type { AvatarState } from '../../../shared/protocol.ts';
import { useMouthLevel } from './useMouthLevel.ts';

// Served by the app (copied by electron.vite.config.ts). Without this the
// runtime pulls its WASM from unpkg, falling back to jsdelivr.
RuntimeLoader.setWasmUrl(new URL('rive/rive.wasm', document.baseURI).href);
RuntimeLoader.setWasmFallbackUrl(null);

/** The .riv contract — docs/avatar.md. Change both together. */
export const RIVE_CONTRACT = {
  // The artboard is the file's default one, whatever it is called.
  stateMachine: 'State Machine 1',
  /** Properties of the artboard's default view model (data binding, not state machine inputs). */
  props: { state: 'state', mouthOpen: 'mouthOpen', wave: 'wave' },
  /** Triggers fired at random intervals, [min, max] ms — the file only animates them. */
  ambient: {
    blink: [3000, 6000],
    shakeHead: [8000, 16000],
    rightEarFlick: [5000, 14000],
    leftEarFlick: [6000, 17000],
  },
  /** Triggers fired when a state is entered and again every `every` ms while it lasts. */
  whileState: { thinking: { trigger: 'earsShaking', every: 1800 } },
} as const;

const STATE_VALUE: Record<AvatarState, number> = { idle: 0, listening: 1, thinking: 2, speaking: 3 };

const randomBetween = ([min, max]: readonly [number, number]) => min + Math.random() * (max - min);

type Props = { file: ArrayBuffer; state: AvatarState; getLevel: () => number };

/** Loaded lazily: the Rive runtime only reaches the bundle when an avatar file exists. */
export default function RiveAvatar({ file, state, getLevel }: Props) {
  const { rive, RiveComponent } = useRive({
    buffer: file,
    stateMachines: RIVE_CONTRACT.stateMachine,
    autoplay: true,
    // Binds the default view model instance, which is what the state machine listens to.
    autoBind: true,
    layout: new Layout({ fit: Fit.Contain, alignment: Alignment.Center }),
  });
  // Held as plain refs, not useViewModelInstanceNumber: that hook re-renders on
  // every change, and mouthOpen changes every frame. A property the file does
  // not define is null and ignored, so a partial .riv still plays.
  const stateProp = useRef<ViewModelInstanceNumber | null>(null);
  const mouthProp = useRef<ViewModelInstanceNumber | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    const vmi = rive?.viewModelInstance;
    if (!vmi) return;
    const { props } = RIVE_CONTRACT;
    stateProp.current = vmi.number(props.state);
    mouthProp.current = vmi.number(props.mouthOpen);
    if (stateProp.current) stateProp.current.value = STATE_VALUE[stateRef.current];
    // Greet once, when the file has loaded.
    vmi.trigger(props.wave)?.trigger();

    // Blinking and the occasional head tilt keep a silent avatar from looking frozen.
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    // Said once per load: a misspelt property in the file is otherwise an animation that silently never plays.
    const defined = new Set(vmi.properties.map((p) => p.name));
    // The greeting is optional; everything else is expected.
    const expected = [props.state, props.mouthOpen, ...Object.keys(RIVE_CONTRACT.ambient), RIVE_CONTRACT.whileState.thinking.trigger];
    const missing = expected.filter((name) => !defined.has(name));
    if (missing.length) console.warn(`[avatar] the file does not define: ${missing.join(', ')} (it has: ${[...defined].join(', ')})`);

    for (const [name, range] of Object.entries(RIVE_CONTRACT.ambient)) {
      const trigger = vmi.trigger(name);
      if (!trigger) continue;
      const schedule = () => {
        timers.set(
          name,
          setTimeout(() => {
            trigger.trigger();
            schedule();
          }, randomBetween(range)),
        );
      };
      schedule();
    }

    return () => {
      timers.forEach(clearTimeout);
      stateProp.current = null;
      mouthProp.current = null;
    };
  }, [rive]);

  useEffect(() => {
    if (stateProp.current) stateProp.current.value = STATE_VALUE[state];
    const during = (RIVE_CONTRACT.whileState as Partial<Record<AvatarState, { trigger: string; every: number }>>)[state];
    const trigger = during && rive?.viewModelInstance?.trigger(during.trigger);
    if (!during || !trigger) return;
    trigger.trigger();
    const timer = setInterval(() => trigger.trigger(), during.every);
    return () => clearInterval(timer);
  }, [state, rive]);

  useMouthLevel(getLevel, (level) => {
    if (mouthProp.current) mouthProp.current.value = Math.round(level * 100);
  });

  return <RiveComponent className="avatar-canvas" />;
}
