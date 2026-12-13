/**
 * Jest mocks for the WeChat mini-program APIs used by the podcast player.
 * The mock manager lets tests drive the audio stack explicitly (onCanplay,
 * onPlay, onError, ...) the way the real wx.getBackgroundAudioManager would.
 */
import {
  BackgroundAudioManagerLike,
  PlaybackLinkError
} from '../../miniprogram/services/podcast-player';

export type ManagerEvent =
  | 'onCanplay'
  | 'onPlay'
  | 'onPause'
  | 'onStop'
  | 'onEnded'
  | 'onTimeUpdate'
  | 'onError';

type Handler = (payload?: unknown) => void;

export class MockBackgroundAudioManager implements BackgroundAudioManagerLike {
  src = '';
  title = '';
  epname = '';
  singer = '';
  coverImgUrl = '';
  playbackRate = 1;
  currentTime = 0;
  duration = 0;

  playCallCount = 0;
  seekCalls: number[] = [];
  stopCallCount = 0;
  pauseCallCount = 0;

  private handlers: Record<ManagerEvent, Handler[]> = {
    onCanplay: [],
    onPlay: [],
    onPause: [],
    onStop: [],
    onEnded: [],
    onTimeUpdate: [],
    onError: []
  };

  private register(ev: ManagerEvent, cb: Handler): void {
    this.handlers[ev].push(cb);
  }

  onCanplay(cb: () => void): void {
    this.register('onCanplay', cb);
  }
  onPlay(cb: () => void): void {
    this.register('onPlay', cb);
  }
  onPause(cb: () => void): void {
    this.register('onPause', cb);
  }
  onStop(cb: () => void): void {
    this.register('onStop', cb);
  }
  onEnded(cb: () => void): void {
    this.register('onEnded', cb);
  }
  onTimeUpdate(cb: () => void): void {
    this.register('onTimeUpdate', cb);
  }
  onError(cb: (err: PlaybackLinkError) => void): void {
    this.register('onError', cb as unknown as Handler);
  }

  play(): void {
    this.playCallCount += 1;
    this.emit('onPlay');
  }
  pause(): void {
    this.pauseCallCount += 1;
    this.emit('onPause');
  }
  stop(): void {
    this.stopCallCount += 1;
    this.emit('onStop');
  }
  seek(position: number): void {
    this.seekCalls.push(position);
    this.currentTime = position;
  }

  emit(ev: ManagerEvent, payload?: unknown): void {
    for (const cb of [...this.handlers[ev]]) cb(payload);
  }

  emitError(err: PlaybackLinkError): void {
    this.emit('onError', err);
  }
}

export function createMockStorage(): {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
  dump(): Record<string, string>;
} {
  const map = new Map<string, string>();
  return {
    get(key) {
      return map.has(key) ? (map.get(key) as string) : null;
    },
    set(key, value) {
      map.set(key, value);
    },
    remove(key) {
      map.delete(key);
    },
    dump() {
      return Object.fromEntries(map.entries());
    }
  };
}

/** Drain pending microtasks (link fetch promises) before driving the manager. */
export async function flushPromises(times = 6): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}
