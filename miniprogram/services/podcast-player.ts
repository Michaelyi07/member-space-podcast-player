/**
 * Member space platform - global podcast player service.
 *
 * Ticket S6-POD-024. Singleton wrapping wx.getBackgroundAudioManager so
 * episode audio keeps playing in the background and lock-screen /
 * notification-bar controls show the right episode information.
 *
 * States: idle | loading | playing | paused | ended | error
 *
 * Behaviour contracted by the ticket:
 *  - play(episode, startSec) rejects external_embed (and unknown) hosting
 *    modes fail-closed by throwing error code EXTERNAL_HOSTED.
 *  - On a link-expiry onError (errCode 10002/10003) the player re-requests
 *    the playback link and resumes from the position captured at the error,
 *    with a maximum of 2 retries; the third failure ends in state `error`.
 *  - Progress is reported to the listening-progress API every 15 seconds
 *    and on pause. Failed reports are written to local storage and resent
 *    (then cleared) on the next successful report.
 *  - On ended, the configured auto-next flag decides whether the next
 *    episode of the queue starts automatically.
 *
 * Backend endpoints are stubbed in ./api.ts (integration points documented
 * there and in README). All configuration is injected; no secrets live here.
 */
/**
 * Narrow ambient declaration of the WeChat global used by the singleton's
 * lazy manager factory (api.ts holds the full set for its default ports).
 */
declare const wx: { getBackgroundAudioManager(): never };

import {
  AudioApiPort,
  INTERNAL_HOSTING_MODES,
  PlaybackLink,
  ProgressSample,
  StoragePort,
  defaultAudioApiPort,
  defaultStoragePort
} from './api';

export type PlayerState = 'idle' | 'loading' | 'playing' | 'paused' | 'ended' | 'error';

export type PlaybackRate = 0.75 | 1 | 1.25 | 1.5 | 2;

export const ALLOWED_RATES: readonly PlaybackRate[] = [0.75, 1, 1.25, 1.5, 2];

/** wx background-audio errCodes whose root cause is an expired/invalid link. */
export const LINK_EXPIRY_ERR_CODES: readonly number[] = [10002, 10003];

/** Hard cap on cached progress samples so offline time cannot grow storage without bound. */
export const MAX_CACHED_SAMPLES = 50;

export const PROGRESS_INTERVAL_SEC = 15;
export const PROGRESS_CACHE_KEY = 'podcast_player_progress_cache';

export const ErrorCode = {
  EXTERNAL_HOSTED: 'EXTERNAL_HOSTED',
  LINK_RETRY_EXHAUSTED: 'LINK_RETRY_EXHAUSTED',
  INVALID_RATE: 'INVALID_RATE',
  INVALID_EPISODE: 'INVALID_EPISODE'
} as const;

export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode];

export class PlayerError extends Error {
  readonly code: ErrorCodeValue;
  constructor(code: ErrorCodeValue, message: string) {
    super(message);
    this.name = 'PlayerError';
    this.code = code;
  }
}

export interface Episode {
  id: string;
  title: string;
  /** Lock-screen singer line: episode author / speaker. */
  authorName?: string;
  /** Lock-screen epname line: podcast album name. */
  albumName?: string;
  coverUrl?: string;
  /** self_hosted | published stay in this player; external_embed and unknown fail closed. */
  hostingMode: string;
  /** Declared duration in seconds, used when the audio stack cannot report duration. */
  durationSec?: number;
}

export interface PlaybackLinkError {
  errMsg: string;
  errCode?: number;
}

/** Minimal surface of wx.getBackgroundAudioManager this service relies on. */
export interface BackgroundAudioManagerLike {
  src: string;
  title: string;
  epname: string;
  singer: string;
  coverImgUrl: string;
  /** PlaybackRate is honoured by the background audio stack on iOS/Android. */
  playbackRate: number;
  readonly currentTime: number;
  readonly duration: number;
  play(): void;
  pause(): void;
  stop(): void;
  seek(position: number): void;
  onCanplay(cb: () => void): void;
  onPlay(cb: () => void): void;
  onPause(cb: () => void): void;
  onStop(cb: () => void): void;
  onEnded(cb: () => void): void;
  onTimeUpdate(cb: () => void): void;
  onError(cb: (err: PlaybackLinkError) => void): void;
}

