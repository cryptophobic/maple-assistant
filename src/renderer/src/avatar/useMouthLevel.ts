import { useEffect, useRef } from 'react';

// Opens fast, closes slower: a mouth that tracks every 10 ms dip in the
// waveform flickers instead of talking.
const ATTACK = 0.6;
const RELEASE = 0.18;

/**
 * Calls `apply` every animation frame with the smoothed agent audio level
 * (0..1). Runs outside React state on purpose — 60 re-renders a second for a
 * mouth would be wasted work.
 */
export function useMouthLevel(getLevel: () => number, apply: (level: number) => void): void {
  const applyRef = useRef(apply);
  const getLevelRef = useRef(getLevel);
  applyRef.current = apply;
  getLevelRef.current = getLevel;

  useEffect(() => {
    let level = 0;
    let frame = 0;
    const tick = () => {
      const target = getLevelRef.current();
      level += (target - level) * (target > level ? ATTACK : RELEASE);
      if (level < 0.01) level = 0;
      applyRef.current(level);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, []);
}
