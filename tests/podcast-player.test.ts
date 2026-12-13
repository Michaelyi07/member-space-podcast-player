/**
 * AC1: unit tests cover transitions between the 6 states
 * (idle / loading / playing / paused / ended / error).
 * Also covers the no-op boundaries, rate validation, queue navigation,
 * auto-next, lock-screen metadata and the subscribe/unsubscribe contract.
 */
import {
  ALLOWED_RATES,
  ErrorCode,
  Episode,
  LEGAL_TRANSITIONS,
  PlayerError,
  PlayerListener,
  PlayerSnapshot,
  PlayerState,
  PodcastPlayer,
  PlayerPorts
} from '../miniprogram/services/podcast-player';
import { AudioApiPort } from '../miniprogram/services/api';
import { createMockStorage, flushPromises, MockBackgroundAudioManager } from './mocks/wx';

function makeAudioApi() {
  return {
    fetchPlaybackLink: jest.fn().mockResolvedValue({ url: 'https://cdn.example.test/a.mp3', expiresAt: 9 }),
    reportProgress: jest.fn().mockResolvedValue(undefined)
  };
}

function makePlayer() {
  const manager = new MockBackgroundAudioManager();
  const audioApi = makeAudioApi();
  const storage = createMockStorage();
  const ports: PlayerPorts = {
    getManager: () => manager,
    audioApi: audioApi as unknown as AudioApiPort,
    storage
  };
  const player = new PodcastPlayer(ports);
  createdPlayers.push(player);
  return { player, manager, audioApi, storage };
}

const epA: Episode = {
  id: 'ep-001',
  title: 'Founder Talk #1',
  authorName: 'Alice Wang',
  albumName: 'Founder Podcast',
  coverUrl: 'https://cdn.example.test/cover1.png',
  hostingMode: 'self_hosted',
  durationSec: 600
};
const epB: Episode = { ...epA, id: 'ep-002', title: 'Founder Talk #2' };
const epC: Episode = { ...epA, id: 'ep-003', title: 'Founder Talk #3', hostingMode: 'published' };

const createdPlayers: PodcastPlayer[] = [];
afterEach(() => {
  // Release progress intervals so jest workers exit cleanly.
  for (const p of createdPlayers.splice(0)) {
    try {
      p.stop();
    } catch {
      /* already torn down */
    }
  }
});

/** Drive the player from play() to the playing state through the mocked stack. */
async function playToPlaying(
  player: PodcastPlayer,
  manager: MockBackgroundAudioManager,
  episode: Episode,
  startSec = 0
): Promise<void> {
  player.play(episode, startSec);
  await flushPromises();
  manager.currentTime = startSec;
  manager.duration = episode.durationSec ?? 0;
  manager.emit('onCanplay');
}

