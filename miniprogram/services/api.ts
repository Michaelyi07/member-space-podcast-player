/**
 * Backend audio API stubs for the member space platform podcast player.
 *
 * Ticket S6-POD-024 depends on interfaces owned by other tickets
 * (S3-MINI member mini program v1 and the backend audio service).
 * Per the unified technical conventions of this project, dependencies on
 * other tickets are stubbed first and the integration points are documented
 * here and in the README.
 *
 * Integration points (to be re-pointed to the real gateway by the core team):
 *  1. fetchPlaybackLink -> POST {apiBase}/episodes/{episodeId}/playback-link
 *     expected 200 body: { "url": "https://...", "expiresAt": 1767139200000 }
 *     `expiresAt` is a unix epoch in milliseconds; expired links make the
 *     audio stack raise onError with errCode 10002/10003, which the player
 *     treats as link-expiry and retries (max 2 re-fetches).
 *  2. reportProgress  -> POST {apiBase}/episodes/{episodeId}/progress
 *     expected body: { "episodeId", "positionSec", "durationSec", "rate", "reportedAt" }
 *
 * Configuration: `apiBase` is injected by the app layer from the mini
 * program site configuration (this codebase reads no secrets; the player
 * itself never embeds credentials).
 */

/** Valid hosting modes that stay inside this player. Anything else fails closed. */
export const INTERNAL_HOSTING_MODES = ['self_hosted', 'published'] as const;

export interface PlaybackLink {
  url: string;
  /** Unix epoch milliseconds when the signed url expires. */
  expiresAt: number;
}

export interface ProgressSample {
  episodeId: string;
  positionSec: number;
  durationSec: number;
  rate: number;
  /** ISO 8601 timestamp of the moment the sample was produced. */
  reportedAt: string;
}

/** Storage port so the player never touches `wx.*` storage directly. */
export interface StoragePort {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

/** Backend audio API port (stubbed for this ticket, see header). */
export interface AudioApiPort {
  fetchPlaybackLink(episodeId: string): Promise<PlaybackLink>;
  reportProgress(sample: ProgressSample): Promise<void>;
}

/**
 * Narrow ambient declaration of the WeChat globals used by the default
 * ports. A full `miniprogram-api-typings` dependency is intentionally not
 * installed; the player service itself receives everything via ports.
 */
declare const wx: {
  request(options: {
    url: string;
    method: 'GET' | 'POST';
    data?: unknown;
    success?: (res: { statusCode: number; data: unknown }) => void;
    fail?: (err: { errMsg: string }) => void;
  }): void;
  getStorageSync(key: string): unknown;
  setStorageSync(key: string, value: unknown): void;
  removeStorageSync(key: string): void;
};

function apiBase(): string {
  const cfg = (globalThis as Record<string, unknown>).__PODCAST_PLAYER_CONFIG__ as
    | { apiBase?: string }
    | undefined;
  return cfg?.apiBase ?? '/api/v1/podcast';
}

function requestAsPromise<T>(url: string, method: 'GET' | 'POST', data?: unknown): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    wx.request({
      url,
      method,
      data,
      success: (res) => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(res.data as T);
        } else {
          reject(new Error(`HTTP ${res.statusCode} from ${url}`));
        }
      },
      fail: (err) => reject(new Error(err.errMsg || `request failed: ${url}`))
    });
  });
}

export const defaultAudioApiPort: AudioApiPort = {
  fetchPlaybackLink(episodeId: string): Promise<PlaybackLink> {
    return requestAsPromise<PlaybackLink>(`${apiBase()}/episodes/${episodeId}/playback-link`, 'GET');
  },
  reportProgress(sample: ProgressSample): Promise<void> {
    return requestAsPromise<void>(`${apiBase()}/episodes/${sample.episodeId}/progress`, 'POST', sample).then(
      () => undefined
    );
  }
};

export const defaultStoragePort: StoragePort = {
  get(key: string): string | null {
    try {
      const v = wx.getStorageSync(key);
      return typeof v === 'string' && v.length > 0 ? v : null;
    } catch {
      return null;
    }
  },
  set(key: string, value: string): void {
    wx.setStorageSync(key, value);
  },
  remove(key: string): void {
    try {
      wx.removeStorageSync(key);
    } catch {
      /* storage removal is best-effort */
    }
  }
};
