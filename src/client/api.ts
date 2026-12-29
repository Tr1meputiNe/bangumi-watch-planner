import type { MediaLibrary } from '../shared/media.js';
import type { MikanResult } from '../server/mikan.js';
export type { MediaFile, MediaLibrary } from '../shared/media.js';
import type { DownloadAllResult, RssState } from '../server/rss-downloads.js';
import type { AnimeSearchResult, AnimeSearchSubject, SeasonMatchInput, AuthStatus, BacklogData, CalendarDay, DashboardData, DashboardSubject, EpisodeRow, SeasonOffset, SyncStatus, TodayBacklog, UpcomingSeasonData, WishlistData } from '../server/types.js';

async function api<T>(input: RequestInfo | URL, init?: RequestInit, retryOnInvalidToken = true): Promise<T> {
  const response = await request(input, init);
  if (!response.ok) {
    const body = await response.json().catch(() => null) as unknown;
    const bodyError = body && typeof body === 'object' && 'error' in body ? body.error : undefined;
    if (response.status === 403 && typeof bodyError === 'string' && bodyError.includes('Invalid local API token') && retryOnInvalidToken && init?.method && init.method !== 'GET') {
      await getAuthStatus();
      return api<T>(input, init, false);
    }
    const message = typeof bodyError === 'string' && bodyError.trim()
      ? bodyError
      : response.statusText || `请求失败（HTTP ${response.status}）`;
    throw Object.assign(new Error(message), { status: response.status });
  }
  if (response.status === 204) {
    return undefined as T;
  }
  return (await response.json()) as T;
}

function clientBuildId() {
  return document.querySelector<HTMLMetaElement>('meta[name="bwp-build"]')?.content;
}

async function request(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (init?.method && init.method !== 'GET') {
    const buildId = clientBuildId();
    if (buildId) {
      const headers = new Headers(init.headers);
      headers.set('x-bwp-build', buildId);
      init = { ...init, headers };
    }
  }
  try {
    return init ? await fetch(input, init) : await fetch(input);
  } catch (error) {
    if (error instanceof TypeError) {
      throw new Error('无法连接本机服务，请确认应用仍在运行后重试。');
    }
    throw error;
  }
}

export class BuildMismatchError extends Error {}

export async function getAuthStatus(): Promise<AuthStatus> {
  const status = await api<AuthStatus>('/api/auth/status');
  const buildId = clientBuildId();
  if (buildId && status.buildId !== buildId) {
    throw new BuildMismatchError('页面与后台服务版本不一致，请重新启动 Bangumi Watch Planner 并刷新页面。');
  }
  return status;
}

export function getDashboard(): Promise<DashboardData> {
  return api<DashboardData>('/api/dashboard');
}

export async function getSubjectEpisodes(subjectId: number): Promise<EpisodeRow[]> {
  const response = await api<{ episodes: EpisodeRow[] }>(`/api/subjects/${subjectId}/episodes`);
  return response.episodes;
}

export type SubjectRss = RssState;
export type RssBinding = NonNullable<SubjectRss['binding']>;

export function getSubjectMikan(subjectId: number, signal?: AbortSignal): Promise<MikanResult> {
  return api<MikanResult>(`/api/subjects/${subjectId}/mikan`, { signal });
}

export function getMedia(signal?: AbortSignal): Promise<MediaLibrary> {
  return api<MediaLibrary>('/api/media', { signal });
}

export function mediaUrl(id: string): string {
  return `/api/media/${encodeURIComponent(id)}/stream`;
}

export function getPlaybackLink(id: string, series = false): Promise<{ url: string }> {
  return api(`/api/media/${encodeURIComponent(id)}/link` + (series ? '?series=1' : ''), { method: 'POST' });
}

