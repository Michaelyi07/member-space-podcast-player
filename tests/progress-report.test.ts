/**
 * AC3: when progress reporting fails, write to local cache; on the next
 * successful report, resend and clear the cache.
 * Also covers the 15-second reporting cadence and pause-time reporting.
 */
import {
  Episode,
  PlayerPorts,
  PodcastPlayer,
  PROGRESS_CACHE_KEY,
  PROGRESS_INTERVAL_SEC
} from '../miniprogram/services/podcast-player';
import { AudioApiPort } from '../miniprogram/services/api';
import { createMockStorage, flushPromises, MockBackgroundAudioManager } from './mocks/wx';

const ep: Episode = {
  id: 'ep-prog-001',
  title: 'Progress Case',
  hostingMode: 'self_hosted',
  durationSec: 1200
};

const createdPlayers: PodcastPlayer[] = [];
afterEach(() => {
  for (const p of createdPlayers.splice(0)) {
    try {
      p.stop();
    } catch {
      /* already torn down */
    }
  }
});

function makePlayer(reportImpl?: (...args: unknown[]) => Promise<void>) {
  const manager = new MockBackgroundAudioManager();
  const audioApi = {
    fetchPlaybackLink: jest.fn().mockResolvedValue({ url: 'https://cdn.example.test/x.mp3', expiresAt: 9 }),
    reportProgress: jest.fn(reportImpl ?? (async () => undefined))
  };
  const ports: PlayerPorts = {
    getManager: () => manager,
    audioApi: audioApi as unknown as AudioApiPort,
    storage: createMockStorage()
  };
  const player = new PodcastPlayer(ports);
  createdPlayers.push(player);
  return { player, manager, audioApi, storage: ports.storage };
}

async function toPlaying(player: PodcastPlayer, manager: MockBackgroundAudioManager) {
  player.play(ep, 0);
  await flushPromises();
  manager.currentTime = 100;
  manager.emit('onCanplay');
  expect(player.getSnapshot().state).toBe('playing');
}

describe('AC3: progress reporting with local cache fallback', () => {
  test('failed report is cached locally; the next successful report resends and clears', async () => {
    // First live report fails, everything after succeeds.
    const { player, manager, audioApi, storage } = makePlayer();
    audioApi.reportProgress
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValue(undefined);

    await toPlaying(player, manager);
    manager.currentTime = 101;
    player.reportProgressNow(); // live report -> fails -> cached
    await flushPromises();

    expect(player.cachedProgressCount()).toBe(1);
    const raw = storage.get(PROGRESS_CACHE_KEY);
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw as string)[0].episodeId).toBe('ep-prog-001');

    manager.currentTime = 102;
    player.reportProgressNow(); // live report succeeds, then cached sample resent
    await flushPromises(10);

    expect(audioApi.reportProgress).toHaveBeenCalledTimes(3); // fail, success, resend
    const resent = audioApi.reportProgress.mock.calls[2][0] as { episodeId: string };
    expect(resent.episodeId).toBe('ep-prog-001'); // the cached sample, resent
    expect(player.cachedProgressCount()).toBe(0); // cache cleared after success
    expect(storage.get(PROGRESS_CACHE_KEY)).toBeNull();
  });

  test('reports happen every 15 seconds while playing', async () => {
    jest.useFakeTimers();
    try {
      const { player, manager, audioApi } = makePlayer();
      player.play(ep, 0);
      await flushPromises();
      manager.emit('onCanplay');
      expect(player.getSnapshot().state).toBe('playing');

      jest.advanceTimersByTime(PROGRESS_INTERVAL_SEC * 1000);
      expect(audioApi.reportProgress).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(PROGRESS_INTERVAL_SEC * 1000);
      expect(audioApi.reportProgress).toHaveBeenCalledTimes(2);

      const sample = audioApi.reportProgress.mock.calls[0][0] as { episodeId: string; positionSec: number };
      expect(sample.episodeId).toBe('ep-prog-001');
      expect(sample.positionSec).toBeGreaterThanOrEqual(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('pausing reports progress immediately and stops the interval', async () => {
    jest.useFakeTimers();
    try {
      const { player, manager, audioApi } = makePlayer();
      await toPlaying(player, manager);

      manager.currentTime = 150;
      manager.pause(); // onPause -> immediate report + timer cleared
      await flushPromises();
      expect(player.getSnapshot().state).toBe('paused');

      const calls = audioApi.reportProgress.mock.calls.length;
      expect(calls).toBe(1);
      const sample = audioApi.reportProgress.mock.calls[0][0] as { positionSec: number; episodeId: string };
      expect(sample.positionSec).toBe(150);
      expect(sample.episodeId).toBe('ep-prog-001');

      jest.advanceTimersByTime(PROGRESS_INTERVAL_SEC * 5 * 1000);
      expect(audioApi.reportProgress).toHaveBeenCalledTimes(calls); // interval stopped
    } finally {
      jest.useRealTimers();
    }
  });

  test('cache is capped so a long offline period cannot grow storage without bound', async () => {
    const { player, manager, audioApi } = makePlayer();
    audioApi.reportProgress.mockRejectedValue(new Error('offline'));
    await toPlaying(player, manager);

    for (let i = 0; i < 80; i += 1) {
      player.reportProgressNow();
      await flushPromises();
    }
    expect(player.cachedProgressCount()).toBeLessThanOrEqual(50);
  });

  test('no reporting happens when idle with no episode', () => {
    const { player, audioApi } = makePlayer();
    player.reportProgressNow();
    expect(audioApi.reportProgress).not.toHaveBeenCalled();
  });

  test('corrupted cache payload is discarded, not thrown on', async () => {
    const { player, manager, audioApi, storage } = makePlayer();
    audioApi.reportProgress.mockRejectedValue(new Error('network down'));
    storage.set(PROGRESS_CACHE_KEY, 'not-json{{');
    await toPlaying(player, manager);
    player.reportProgressNow(); // live report fails; corrupt cache replaced by fresh sample
    await flushPromises();
    expect(player.cachedProgressCount()).toBe(1);
  });

  test('a cache payload that is not an array is discarded', async () => {
    const { player, manager, audioApi, storage } = makePlayer();
    audioApi.reportProgress.mockRejectedValue(new Error('network down'));
    storage.set(PROGRESS_CACHE_KEY, JSON.stringify({ oops: true }));
    await toPlaying(player, manager);
    player.reportProgressNow();
    await flushPromises();
    expect(player.cachedProgressCount()).toBe(1);
  });

  test('cached samples that fail to resend stay cached (nothing is lost)', async () => {
    const { player, manager, audioApi, storage } = makePlayer();
    // 1st live report fails -> cached; all later reports fail too.
    audioApi.reportProgress.mockRejectedValue(new Error('offline'));
    await toPlaying(player, manager);
    manager.currentTime = 110;
    player.reportProgressNow();
    await flushPromises();
    expect(player.cachedProgressCount()).toBe(1);

    // The live report path recovers: the next live report succeeds but the
    // resend of the cached sample fails again -> sample stays cached.
    audioApi.reportProgress
      .mockResolvedValueOnce(undefined) // next live report
      .mockRejectedValueOnce(new Error('resend lost')); // resend of cached sample
    manager.currentTime = 111;
    player.reportProgressNow();
    await flushPromises(10);
    expect(player.cachedProgressCount()).toBe(1);
    expect(storage.get(PROGRESS_CACHE_KEY)).not.toBeNull();
  });
});
