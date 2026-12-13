# Global Player Service — State Diagram

Six contracted states: `idle`, `loading`, `playing`, `paused`, `ended`, `error`.

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> loading : play(episode, startSec)
    loading --> playing : manager.onCanplay -> seek(pending) -> manager.onPlay
    loading --> error : 3rd link failure (initial + 2 retries exhausted)
    playing --> paused : pause() -> manager.onPause (reports progress immediately)
    paused --> playing : resume() -> manager.onPlay
    playing --> ended : manager.onEnded (autoNext config decides next episode)
    playing --> loading : next() / prev() / auto-next starts another episode
    paused --> loading : next() / prev()
    ended --> loading : play() / next() / auto-next
    error --> loading : play() retry
    error --> loading : link-expiry retry still within budget
    playing --> error : non-expiry onError
    paused --> error : non-expiry onError
    playing --> idle : stop()
    paused --> idle : stop()
    ended --> idle : stop()
    loading --> idle : stop()
    error --> idle : stop()
    idle --> [*]
```

Notes:

- `stop()` is legal from every state and always lands in `idle`.
- Transitions not listed in `LEGAL_TRANSITIONS` (see `miniprogram/services/podcast-player.ts`)
  are no-ops: the state does not change and no listener emission happens
  (e.g. `play()` while `playing`).
- `loading --> playing` goes through the mocked/real audio stack: the manager
  fires `onCanplay` (any pending `startSec`/resume position is seeked first),
  then `play()`; the player flips to `playing` when `onPlay` arrives.
- Link-expiry errors (`errCode` 10002/10003) trigger a playback-link re-fetch
  and resume from the position captured at the error, with a maximum of 2
  retries; the third failure lands in `error`.
- Non-expiry errors (e.g. `errCode` 10004) never re-fetch: they land in
  `error` directly.

ASCII fallback:

```
            play()                onCanplay+onPlay             pause()/onPause
  [idle] ----------> [loading] -----------------> [playing] --------------> [paused]
    ^                   |  ^                        |  |  ^                      |
    | stop()            |  | next()/prev()/auto-next|  |  | resume()/onPlay     |
    |                   |  +------------------------+  |  +----------------------+
    v                   | 3rd link failure             | onEnded
  (any) <---------------+                |             v
  [error] <--- non-expiry onError -------+--------- [ended]
     |    (from playing/paused)          |
     +--> loading (play()/retry)         +--> autoNext ? next episode : stay
```