describe('AC1: six-state transition coverage', () => {
  test('happy path idle->loading->playing->paused->playing->ended', async () => {
    const { player, manager } = makePlayer();
    const states: PlayerState[] = [];
    const listener: PlayerListener = (snap) => states.push(snap.state);
    player.subscribe(listener);

    await playToPlaying(player, manager, epA, 30);
    expect(states).toEqual(['idle', 'loading', 'playing']);

    manager.pause();
    expect(states).toEqual(['idle', 'loading', 'playing', 'paused']);

    player.resume();
    expect(states).toEqual(['idle', 'loading', 'playing', 'paused', 'playing']);

    manager.emit('onEnded');
    expect(states).toEqual(['idle', 'loading', 'playing', 'paused', 'playing', 'ended']);
    expect(player.getSnapshot().state).toBe('ended');
  });

  test('loading->error after exhausted retries, then error->loading on replay', async () => {
    const { player, manager, audioApi } = makePlayer();
    audioApi.fetchPlaybackLink.mockRejectedValue(new Error('link service down'));
    const states: PlayerState[] = [];
    player.subscribe((snap) => states.push(snap.state));

    player.play(epA);
    await flushPromises();
    // 3 failures = initial + 2 retries -> state error
    expect(states).toEqual(['idle', 'loading', 'error']);
    expect(audioApi.fetchPlaybackLink).toHaveBeenCalledTimes(3);

    // error -> loading is legal
    audioApi.fetchPlaybackLink.mockResolvedValue({ url: 'https://cdn.example.test/ok.mp3', expiresAt: 9 });
    player.play(epA);
    await flushPromises();
    expect(states).toEqual(['idle', 'loading', 'error', 'loading']);
    manager.emit('onCanplay');
    expect(player.getSnapshot().state).toBe('playing');
  });

  test('stop() from playing and from paused lands in idle', async () => {
    const { player, manager } = makePlayer();
    await playToPlaying(player, manager, epA);
    player.stop();
    expect(player.getSnapshot().state).toBe('idle');
    expect(player.getSnapshot().position).toBe(0);
    expect(player.getSnapshot().currentEpisode).toBeNull();
    expect(manager.stopCallCount).toBe(1);

    await playToPlaying(player, manager, epA);
    manager.pause();
    player.stop();
    expect(player.getSnapshot().state).toBe('idle');
  });

  test('stop() from ended lands in idle (no auto replay)', async () => {
    const { player, manager } = makePlayer();
    await playToPlaying(player, manager, epA);
    manager.emit('onEnded');
    expect(player.getSnapshot().state).toBe('ended');
    player.stop();
    expect(player.getSnapshot().state).toBe('idle');
    expect(manager.playCallCount).toBe(1); // nothing restarted
  });

  test('manager time updates drive the public position/duration properties', async () => {
    const { player, manager } = makePlayer();
    await playToPlaying(player, manager, epA);
    manager.currentTime = 123.5;
    manager.duration = 600;
    manager.emit('onTimeUpdate');
    // Direct public properties and the snapshot expose the same values.
    expect(player.position).toBe(123.5);
    expect(player.duration).toBe(600);
    expect(player.state).toBe('playing');
    expect(player.playbackRate).toBe(1);
    expect(player.currentEpisode?.id).toBe('ep-001');
    expect(player.queue.map((e) => e.id)).toEqual(['ep-001']);
    const snap = player.getSnapshot();
    expect(snap).toMatchObject({ state: 'playing', position: 123.5, duration: 600 });
  });

  test('illegal transitions are no-ops: play while playing, pause while idle', async () => {
    const { player, manager } = makePlayer();
    await playToPlaying(player, manager, epA);
    const before: PlayerSnapshot = player.getSnapshot();
    const emissions: PlayerState[] = [];
    const unsub = player.subscribe((snap) => emissions.push(snap.state));
    emissions.length = 0; // drain the initial subscribe snapshot; count only updates

    player.play(epB); // play while playing -> no-op
    expect(player.getSnapshot().state).toBe(before.state);
    expect(player.getSnapshot().currentEpisode?.id).toBe('ep-001');
    expect(emissions).toEqual([]); // no listener emission for a no-op

    player.stop();
    manager.pause(); // pause while idle -> no-op
    expect(player.getSnapshot().state).toBe('idle');
    expect(emissions).toEqual(['idle']); // only the stop transition was emitted
    unsub();
  });

  test('transition table contains every declared state', () => {
    const declared: PlayerState[] = ['idle', 'loading', 'playing', 'paused', 'ended', 'error'];
    for (const s of declared) {
      expect(Array.isArray(LEGAL_TRANSITIONS[s])).toBe(true);
    }
    expect(Object.keys(LEGAL_TRANSITIONS).sort()).toEqual([...declared].sort());
  });
});

describe('playback rate control', () => {
  test('setRate accepts exactly the five contracted rates and applies them', () => {
    const { player, manager } = makePlayer();
    expect(ALLOWED_RATES).toEqual([0.75, 1, 1.25, 1.5, 2]);
    for (const rate of ALLOWED_RATES) {
      player.setRate(rate);
      expect(player.getSnapshot().playbackRate).toBe(rate);
      expect(manager.playbackRate).toBe(rate);
    }
  });

  test('setRate rejects invalid values without touching the manager', () => {
    const { player, manager } = makePlayer();
    expect(() => player.setRate(1.1)).toThrow(PlayerError);
    try {
      player.setRate(3);
    } catch (e) {
      expect((e as PlayerError).code).toBe(ErrorCode.INVALID_RATE);
    }
    expect(manager.playbackRate).toBe(1); // untouched
    expect(player.getSnapshot().playbackRate).toBe(1);
  });
});

