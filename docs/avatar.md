# Avatar (Rive) contract

Drop a Rive runtime export at `assets/avatar/avatar.riv` and it replaces the
placeholder face with no code change (restart the app). Until then
`PlaceholderAvatar.tsx` draws a stand-in that honours the same contract.

| | |
|---|---|
| Artboard | the file's default artboard, whatever its name; shown at the window's width × 320, Contain, centred |
| State machine | `State Machine 1` |
| Control | **data binding** on the artboard's default view model (auto-bound) — not state machine inputs |

View model properties (a missing one is skipped, so a partial file still plays; the app logs
which expected ones the file does not define):

| Property | Type | Meaning | Set by the app |
|---|---|---|---|
| `state` | Number | `0` idle, `1` listening, `2` thinking, `3` speaking | on every change of conversation state |
| `mouthOpen` | Number | `0`–`100`, already smoothed (fast open, slow close) | every frame, from the level of the audio being played |
| `wave` | Trigger | greeting (optional) | once, when the file loads |
| `blink` | Trigger | one blink | at random every 3–6 s |
| `shakeHead` | Trigger | head tilt | at random every 8–16 s |
| `rightEarFlick` | Trigger | one flick of the right ear | at random every 5–14 s |
| `leftEarFlick` | Trigger | one flick of the left ear | at random every 6–17 s |
| `earsShaking` | Trigger | ears shake | when thinking starts, then every 1.8 s while it lasts |

`mouthOpen` must work in every pose, and state transitions should take
150–300 ms: the state can change several times a second. Names and timings live
in `RIVE_CONTRACT` in `src/renderer/src/avatar/RiveAvatar.tsx` — change both together.