export function trashMedia(id: string): Promise<void> {
  return api(`/api/media/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function getSubjectRss(subjectId: number, signal?: AbortSignal): Promise<SubjectRss> {
  return api<SubjectRss>(`/api/subjects/${subjectId}/rss`, { signal });
}

export function saveSubjectRss(subjectId: number, binding: RssBinding): Promise<SubjectRss> {
  return api<SubjectRss>(`/api/subjects/${subjectId}/rss`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(binding)
  });
}

export function recheckSubjectDownload(subjectId: number, url: string, episodeId: number, articleId: string) {
  return api<void>(`/api/subjects/${subjectId}/rss/recheck`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url, episodeId, articleId })
  });
}

export function downloadSubjectRssArticle(subjectId: number, articleId: string) {
  return api<{ pending: true } | undefined>(`/api/subjects/${subjectId}/rss/download`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ articleId })
  });
}

export function downloadSubjectRssEpisode(subjectId: number, url: string, episodeId: number): Promise<DownloadAllResult> {
  return api<DownloadAllResult>(`/api/subjects/${subjectId}/rss/download-episode`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url, episodeId })
  });
}

export function downloadAllSubjectRss(subjectId: number, url: string): Promise<DownloadAllResult> {
  return api<DownloadAllResult>(`/api/subjects/${subjectId}/rss/download-all`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url })
  });
}

export function getTodayBacklog(keep: number[]): Promise<TodayBacklog> {
  return api<TodayBacklog>('/api/backlog', {
    headers: { 'x-bwp-view': 'today', ...(keep.length ? { 'x-bwp-keep': keep.join(',') } : {}) }
  });
}

export function getBacklog(): Promise<BacklogData> {
  return api<BacklogData>('/api/backlog');
}

export function getHeldSubjects(): Promise<DashboardSubject[]> {
  return api<DashboardSubject[]>('/api/held');
}

export function getWishlist(query: string, year: number | null | 'unknown'): Promise<WishlistData> {
  const params = new URLSearchParams({ q: query, year: year === null ? 'all' : String(year) });
  return api<WishlistData>(`/api/wishlist?${params}`);
}

export function getCalendar(): Promise<CalendarDay[]> {
  return api<CalendarDay[]>('/api/calendar');
}

export function getAnimeSubject(subjectId: number, signal: AbortSignal): Promise<AnimeSearchSubject> {
  return api<AnimeSearchSubject>(`/api/upcoming-season/match?subjectId=${subjectId}`, { signal });
}

export function saveSeasonMatch(input: SeasonMatchInput): Promise<void> {
  return api<void>('/api/upcoming-season/match', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input)
  });
}

export function getUpcomingSeason(offset: SeasonOffset = 1): Promise<UpcomingSeasonData> {
  return api<UpcomingSeasonData>('/api/upcoming-season' + (offset === 1 ? '' : `?offset=${offset}`));
}

export function saveBroadcastOverride(
  subjectId: number,
  input: { airWeekday: number; airTime: string }
): Promise<void> {
  return api<void>(`/api/broadcast-overrides/${subjectId}`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json'
    },
    body: JSON.stringify(input)
  });
}

export function deleteBroadcastOverride(subjectId: number): Promise<void> {
  return api<void>(`/api/broadcast-overrides/${subjectId}`, { method: 'DELETE' });
}

export function startSync(): Promise<SyncStatus> {
  return api<SyncStatus>('/api/sync', { method: 'POST' });
}

export function startFullSync(): Promise<SyncStatus> {
  return api<SyncStatus>('/api/sync/full', { method: 'POST' });
}

export function getSyncStatus(): Promise<SyncStatus> {
  return api<SyncStatus>('/api/sync/status');
}

export function retryOperation(operationId: number): Promise<void> {
  return api<{ queued: boolean }>(`/api/operations/${operationId}/retry`, { method: 'POST' }).then(() => undefined);
}

export function dismissFailedOperation(operationId: number): Promise<void> {
  return api<void>(`/api/operations/${operationId}`, { method: 'DELETE' });
}

export function saveOAuthConfig(clientId: string, clientSecret: string): Promise<void> {
  return api<void>('/api/settings/oauth', {
    method: 'POST',
    headers: {
      'content-type': 'application/json'
    },
    body: JSON.stringify({ clientId, clientSecret })
  });
}

export function savePersonalAccessToken(accessToken: string): Promise<void> {
  return api<void>('/api/settings/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accessToken })
  });
}

export function markWatched(episodeId: number): Promise<void> {
  return api<void>(`/api/episodes/${episodeId}/watched`, { method: 'POST' });
}

export function markUnwatched(episodeId: number): Promise<void> {
  return api<void>(`/api/episodes/${episodeId}/unwatched`, { method: 'POST' });
}

export function markWatchedThrough(subjectId: number, episodeId: number): Promise<void>;
export function markWatchedThrough(subjectId: number, episodeId: number, includeChanges: true): Promise<{ episodeIds: number[] }>;
export function markWatchedThrough(subjectId: number, episodeId: number, includeChanges?: true) {
  return api<void | { episodeIds: number[] }>(`/api/subjects/${subjectId}/watched-through`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ episodeId, includeChanges })
  });
}

export function undoWatchedThrough(subjectId: number, episodeIds: number[]): Promise<void> {
  return api<void>(`/api/subjects/${subjectId}/unwatched`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ episodeIds })
  });
}

export async function searchAnime(keyword: string, signal?: AbortSignal): Promise<AnimeSearchResult[]> {
  const response = await api<{ results: AnimeSearchResult[] }>(`/api/search/anime?q=${encodeURIComponent(keyword)}`, signal ? { signal } : undefined);
  return response.results;
}

export function addSubjectToWatching(subjectId: number): Promise<SyncStatus> {
  return api<SyncStatus>(`/api/subjects/${subjectId}/watching`, { method: 'POST' });
}

export function addSubjectToWishlist(subjectId: number): Promise<SyncStatus> {
  return api<SyncStatus>(`/api/subjects/${subjectId}/wishlist`, { method: 'POST' });
}

export function addUpcomingToWishlist(subjectId: number): Promise<SyncStatus> {
  return api<SyncStatus>(`/api/upcoming-season/${subjectId}/wishlist`, { method: 'POST' });
}

export function startSubject(subjectId: number): Promise<SyncStatus> {
  return api<SyncStatus>(`/api/subjects/${subjectId}/start`, { method: 'POST' });
}

export function holdSubject(subjectId: number): Promise<void> {
  return api<void>(`/api/subjects/${subjectId}/hold`, { method: 'POST' });
}

export function resumeHeldSubject(subjectId: number): Promise<void> {
  return api<void>(`/api/subjects/${subjectId}/resume`, { method: 'POST' });
}

export function dropSubject(subjectId: number): Promise<void> {
  return api<void>(`/api/subjects/${subjectId}/drop`, { method: 'POST' });
}

export function pauseBacklog(subjectId: number): Promise<void> {
  return api<void>(`/api/backlog/${subjectId}/pause`, { method: 'POST' });
}

export function completeBacklog(subjectId: number): Promise<void> {
  return api<void>(`/api/backlog/${subjectId}/complete`, { method: 'POST' });
}

export function dismissReminder(episodeId: number): Promise<void> {
  return api<void>(`/api/reminders/${episodeId}/dismiss`, { method: 'POST' });
}

export function snoozeReminderUntilTomorrow(episodeId: number): Promise<void> {
  return api<void>(`/api/reminders/${episodeId}/tomorrow`, { method: 'POST' });
}
