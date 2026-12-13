/**
 * AC4: calling play on an external_embed episode throws EXTERNAL_HOSTED,
 * and the backend audio API is not called.
 */
import { Episode, ErrorCode, PlayerError, PlayerPorts, PodcastPlayer } from '../miniprogram/services/podcast-player';
import { AudioApiPort } from '../miniprogram/services/api';
import { createMockStorage, MockBackgroundAudioManager } from './mocks/wx';

function makePlayer() {
  const manager = new MockBackgroundAudioManager();
  const audioApi = {
    fetchPlaybackLink: jest.fn().mockResolvedValue({ url: 'https://cdn.example.test/x.mp3', expiresAt: 9 }),
    reportProgress: jest.fn().mockResolvedValue(undefined)
  };
  const ports: PlayerPorts = {
    getManager: () => manager,
    audioApi: audioApi as unknown as AudioApiPort,
    storage: createMockStorage()
  };
  return { player: new PodcastPlayer(ports), manager, audioApi };
}

const internalEp: Episode = { id: 'ep-in-001', title: 'Internal', hostingMode: 'self_hosted' };
const externalEp: Episode = { id: 'ep-ext-001', title: 'External Show', hostingMode: 'external_embed' };

describe('AC4: external_embed guard', () => {
  test('play(external_embed) throws EXTERNAL_HOSTED and the backend audio API is not called', () => {
    const { player, audioApi, manager } = makePlayer();
    expect(() => player.play(externalEp)).toThrow(PlayerError);

    let caught: unknown;
    try {
      player.play(externalEp);
    } catch (e) {
      caught = e;
    }
    expect((caught as PlayerError).code).toBe(ErrorCode.EXTERNAL_HOSTED);
    expect(audioApi.fetchPlaybackLink).not.toHaveBeenCalled();
    expect(audioApi.reportProgress).not.toHaveBeenCalled();
    expect(manager.src).toBe(''); // audio stack untouched
    expect(player.getSnapshot().state).toBe('idle');
    expect(player.getSnapshot().currentEpisode).toBeNull();
  });

  test('unknown hosting modes fail closed with EXTERNAL_HOSTED too', () => {
    const { player, audioApi } = makePlayer();
    const unknown: Episode = { id: 'ep-unk-001', title: 'Unknown', hostingMode: 'auto_imported' };
    expect(() => player.play(unknown)).toThrow(
      expect.objectContaining({ code: ErrorCode.EXTERNAL_HOSTED })
    );
    expect(audioApi.fetchPlaybackLink).not.toHaveBeenCalled();
  });

  test('internal hosting modes proceed and call the link API exactly once', async () => {
    const { player, audioApi } = makePlayer();
    player.play(internalEp);
    await Promise.resolve();
    expect(audioApi.fetchPlaybackLink).toHaveBeenCalledTimes(1);
    expect(audioApi.fetchPlaybackLink).toHaveBeenCalledWith('ep-in-001');
  });

  test('an episode without id is rejected before any API call', () => {
    const { player, audioApi } = makePlayer();
    expect(() => player.play(undefined as unknown as Episode)).toThrow(PlayerError);
    expect(() => player.play({ id: '', title: 'x', hostingMode: 'self_hosted' })).toThrow(
      expect.objectContaining({ code: ErrorCode.INVALID_EPISODE })
    );
    expect(audioApi.fetchPlaybackLink).not.toHaveBeenCalled();
  });
});