/** Manager factory port so tests can inject a mock instead of wx. */
export type ManagerFactory = () => BackgroundAudioManagerLike;

export interface PlayerPorts {
  getManager: ManagerFactory;
  audioApi: AudioApiPort;
  storage: StoragePort;
}

export interface PlayerSnapshot {
  state: PlayerState;
  currentEpisode: Episode | null;
  position: number;
  duration: number;
  playbackRate: PlaybackRate;
  queue: Episode[];
  currentIndex: number;
}

export type PlayerListener = (snapshot: PlayerSnapshot) => void;

/**
 * Legal state transitions. `* -> idle` via stop() is always legal and kept
 * out of the table. Any transition not listed here is a no-op (no state
 * change, no listener emission).
 */
export const LEGAL_TRANSITIONS: Readonly<Record<PlayerState, PlayerState[]>> = {
  idle: ['loading'],
  loading: ['playing', 'error'],
  playing: ['paused', 'ended', 'loading', 'error'],
  paused: ['playing', 'loading', 'error'],
  ended: ['loading', 'error'],
  error: ['loading']
};

function isLegalTransition(from: PlayerState, to: PlayerState): boolean {
  if (to === 'idle') return true;
  return LEGAL_TRANSITIONS[from].includes(to);
}

function nowIso(): string {
  return new Date().toISOString();
}

const EMPTY_PORTS_ERROR = 'PodcastPlayer requires ports { getManager, audioApi, storage }';

export class PodcastPlayer {
  private readonly manager: BackgroundAudioManagerLike;
  private readonly audioApi: AudioApiPort;
  private readonly storage: StoragePort;

  private _state: PlayerState = 'idle';
  private _currentEpisode: Episode | null = null;
  private _queue: Episode[] = [];
  private currentIndex = -1;
  private _position = 0;
  private _duration = 0;
  private _playbackRate: PlaybackRate = 1;
  private autoNext = false;
  private lastError: PlaybackLinkError | null = null;

  private linkRetries = 0;
  private pendingSeekSec = 0;
  private progressTimer: ReturnType<typeof setInterval> | null = null;
  private readonly listeners = new Set<PlayerListener>();
  private handlersBound = false;

  constructor(ports: PlayerPorts) {
    if (!ports || typeof ports.getManager !== 'function' || !ports.audioApi || !ports.storage) {
      throw new Error(EMPTY_PORTS_ERROR);
    }
    this.manager = ports.getManager();
    this.audioApi = ports.audioApi;
    this.storage = ports.storage;
    this.bindManagerHandlers();
  }

  // ---------------------------------------------------------------- singleton

  private static sharedInstance: PodcastPlayer | null = null;

  /** App-wide singleton wired to the default wx-backed ports. */
  static getInstance(): PodcastPlayer {
    if (!PodcastPlayer.sharedInstance) {
      // Lazy `wx` access keeps importing this module safe in test/CI contexts.
      const getManager = () => wx.getBackgroundAudioManager();
      PodcastPlayer.sharedInstance = new PodcastPlayer({
        getManager,
        audioApi: defaultAudioApiPort,
        storage: defaultStoragePort
      });
    }
    return PodcastPlayer.sharedInstance;
  }

  // ------------------------------------------------- public property accessors

  /** Current state (one of the six contracted states). */
  get state(): PlayerState {
    return this._state;
  }

  /** Episode currently loaded (null before the first play / after stop). */
  get currentEpisode(): Episode | null {
    return this._currentEpisode;
  }

  /** Playback position in seconds, updated on every manager time update. */
  get position(): number {
    return this._position;
  }

  /** Reported duration in seconds (audio stack value, episode declaration as fallback). */
  get duration(): number {
    return this._duration;
  }

