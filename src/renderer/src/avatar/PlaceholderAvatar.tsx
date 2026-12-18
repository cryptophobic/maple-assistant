import { useRef } from 'react';
import type { AvatarState } from '../../../shared/protocol.ts';
import { useMouthLevel } from './useMouthLevel.ts';

type Props = { state: AvatarState; getLevel: () => number };

/**
 * Drawn until a Rive file is supplied (docs/avatar.md). It honours the same
 * contract — four states plus a mouth driven by the audio level — so the
 * behaviour can be judged before the artwork exists. Poses live in styles.css,
 * keyed on data-state.
 */
export default function PlaceholderAvatar({ state, getLevel }: Props) {
  const mouth = useRef<SVGEllipseElement>(null);
  useMouthLevel(getLevel, (level) => {
    mouth.current?.setAttribute('ry', String(2 + level * 16));
  });

  return (
    <svg className="placeholder-avatar" data-state={state} viewBox="0 0 200 200" role="img" aria-label={state}>
      <defs>
        <radialGradient id="face" cx="40%" cy="35%" r="75%">
          <stop offset="0%" stopColor="#7dd3fc" />
          <stop offset="100%" stopColor="#2563eb" />
        </radialGradient>
      </defs>
      <circle className="halo" cx="100" cy="100" r="78" />
      <g className="head">
        <circle cx="100" cy="100" r="64" fill="url(#face)" />
        <g className="eyes">
          <ellipse className="eye" cx="78" cy="88" rx="7" ry="9" />
          <ellipse className="eye" cx="122" cy="88" rx="7" ry="9" />
        </g>
        <ellipse ref={mouth} className="mouth" cx="100" cy="124" rx="16" ry="2" />
      </g>
      <g className="dots">
        <circle cx="84" cy="176" r="4" />
        <circle cx="100" cy="176" r="4" />
        <circle cx="116" cy="176" r="4" />
      </g>
    </svg>
  );
}