describe('queue navigation and auto-next', () => {
  test('next()/prev() walk the queue; prev at head restarts the current episode', async () => {
    const { player, manager } = makePlayer();
    player.setQueue([epA, epB, epC], false);
    await playToPlaying(player, manager, epA);

    player.next();
    expect(player.getSnapshot().currentEpisode?.id).toBe('ep-002');
    await flushPromises();
    manager.emit('onCanplay');

    player.next(); // at ep-002 -> ep-003
    expect(player.getSnapshot().currentEpisode?.id).toBe('ep-003');
    await flushPromises();
    manager.emit('onCanplay');

    player.next(); // at tail -> no-op
    expect(player.getSnapshot().currentEpisode?.id).toBe('ep-003');

    player.prev(); // -> ep-002
    expect(player.getSnapshot().currentEpisode?.id).toBe('ep-002');
    await flushPromises();
    manager.emit('onCanplay');

    player.prev(); // -> ep-001 (head of queue)
    expect(player.getSnapshot().currentEpisode?.id).toBe('ep-001');
    await flushPromises();
    manager.emit('onCanplay');

    manager.currentTime = 5;
    player.prev(); // at head -> restart current episode
    expect(player.getSnapshot().currentEpisode?.id).toBe('ep-001');
    expect(manager.seekCalls[manager.seekCalls.length - 1]).toBe(0);
    expect(manager.playCallCount).toBeGreaterThan(0);
  });

  test('auto-next enabled: ended starts the next queued episode', async () => {
    const { player, manager } = makePlayer();
    player.setQueue([epA, epB], false);
    player.setAutoNext(true);
    expect(player.isAutoNext()).toBe(true);

    await playToPlaying(player, manager, epA);
    manager.emit('onEnded');
    expect(player.getSnapshot().state).toBe('loading'); // next episode loading
    expect(player.getSnapshot().currentEpisode?.id).toBe('ep-002');
    await flushPromises();
    manager.emit('onCanplay');
    expect(player.getSnapshot().state).toBe('playing');
    expect(player.getSnapshot().currentEpisode?.id).toBe('ep-002');
  });

  test('auto-next disabled: ended stops at ended state', async () => {
    const { player, manager } = makePlayer();
    player.setQueue([epA, epB], false);
    await playToPlaying(player, manager, epA);
    manager.emit('onEnded');
    expect(player.getSnapshot().state).toBe('ended');
    expect(player.getSnapshot().currentEpisode?.id).toBe('ep-001');
  });

  test('setQueue keeps the current episode at the head by default', async () => {
    const { player, manager } = makePlayer();
    await playToPlaying(player, manager, epB);
    player.setQueue([epA, epC]);
    expect(player.getQueue().map((e) => e.id)).toEqual(['ep-002', 'ep-001', 'ep-003']);
    expect(player.getSnapshot().currentIndex).toBe(0);
  });

  test('setQueue filters externally hosted episodes out of the queue (fail closed)', () => {
    const { player } = makePlayer();
    const external: Episode = { ...epA, id: 'ep-ext', hostingMode: 'external_embed' };
    player.setQueue([epA, external, epB], false);
    expect(player.getQueue().map((e) => e.id)).toEqual(['ep-001', 'ep-002']);
  });
});

describe('lock-screen metadata and app wiring', () => {
  test('title/epname/singer/coverImgUrl applied from the episode before src', async () => {
    const { player, manager } = makePlayer();
    await playToPlaying(player, manager, epA, 12);
    expect(manager.title).toBe('Founder Talk #1');
    expect(manager.epname).toBe('Founder Podcast');
    expect(manager.singer).toBe('Alice Wang');
    expect(manager.coverImgUrl).toBe('https://cdn.example.test/cover1.png');
    expect(manager.src).toBe('https://cdn.example.test/a.mp3');
    // pending start position applied at onCanplay
    expect(manager.seekCalls[manager.seekCalls.length - 1]).toBe(12);
  });

  test('getInstance returns the same singleton on every call', () => {
    const fakeWx = {
      getBackgroundAudioManager: () => new MockBackgroundAudioManager()
    };
    (globalThis as Record<string, unknown>).wx = fakeWx;
    try {
      const a = PodcastPlayer.getInstance();
      const b = PodcastPlayer.getInstance();
      expect(a).toBe(b);
    } finally {
      delete (globalThis as Record<string, unknown>).wx;
    }
  });

  test('subscribe returns an unsubscribe function that stops emissions', async () => {
    const { player, manager } = makePlayer();
    const seen: PlayerState[] = [];
    const unsub = player.subscribe((snap) => seen.push(snap.state));
    unsub();
    await playToPlaying(player, manager, epA);
    expect(seen).toEqual(['idle']); // only the initial snapshot, no updates after unsub
  });
});
