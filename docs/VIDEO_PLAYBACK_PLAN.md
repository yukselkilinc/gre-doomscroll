# IG-level video playback — implementation plan

**Goal:** reels feel like Instagram/TikTok on an iPhone (Safari tab *and* home-screen app):

| Metric (measured on device, p95) | Target |
|---|---|
| Finger lifts after swipe → first new frame on screen | ≤ 150 ms |
| Finger lifts after swipe → sound audible | ≤ 150 ms |
| Tap to pause → picture and sound stop | ≤ 50 ms |
| Tap to resume → picture moves *from the same frame*, with sound | ≤ 100 ms, 0 skipped frames |
| 30 random taps in 10 s (spam) | final state matches tap parity, sound present, no skip |
| Word/definition overlay visible when card is on screen | always, 0 ms (never waits on video or thumbnails) |

Nothing ships unless the on-device numbers from Phase 0's HUD meet these.

---

## Why the last three rounds of fixes didn't land

Each round removed *one* cause, but the reels path still has **38 separate places** that call `play()`, `pause()`, set `currentTime` or change `playbackRate`. Several timers and listeners can do these on the same element within the same 100 ms:

- the IntersectionObserver + settle timer (`playActiveVideo`)
- a 400 ms "self-healing" watchdog that calls `play()` again
- the phantom-seek guard, which **writes `currentTime`** after a rate change (a direct cause of "skips 0.5–1 s")
- warm-up `play()`/`pause()` on neighbours
- the tap handler, the double-tap undo, the hold-to-pause timer (180 ms) and its release
- the pool blessing on first touch
- tab switches (`pauseAllVideos`) and visibility changes

When two of these overlap, iOS gets `play → pause → seek → play` in a burst. AVFoundation answers that by re-buffering from the nearest keyframe (the skip) and re-opening audio (the silence). Patching each path separately can't make that race go away. **Only one component may talk to the media elements.**

Also, every hypothesis so far was tested in desktop Chromium, which has none of these iOS behaviours. **Phase 0 fixes that before any more code changes.**

### Likely root causes, to confirm in Phase 0

1. **Racing media commands** (above). *Confirm:* the HUD event log shows more than one command per tap, or a `seeking` event on resume.
2. **Clip encoding.** Phone and movie-rip clips are often HEVC or high-bitrate 1080p, with a keyframe only every 2–10 s. On iOS, resume and loop snap to a keyframe, so the picture jumps, and three decoders at that bitrate contend with each other. *Confirm:* the HUD shows codec/size/bitrate; test one clip re-encoded with a 1 s keyframe interval.
3. **The soundtrack engine silently falling back to the video's own audio.** It currently fetches the *whole video file* into memory and decodes it. Large files hit the 80 MB cap or fail on `.mov`/HEVC containers, and the old buggy native-audio path then takes over. *Confirm:* the HUD's `audio:` line shows `native` instead of `engine`.
4. **Start trigger is too late.** Play starts when IntersectionObserver sees 65 % visibility during the snap animation (~250–400 ms after finger-up). iOS also throttles observers during momentum scrolling. IG starts on finger-up. *Confirm:* the HUD shows the release → `play()` delta.
5. **`play()` outside a user gesture.** Scroll-snap means the play call happens in an observer callback, not in the touch handler. *Confirm:* `NotAllowedError` or a muted fallback in the log.

---

## Phase 0 — Measure on the real phone (½ day, ships first)

- Add `?debug=1`: a small on-screen HUD for the active slot showing:
  - `readyState`, `networkState`, `currentTime`, `paused` and the native muted flag
  - the audio source (`engine` / `native` / `none`) and the AudioContext state
  - codec, resolution, file size and duration
- Add a ring-buffer event log (last 300 entries, `performance.now()` timestamps) of:
  - every media command (`play()`/`pause()`/seek/rate change), with the **caller name**
  - every media event (`play`, `playing`, `pause`, `waiting`, `seeking`, `seeked`, `stalled`, `ratechange`)
  - every gesture (touchstart, touchend, tap, double-tap, hold)
  - first painted frame, via `requestVideoFrameCallback`
- Add a **"Copy log"** button so you can paste the log to me after a 2-minute test: 5 swipes, 30 spam taps, 1 hold, 1 mute toggle. Run it once in Safari and once in the home-screen app.
- Compute the six metrics above automatically from the log and show pass/fail in the HUD.

**Exit:** we know which of causes 1–5 are real, with numbers.

## Phase 1 — One media controller, one state machine (1 day)

- New `player.js` module: the **only** code allowed to call `play`, `pause`, `currentTime` or `playbackRate` on a reel video. All 38 call sites become intents: `controller.setActive(i)`, `togglePause()`, `setHold(on)`, `setMuted(m)`, `setSpeed(r)`.
- A state machine per slot: `empty → loading → ready → playing ⇄ paused`, with `waiting` as a sub-state.
- Coalesced intents: last intent wins, applied once per animation frame. This is how 30 taps in 10 s become at most one command per frame and never a `play/pause/play` burst inside one frame.
- Delete the watchdog timer, the phantom-seek guard, `setPlaybackRate`'s guard and `markLegitSeek`. The controller never seeks except on: loop wrap (native `loop`), saved-position restore, and an explicit "restart". Pause/resume **never** seeks.

**Exit:** a grep shows media APIs used only inside `player.js`, and the log shows exactly one command per user action.

## Phase 2 — Gesture-driven 3-slot pager, play on finger-up (1–1.5 days)