  /** Current playback rate (one of 0.75 / 1 / 1.25 / 1.5 / 2). */
  get playbackRate(): PlaybackRate {
    return this._playbackRate;
  }

  /** Copy of the current playback queue. */
  get queue(): Episode[] {
    return [...this._queue];
  }

  // ------------------------------------------------------------- observability

  subscribe(listener: PlayerListener): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): PlayerSnapshot {
    return this.snapshot();
  }

  getLastLinkError(): PlaybackLinkError | null {
    return this.lastError;
  }

  // --------------------------------------------------------------- public API

  /**
   * Start playing `episode`. Synchronously throws EXTERNAL_HOSTED for
   * external_embed (and unknown, fail-closed) hosting modes before any
   * backend audio API call is made. Play while playing/loading is a no-op.
   */
  play(episode: Episode, startSec = 0): void {
    this.assertPlayableEpisode(episode);
    if (this._state === 'playing' || this._state === 'loading') {
      // Illegal transition: play while playing/loading is a no-op, no emission.
      return;
    }
    this.startEpisode(episode, startSec);
  }

  /**
   * Hosting/id guard shared by play() and queue navigation so externally
   * hosted episodes can never enter this player through any entry point.
   */
  private assertPlayableEpisode(episode: Episode): void {
    if (!episode || typeof episode.id !== 'string' || episode.id.length === 0) {
      throw new PlayerError(ErrorCode.INVALID_EPISODE, 'episode.id is required');
    }
    if (INTERNAL_HOSTING_MODES.indexOf(episode.hostingMode as never) === -1) {
      // Fail closed: external_embed and any unknown hosting mode never enter
      // this player, and no backend audio API call is made for them.
      throw new PlayerError(
        ErrorCode.EXTERNAL_HOSTED,
        `episode ${episode.id} is externally hosted (hostingMode=${episode.hostingMode})`
      );
    }
  }

  /** Queue bookkeeping + load. Used by play(), next(), prev() and auto-next. */
  private startEpisode(episode: Episode, startSec: number): void {
    if (!this._queue.some((e) => e.id === episode.id)) {
      this._queue = [...this._queue, episode];
      this.currentIndex = this._queue.length - 1;
    } else {
      this.currentIndex = this._queue.findIndex((e) => e.id === episode.id);
    }
    this._currentEpisode = episode;
    this.linkRetries = 0;
    this.pendingSeekSec = Math.max(0, startSec);
    this.startLoading();
  }

  pause(): void {
    if (this._state !== 'playing') return;
    this.manager.pause();
    // state flips to paused in onPause handler after the manager confirms.
  }

  resume(): void {
    if (this._state !== 'paused') return;
    this.manager.play();
    // state flips to playing in onPlay handler.
  }

  seek(positionSec: number): void {
    if (!this._currentEpisode) return;
    const target = Math.max(0, positionSec);
    this.manager.seek(target);
    this._position = target;
  }

  setRate(rate: number): void {
    if (ALLOWED_RATES.indexOf(rate as PlaybackRate) === -1) {
      throw new PlayerError(ErrorCode.INVALID_RATE, `playbackRate must be one of ${ALLOWED_RATES.join(', ')}`);
    }
    this._playbackRate = rate as PlaybackRate;
    this.manager.playbackRate = rate;
  }

  next(): void {
    if (this.currentIndex >= 0 && this.currentIndex < this._queue.length - 1) {
      const target = this._queue[this.currentIndex + 1];
      this.assertPlayableEpisode(target); // fail closed, same rule as play()
      this.startEpisode(target, 0);
    }
  }

  prev(): void {
    if (this.currentIndex > 0) {
      const target = this._queue[this.currentIndex - 1];
      this.assertPlayableEpisode(target);
      this.startEpisode(target, 0);
    } else if (this._currentEpisode) {
      // At the head of the queue, prev restarts the current episode.
      this.seek(0);
      this.manager.play();
    }
  }

  stop(): void {
    this.clearProgressTimer();
    this.manager.stop();
    this._position = 0;
    this._currentEpisode = null;
    this.setState('idle');
  }

  /** Replace the queue. `keepCurrent` retains the playing episode at index 0.
   *  Externally hosted (and unknown hosting mode) episodes are filtered out —
   *  they never enter this player (fail closed). */
  setQueue(episodes: Episode[], keepCurrent = true): void {
    const internal = episodes.filter(
      (e) => INTERNAL_HOSTING_MODES.indexOf(e.hostingMode as never) !== -1
    );
    if (keepCurrent && this._currentEpisode) {
      const rest = internal.filter((e) => e.id !== this._currentEpisode!.id);
      this._queue = [this._currentEpisode, ...rest];
      this.currentIndex = 0;
    } else {
      this._queue = [...internal];
      this.currentIndex = -1;
    }
  }

  getQueue(): Episode[] {
    return [...this._queue];
  }

  /** Configuration flag consulted when an episode ends (auto-next). */
  setAutoNext(enabled: boolean): void {
    this.autoNext = enabled;
  }

  isAutoNext(): boolean {
    return this.autoNext;
  }

  /** Test/support hook: current cache size of unsent progress samples. */
  cachedProgressCount(): number {
    return this.readCache().length;
  }

  /** Immediately attempt a progress report (used on pause and by the 15s tick). */
  reportProgressNow(): void {
    if (!this._currentEpisode) return;
    const sample: ProgressSample = {
      episodeId: this._currentEpisode.id,
      positionSec: this._position,
      durationSec: this._duration || this._currentEpisode.durationSec || 0,
      rate: this._playbackRate,
      reportedAt: nowIso()
    };
    this.audioApi
      .reportProgress(sample)
      .then(() => this.flushProgressCache())
      .catch(() => this.enqueueProgressSample(sample));
  }

  // -------------------------------------------------------------- internals

  private snapshot(): PlayerSnapshot {
    return {
      state: this._state,
      currentEpisode: this._currentEpisode,
      position: this._position,
      duration: this._duration,
      playbackRate: this._playbackRate,
      queue: this.getQueue(),
      currentIndex: this.currentIndex
    };
  }

  private setState(next: PlayerState): void {
    if (next === this._state) return;
    if (!isLegalTransition(this._state, next)) return;
    this._state = next;
    this.emit();
  }

  private emit(): void {
    const snap = this.snapshot();
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(snap);
      } catch {
        /* listener errors must never break the player loop */
      }
    }
  }

  private bindManagerHandlers(): void {
    if (this.handlersBound) return;
    this.handlersBound = true;

    this.manager.onCanplay(() => {
      if (this.pendingSeekSec > 0) {
        const target = this.pendingSeekSec;
        this.pendingSeekSec = 0;
        this.manager.seek(target);
        this._position = target;
      }
      this.manager.play();
    });

    this.manager.onPlay(() => {
      this._position = this.manager.currentTime;
      this._duration = this.manager.duration || this._currentEpisode?.durationSec || 0;
      this.setState('playing');
      this.startProgressTimer();
    });

    this.manager.onPause(() => {
      this._position = this.manager.currentTime;
      this.clearProgressTimer();
      this.setState('paused');
      this.reportProgressNow(); // pause reports immediately per ticket
    });

    this.manager.onStop(() => {
      this.clearProgressTimer();
      this._position = 0;
      this.setState('idle');
    });

    this.manager.onEnded(() => {
      this.clearProgressTimer();
      this.setState('ended');
      if (this.autoNext && this.currentIndex < this._queue.length - 1) {
        this.play(this._queue[this.currentIndex + 1]);
      }
    });

    this.manager.onTimeUpdate(() => {
      this._position = this.manager.currentTime;
      this._duration = this.manager.duration || this._currentEpisode?.durationSec || 0;
    });

    this.manager.onError((err) => {
      this.handlePlaybackError(err);
    });
  }

  private startLoading(): void {
    const episode = this._currentEpisode;
    if (!episode) return;
    this.setState('loading');
    this.loadAndStart();
  }

  /** Fetch the link, set lock-screen metadata and hand the url to the manager. */
  private loadAndStart(): void {
    const episode = this._currentEpisode;
    if (!episode) return;
    this.audioApi
      .fetchPlaybackLink(episode.id)
      .then((link: PlaybackLink) => {
        if (this._state !== 'loading' || this._currentEpisode?.id !== episode.id) return;
        this.applyMetadata(episode);
        this.manager.playbackRate = this._playbackRate;
        this.manager.src = link.url; // setting src auto-plays; onCanplay handles pendingSeek
      })
      .catch(() => {
        // Link fetch failure counts as a link failure with the same retry budget.
        this.handleLinkFailure({ errMsg: 'playback link request failed' });
      });
  }

  private applyMetadata(episode: Episode): void {
    // Per wx docs `title` must be set for the background audio to start; the
    // other fields drive lock-screen / notification-bar display.
    this.manager.title = episode.title;
    this.manager.epname = episode.albumName ?? '';
    this.manager.singer = episode.authorName ?? '';
    this.manager.coverImgUrl = episode.coverUrl ?? '';
  }

  private handlePlaybackError(err: PlaybackLinkError): void {
    if (this._state === 'idle') return;
    const expired =
      typeof err.errCode === 'number' && LINK_EXPIRY_ERR_CODES.indexOf(err.errCode) !== -1;
    if (!expired) {
      // Non-expiry errors do not trigger a re-fetch.
      this.lastError = err;
      this.clearProgressTimer();
      this.setState('error');
      return;
    }
    this.lastError = err;
    this.handleLinkFailure({ errMsg: err.errMsg, errCode: err.errCode });
  }

  /** Shared retry path for expired-src onError and failed link fetches. */
  private handleLinkFailure(detail: { errMsg: string; errCode?: number }): void {
    if (this.linkRetries >= 2) {
      // Third failure: give up, surface state=error.
      this.lastError = this.lastError ?? { errMsg: detail.errMsg, errCode: detail.errCode };
      this.clearProgressTimer();
      this.setState('error');
      return;
    }
    this.linkRetries += 1;
    // Resume from the position captured at the error (<=1s granularity of the
    // background audio time updates).
    const resumePos =
      this.manager.currentTime > 0 ? this.manager.currentTime : this._position;
    this.pendingSeekSec = resumePos;
    this.setState('loading');
    this.loadAndStart();
  }

  private startProgressTimer(): void {
    this.clearProgressTimer();
    this.progressTimer = setInterval(() => this.reportProgressNow(), PROGRESS_INTERVAL_SEC * 1000);
  }

  private clearProgressTimer(): void {
    if (this.progressTimer !== null) {
      clearInterval(this.progressTimer);
      this.progressTimer = null;
    }
  }

  private readCache(): ProgressSample[] {
    const raw = this.storage.get(PROGRESS_CACHE_KEY);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as ProgressSample[]) : [];
    } catch {
      return [];
    }
  }

  private writeCache(samples: ProgressSample[]): void {
    if (samples.length === 0) {
      this.storage.remove(PROGRESS_CACHE_KEY);
      return;
    }
    // Cap the queue so a long offline period cannot grow storage without bound.
    const capped = samples.slice(Math.max(0, samples.length - MAX_CACHED_SAMPLES));
    this.storage.set(PROGRESS_CACHE_KEY, JSON.stringify(capped));
  }

  private enqueueProgressSample(sample: ProgressSample): void {
    const cached = this.readCache();
    cached.push(sample);
    this.writeCache(cached);
  }

  /** Resend cached samples after a successful live report; clear what was sent. */
  private flushProgressCache(): Promise<void> {
    const cached = this.readCache();
    if (cached.length === 0) return Promise.resolve();
    const resendAll = async () => {
      const remaining: ProgressSample[] = [];
      for (const sample of cached) {
        try {
          await this.audioApi.reportProgress(sample);
        } catch {
          remaining.push(sample);
        }
      }
      if (remaining.length === 0) {
        this.storage.remove(PROGRESS_CACHE_KEY);
      } else {
        this.writeCache(remaining);
      }
    };
    return resendAll().catch(() => undefined);
  }
}
