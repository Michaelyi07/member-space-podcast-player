/**
 * Default ports in api.ts: request wrapping, status handling, config override
 * and the wx storage adapter. These run against a mocked global `wx`.
 */
import {
  defaultAudioApiPort,
  defaultStoragePort,
  ProgressSample
} from '../miniprogram/services/api';

type RequestArgs = {
  url: string;
  method: 'GET' | 'POST';
  data?: unknown;
  success?: (res: { statusCode: number; data: unknown }) => void;
  fail?: (err: { errMsg: string }) => void;
};

function installWx(requestImpl: (args: RequestArgs) => void) {
  const storageMap = new Map<string, unknown>();
  const wxMock = {
    request: jest.fn(requestImpl),
    getStorageSync: (k: string) => storageMap.get(k),
    setStorageSync: (k: string, v: unknown) => storageMap.set(k, v),
    removeStorageSync: (k: string) => storageMap.delete(k)
  };
  (globalThis as Record<string, unknown>).wx = wxMock;
  return {
    wxMock,
    cleanup: () => delete (globalThis as Record<string, unknown>).wx,
    storageMap
  };
}

describe('defaultAudioApiPort', () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).__PODCAST_PLAYER_CONFIG__;
  });

  test('fetchPlaybackLink GETs the documented integration point and resolves the body', async () => {
    const { wxMock, cleanup } = installWx((args) =>
      args.success?.({ statusCode: 200, data: { url: 'https://cdn.example.test/signed.mp3', expiresAt: 1767139200000 } })
    );
    try {
      const link = await defaultAudioApiPort.fetchPlaybackLink('ep-9');
      expect(link.url).toBe('https://cdn.example.test/signed.mp3');
      expect(wxMock.request).toHaveBeenCalledTimes(1);
      const args = wxMock.request.mock.calls[0][0] as RequestArgs;
      expect(args.method).toBe('GET');
      expect(args.url).toContain('/episodes/ep-9/playback-link');
    } finally {
      cleanup();
    }
  });

  test('non-2xx status codes reject', async () => {
    const { cleanup } = installWx((args) => args.success?.({ statusCode: 503, data: null }));
    try {
      await expect(defaultAudioApiPort.fetchPlaybackLink('ep-9')).rejects.toThrow('HTTP 503');
    } finally {
      cleanup();
    }
  });

  test('transport failures reject with the wx errMsg', async () => {
    const { cleanup } = installWx((args) => args.fail?.({ errMsg: 'request:fail timeout' }));
    try {
      await expect(defaultAudioApiPort.fetchPlaybackLink('ep-9')).rejects.toThrow('request:fail timeout');
    } finally {
      cleanup();
    }
  });

  test('reportProgress POSTs the sample to the listening-progress endpoint', async () => {
    const { wxMock, cleanup } = installWx((args) => args.success?.({ statusCode: 200, data: null }));
    try {
      const sample: ProgressSample = {
        episodeId: 'ep-7',
        positionSec: 88,
        durationSec: 600,
        rate: 1.25,
        reportedAt: '2026-12-13T06:00:00.000Z'
      };
      await defaultAudioApiPort.reportProgress(sample);
      const args = wxMock.request.mock.calls[0][0] as RequestArgs;
      expect(args.method).toBe('POST');
      expect(args.url).toContain('/episodes/ep-7/progress');
      expect(args.data).toEqual(sample);
    } finally {
      cleanup();
    }
  });

  test('apiBase is overridable through the app-level config global', async () => {
    (globalThis as Record<string, unknown>).__PODCAST_PLAYER_CONFIG__ = { apiBase: 'https://gw.example.test/v2/podcast' };
    const { wxMock, cleanup } = installWx((args) => args.success?.({ statusCode: 200, data: { url: 'u', expiresAt: 1 } }));
    try {
      await defaultAudioApiPort.fetchPlaybackLink('ep-1');
      const args = wxMock.request.mock.calls[0][0] as RequestArgs;
      expect(args.url.startsWith('https://gw.example.test/v2/podcast/episodes/ep-1/playback-link')).toBe(true);
    } finally {
      cleanup();
    }
  });
});

describe('defaultStoragePort', () => {
  test('set/get/remove round-trip through wx storage', () => {
    const { cleanup, storageMap } = installWx(() => undefined);
    try {
      defaultStoragePort.set('k1', '{"a":1}');
      expect(defaultStoragePort.get('k1')).toBe('{"a":1}');
      defaultStoragePort.remove('k1');
      expect(defaultStoragePort.get('k1')).toBeNull();
      expect(storageMap.size).toBe(0);
    } finally {
      cleanup();
    }
  });

  test('get returns null for missing and non-string values, and swallows storage errors', () => {
    const { cleanup, storageMap } = installWx(() => undefined);
    try {
      expect(defaultStoragePort.get('missing')).toBeNull();
      storageMap.set('num', 42);
      expect(defaultStoragePort.get('num')).toBeNull();
      // throwing wx storage -> swallowed as null
      const originalGet = storageMap.get.bind(storageMap);
      storageMap.get = (() => {
        throw new Error('storage broken');
      }) as never;
      expect(defaultStoragePort.get('num')).toBeNull();
      storageMap.get = originalGet;
      // remove on missing key is best-effort, no throw
      expect(() => defaultStoragePort.remove('nope')).not.toThrow();
    } finally {
      cleanup();
    }
  });
});