Replace scroll-snap + IntersectionObserver with how native feeds work:

- **Three permanent slots** (previous / current / next), each with one `<video>` and one overlay, stacked with `transform: translate3d(0, y, 0)`. The DOM never grows with the clip count, and the word/definition overlay is filled synchronously when a slot is recycled, so text is always there.
- Touch handling: the drag follows the finger 1:1. On `touchend`, velocity and distance pick the target, then call **`controller.setActive(target)` synchronously inside `touchend`**. Then animate the 220 ms snap. Playback starts while the snap animation runs, inside a user gesture, so iOS allows sound immediately.
- After the snap, recycle the far slot: change its `src` to the clip two away and preload it.
- Keep wheel, keyboard and arrow support for desktop.

**Exit:** release → first frame ≤ 150 ms p95 on the iPhone.

## Phase 3 — Soundtrack engine done properly (1 day)

- **At import time** (once per clip, in the background, not while watching), decode the audio. Store it in IndexedDB as **mono 22.05 kHz Int16** (about 1.3 MB per 30 s), keyed by file name + size + modified date. No more fetching the whole video into memory at play time.
- The engine then owns audio for every clip with a soundtrack, from the first frame. The video element is **always natively muted**, so iOS never opens or closes a media audio session (no gaps, and a faster start).
- Sync:
  - Start the buffer from `requestVideoFrameCallback`'s `mediaTime` (the exact painted frame), not from the `playing` event.
  - Correct drift over 60 ms by adjusting `playbackRate` on the buffer by ±2 % for a moment, instead of hard restarts (inaudible).
  - On pause, stop at the exact frame; on resume, restart from the same frame.
- 2x hold: the soundtrack plays at 2x through a pitch-preserving path (`AudioBufferSourceNode` at 2x is chipmunk audio, so use a small time-stretch or skip sound at 2x like IG does). No switching to the native element mid-play.
- Handle the silent switch and interruptions: `navigator.audioSession.type = 'playback'`, resume on `visibilitychange` and `statechange`, and show a "Tap for sound" pill if the context is `interrupted`.

**Exit:** HUD shows `audio: engine` 100 % of the time, and spam test passes with sound.

## Phase 4 — Clip encoding (½ day, plus a one-time re-encode)

- A `tools/prepare-clips.sh` ffmpeg script producing what IG serves:
  - H.264 High, at most 720×1280, CRF 23
  - **1 s keyframe interval** (`-g 30 -keyint_min 30 -sc_threshold 0`)
  - `-movflags +faststart`
  - AAC 128 kbps 44.1 kHz
  - plus a `.jpg` poster (first frame)
- On import, read codec, resolution, size and bitrate. If a clip is HEVC, over 1080p or over 6 Mbps, show a one-line warning ("this clip may start slowly — run it through prepare-clips") instead of silently being slow.
- Optional later: in-browser re-encode with WebCodecs where supported.

**Exit:** a resumed clip never visibly jumps (keyframe ≤ 1 s), and decoders don't contend.

## Phase 5 — Interaction polish (½ day)

- Tap = pause/resume immediately. Double-tap = like and restore the pre-tap state (already like TikTok). The double-tap window is 250 ms and only within 40 px.
- Hold ≥ 180 ms = pause while held. Hold on the right edge = 2x. All of these go through controller intents.
- A poster image under every slot (from the import thumbnail or `.jpg`), so a frame is always visible even before decode.

## Phase 6 — Verification and regression guard (½ day, every phase)

- Run Phase 0's test script on: iPhone Safari, iPhone home-screen app, Android Chrome and desktop Chrome/Safari. Results go into a table in this file.
- Automated Playwright smoke test for the controller logic, on desktop: spam taps, swipe sequence, single-command-per-action assertion from the log. This guards logic, not iOS timing; the HUD numbers are the real gate.
- Feature flag `?player=legacy` keeps the old path for one release in case something regresses.

---

## Order and effort

| Phase | Effort | Ships when |
|---|---|---|
| 0 Measure | ½ day | first, alone |
| 1 Controller | 1 day | log shows 1 command per action |
| 2 Pager | 1–1.5 days | swipe ≤ 150 ms on iPhone |
| 3 Soundtrack | 1 day | spam test passes with sound |
| 4 Encoding | ½ day | resume never jumps |
| 5 Interactions | ½ day | — |
| 6 Verify | ongoing | each phase |

**What I need from you:** after Phase 0 ships, one 2-minute test on your iPhone and the copied log pasted back. Tell me too whether your clips come from the Photos app, the Files app, or the `videos/` folder.

## Status (2026-12-11): redesign shipped

Phases 2 and 3 were implemented in a simpler form than planned:

- `player.js` (`ReelPlayer`) is the only code that touches reel `<video>` elements.
  Callers state what they WANT (active clip, user-paused, hold, rate, muted); one
  idempotent `reconcile()` applies it, so tap spam can never desync.
- The feed stays native scroll-snap; the active clip is derived from scroll position
  every frame (switches as soon as the next clip is >50% visible; waits for the scroll
  to calm only during a fast fling).
- Removed: Web Audio and hidden-`<audio>` soundtrack engines, logical-mute override,
  watchdog, phantom-seek guard, IntersectionObserver + settle timer, soft pause.
- `?keeper=0` disables the inaudible looping track that keeps iOS's audio output open,
  for A/B testing. `?debug=1` shows the wanted state next to the element state.
