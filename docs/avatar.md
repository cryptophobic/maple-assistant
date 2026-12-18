# Avatar (Rive) contract

Drop a Rive runtime export at `assets/avatar/avatar.riv` and it replaces the
placeholder face with no code change (restart the app). Until then
`PlaceholderAvatar.tsx` draws a stand-in that honours the same contract.

| | |
|---|---|
| Artboard | `avatar` (case-sensitive), shown in a 200 × 200 slot, Contain, centred |
| State machine | `State Machine 1` |
| Control | **data binding** on the artboard's default view model (auto-bound) — not state machine inputs |

View model properties (a missing one is skipped, so a partial file still plays):

| Property | Type | Meaning | Set by the app |
|---|---|---|---|
| `state` | Number | `0` idle, `1` listening, `2` thinking, `3` speaking | on every change of conversation state |
| `mouthOpen` | Number | `0`–`100`, already smoothed (fast open, slow close) | every frame, from the level of the audio being played |
| `wave` | Trigger | greeting | once, when the file loads |
| `blink` | Trigger | one blink | at random every 3–6 s |
| `shakeHead` | Trigger | head tilt | at random every 8–16 s |

`mouthOpen` must work in every pose, and state transitions should take
150–300 ms: the state can change several times a second. Names and timings live
in `RIVE_CONTRACT` in `src/renderer/src/avatar/RiveAvatar.tsx` — change both together.
