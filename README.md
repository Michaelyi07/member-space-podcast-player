# Member Space Platform — Global Podcast Player Service

Singleton player service for the member-space WeChat mini program
(ticket S6-POD-024 of the member space platform programme). It wraps
`wx.getBackgroundAudioManager` so founder-podcast audio keeps playing with
lock-screen / notification-bar controls, and adds the queue, progress
reporting and recovery behaviour contracted by the ticket.

Everything is fictional test data; no real personal/company data and no
credentials are embedded. The mini-program tech convention (WeChat native +
TypeScript) is followed; there are **no runtime third-party SDKs** — the only
dependencies are dev-only build/test tooling (TypeScript, Jest).

## Repository layout

```
miniprogram/
  app.json                        # requiredBackgroundModes: ["audio"]
  pages/index/                    # minimal placeholder page so app.json is devtools-runnable
  services/
    podcast-player.ts             # the singleton player service (deliverable)
    api.ts                        # backend audio API stubs + wx storage adapter (integration points documented)
tests/
  mocks/wx.ts                     # wx.getBackgroundAudioManager + storage mocks
  podcast-player.test.ts          # 6-state transitions, no-op boundaries, rate/queue/auto-next/metadata
  link-expiry.test.ts             # AC2: expiry -> re-fetch -> resume <=1s, max 2 retries
  progress-report.test.ts         # AC3: fail -> cache; next success -> resend + clear; 15s cadence
  external-hosted.test.ts         # AC4: EXTERNAL_HOSTED, zero backend audio API calls
  app-config.test.ts              # app.json requiredBackgroundModes contains "audio"
  api-stubs.test.ts               # default ports (request wrapper + storage adapter)
docs/
  state-diagram.md                # 6-state diagram (mermaid + ascii)
  coverage-report.txt             # raw output of the full jest --coverage run
```

## Run and test

Requirements: Node.js >= 18 (verified with Node v22.23.4, npm 10.9.9,
Windows). Install and run:

```bash
npm install
npm run typecheck        # tsc --noEmit
npm test                 # jest, 42 tests
npm run test:coverage    # jest --coverage, report in docs/coverage-report.txt
```

The test suite runs in plain Node against the wx mocks — no WeChat developer
tools account is needed. To open the fragment in WeChat developer tools,
import the repository root as a project (the service module compiles as part
of the host mini program built by the S3-MINI ticket).

## Integration points (S3-MINI + backend audio service)

This ticket depends on interfaces owned by other tickets; per the programme's
unified technical conventions they are stubbed first:

| Stub | Replacement | Contract |
|---|---|---|
| `defaultAudioApiPort.fetchPlaybackLink` | backend audio service | `GET {apiBase}/episodes/{id}/playback-link` -> `{ url, expiresAt }` |
| `defaultAudioApiPort.reportProgress`    | listening-progress API | `POST {apiBase}/episodes/{id}/progress` with the sample body |
| `defaultStoragePort`                    | wx storage (already real) | string get/set/remove |

`apiBase` is injected by the app layer via the global
`__PODCAST_PLAYER_CONFIG__ = { apiBase: '...' }` (see `api.ts`); no secrets
are read or embedded here. To wire the real backend, replace
`defaultAudioApiPort` with an implementation of `AudioApiPort` that calls the
real gateway and pass it (or nothing, for the defaults) when constructing the
player; the singleton via `PodcastPlayer.getInstance()` uses the defaults.

## Public surface of the singleton (`miniprogram/services/podcast-player.ts`)

- **States**: `idle | loading | playing | paused | ended | error` (legal
  transitions in `LEGAL_TRANSITIONS`; anything else is a no-op with no
  emission — covered by `tests/podcast-player.test.ts` "illegal transitions
  are no-ops").
- **Properties**: `getSnapshot()` exposes `currentEpisode`, `position`,
  `duration`, `playbackRate`, `queue`, `currentIndex`, `state`.
- **Methods**: `play(episode, startSec)`, `pause()`, `resume()`, `seek(sec)`,
  `setRate(rate)` (0.75 / 1 / 1.25 / 1.5 / 2 — others throw
  `INVALID_RATE`), `next()`, `prev()`, `stop()`, `setQueue(episodes)`,
  `setAutoNext(bool)`, `reportProgressNow()`.
- **Events**: `subscribe(listener)` pushes a full snapshot on every state
  change; the returned function unsubscribes. Pages and the floating mini
  player use this.
- **Lock screen**: on play the service sets `title`, `epname`, `singer`,
  `coverImgUrl` before `src` so lock-screen / notification-bar controls show
  the episode information (`tests/podcast-player.test.ts` "title/epname/
  singer/coverImgUrl applied ...").
- **Background audio**: `miniprogram/app.json` declares
  `"requiredBackgroundModes": ["audio"]`
  (`tests/app-config.test.ts` asserts it against the file).
- **Link expiry**: an `onError` with `errCode` 10002/10003 (expired/invalid
  link) re-requests the playback link and resumes from the position captured
  at the error; at most 2 retries, the third failure lands in `error`
  (`tests/link-expiry.test.ts`). Non-expiry errors never re-fetch.
- **Progress**: reported every 15 seconds while playing and immediately on
  pause; failed reports go to local storage (capped at 50 samples) and are
  resent then cleared on the next successful report
  (`tests/progress-report.test.ts`).
- **Fail-closed hosting**: `hostingMode` `self_hosted`/`published` play
  normally; `external_embed` and any unknown mode throw
  `EXTERNAL_HOSTED` before any backend audio API call, and are filtered out
  of `setQueue` (`tests/external-hosted.test.ts`).

## Test coverage

`npm run test:coverage` (raw run output committed at
`docs/coverage-report.txt`):

| File | Statements | Branches | Functions | Lines |
|---|---|---|---|---|
| All files | 94.69% | 83.33% | 97.36% | 97.95% |
| `podcast-player.ts` | 94.23% | 82.05% | 96.92% | 97.75% |
| `api.ts` | 100% | 91.66% | 100% | 100% |

42 tests, 6 suites, all passing. Each acceptance criterion maps to a dedicated
suite: AC1 state transitions (`podcast-player.test.ts`), AC2 expiry resume
(`link-expiry.test.ts`), AC3 progress cache (`progress-report.test.ts`),
AC4 EXTERNAL_HOSTED (`external-hosted.test.ts`).

## Design notes

- The player receives `wx`-touching behaviour through injected ports
  (`PlayerPorts`), so the domain logic is testable in plain Node and the
  singleton keeps a wx-backed default wiring.
- The mock manager (`tests/mocks/wx.ts`) mirrors the event-driven contract of
  `wx.getBackgroundAudioManager` (`onCanplay/onPlay/onPause/onStop/onEnded/
  onTimeUpdate/onError`), letting tests drive the audio stack exactly as the
  real one would.
- Timestamps in progress samples are ISO 8601; duration falls back to the
  episode's declared `durationSec` when the audio stack cannot report one.
