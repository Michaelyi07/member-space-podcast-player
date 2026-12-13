/**
 * AC2: simulate a playback link expiration error followed by automatic
 * resume, with position error not exceeding 1 second; maximum 2 retries.
 */
import { Episode, PlayerPorts, PodcastPlayer } from '../miniprogram/services/podcast-player';
import { AudioApiPort } from '../miniprogram/services/api';
import { createMockStorage, flushPromises, MockBackgroundAudioManager } from './mocks/wx';

const ep: Episode = {
  id: 'ep-exp-001',
  title: 'Expiry Case',
  hostingMode: 'self_hosted',
  durationSec: 900
};

function makePlayer() {
  const manager = new MockBackgroundAudioManager();
  const audioApi = {
    fetchPlaybackLink: jest.fn().mockResolvedValue({ url: 'https://cdn.example.test/fresh.mp3', expiresAt: 9 }),
    reportProgress: jest.fn().mockResolvedValue(undefined)
  };
  const ports: PlayerPorts = {
    getManager: () => manager,
    audioApi: audioApi as unknown as AudioApiPort,
    storage: createMockStorage()
  };
  const player = new PodcastPlayer(ports);
  createdPlayers.push(player);
  return { player, manager, audioApi };
}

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

describe('AC2: link expiry recovery', () => {
  test('expiry onError re-fetches the link and resumes within 1 second of the original position', async () => {
    const { player, manager, audioApi } = makePlayer();

    // Reach playing state at position 42.5
    player.play(ep, 0);
    await flushPromises();
    manager.emit('onCanplay'); // -> play() -> onPlay -> playing
    expect(player.getSnapshot().state).toBe('playing');
    expect(audioApi.fetchPlaybackLink).toHaveBeenCalledTimes(1);

    // The audio stack was streaming at 42.5s when the signed link expired.
    manager.currentTime = 42.5;
    manager.emit('onTimeUpdate');
    // Small drift between the last time update and the error moment.
    manager.currentTime = 42.9;
    manager.emitError({ errMsg: 'audio 403: link expired', errCode: 10003 });

    expect(audioApi.fetchPlaybackLink).toHaveBeenCalledTimes(2); // 1 retry
    await flushPromises();
    expect(player.getSnapshot().state).toBe('loading');
    manager.emit('onCanplay'); // fresh src ready -> seek(resumePos) -> play

    expect(manager.seekCalls.length).toBeGreaterThan(0);
    const resumedAt = manager.seekCalls[manager.seekCalls.length - 1];
    const originalPosition = 42.5;
    expect(Math.abs(resumedAt - originalPosition)).toBeLessThanOrEqual(1);
    expect(player.getSnapshot().state).toBe('playing');
    // playback resumes at the captured error-time position, within 1s of original
    expect(Math.abs(player.getSnapshot().position - originalPosition)).toBeLessThanOrEqual(1);
  });

  test('a second expiry consumes retry 2; the third failure stops in state error (no retry beyond 2)', async () => {
    const { player, manager, audioApi } = makePlayer();
    player.play(ep, 0);
    await flushPromises();
    manager.emit('onCanplay');
    expect(player.getSnapshot().state).toBe('playing');

    // Expiry #1 -> retry 1
    manager.currentTime = 10;
    manager.emitError({ errMsg: 'expired', errCode: 10002 });
    await flushPromises();
    manager.emit('onCanplay');
    expect(player.getSnapshot().state).toBe('playing');
    expect(audioApi.fetchPlaybackLink).toHaveBeenCalledTimes(2);

    // Expiry #2 -> retry 2
    manager.currentTime = 20;
    manager.emitError({ errMsg: 'expired again', errCode: 10002 });
    await flushPromises();
    manager.emit('onCanplay');
    expect(player.getSnapshot().state).toBe('playing');
    expect(audioApi.fetchPlaybackLink).toHaveBeenCalledTimes(3);

    // Expiry #3 -> no retry left: state=error, link API not called again
    manager.currentTime = 30;
    manager.emitError({ errMsg: 'expired third time', errCode: 10002 });
    await flushPromises();
    expect(player.getSnapshot().state).toBe('error');
    expect(audioApi.fetchPlaybackLink).toHaveBeenCalledTimes(3);
    expect(player.getLastLinkError()?.errCode).toBe(10002);

    // A further error in state error does not retry anything
    manager.emitError({ errMsg: 'late error', errCode: 10002 });
    await flushPromises();
    expect(audioApi.fetchPlaybackLink).toHaveBeenCalledTimes(3);
    expect(player.getSnapshot().state).toBe('error');
  });

  test('a non-expiry error does not trigger a re-fetch', async () => {
    const { player, manager, audioApi } = makePlayer();
    player.play(ep, 0);
    await flushPromises();
    manager.emit('onCanplay');
    expect(player.getSnapshot().state).toBe('playing');

    manager.currentTime = 15;
    manager.emitError({ errMsg: 'decode failure', errCode: 10004 });
    await flushPromises();

    expect(audioApi.fetchPlaybackLink).toHaveBeenCalledTimes(1); // no re-fetch
    expect(player.getSnapshot().state).toBe('error');
  });

  test('a failed link fetch counts against the same retry budget', async () => {
    const { player, manager, audioApi } = makePlayer();
    audioApi.fetchPlaybackLink
      .mockRejectedValueOnce(new Error('gateway 503'))
      .mockRejectedValueOnce(new Error('gateway 503'))
      .mockResolvedValue({ url: 'https://cdn.example.test/fresh.mp3', expiresAt: 9 });

    player.play(ep, 0);
    await flushPromises();
    // 2 fetch failures consumed, 3rd fetch succeeds and playback starts
    expect(audioApi.fetchPlaybackLink).toHaveBeenCalledTimes(3);
    manager.emit('onCanplay');
    expect(player.getSnapshot().state).toBe('playing');
  });
});
