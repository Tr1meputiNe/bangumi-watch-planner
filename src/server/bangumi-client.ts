import { z } from 'zod';
import type {
  AnimeSearchSubject,
  BangumiCalendarDay,
  BangumiClient,
  BangumiCollectionPage,
  BangumiCollectionType,
  BangumiEpisodePage,
  BangumiUser,
  CalendarDay
} from './types.js';
import { fetchBangumiData, fetchBroadcastCatalog, fetchYucUpcomingCatalog, type BroadcastSchedule } from './broadcast-schedule.js';
import { shiftAirDate, todayInShanghai, weekdayFromDate } from '../shared/date.js';
import { getNetworkFailure, getNetworkFailureMessage } from './network-errors.js';
import { bangumiPremiere } from './premiere.js';

type BangumiClientDeps = {
  fetch?: typeof fetch;
  getAccessToken: () => Promise<string>;
  onUnauthorized?: (rejectedToken: string) => Promise<void>;
  userAgent: string;
  maxRetries?: number;
  writeMaxRetries?: number;
  retryDelayMs?: number;
  requestTimeoutMs?: number;
};

const API_BASE = 'https://api.bgm.tv';
const TRANSIENT_STATUS_CODES = new Set([429, 500, 502, 503, 504]);
const optionalText = z.string().trim().nullish();
const subjectDetails = z.object({
  id: z.number().int().positive(), type: z.number().int(), name: z.string().trim().min(1),
  // Undated anime can have an explicit null date, including on the detail endpoint.
  name_cn: optionalText, date: optionalText, eps: z.number().int().nullish(),
  air_date: z.unknown().optional(), infobox: z.unknown().optional(),
  images: z.object({
    common: optionalText, medium: optionalText, small: optionalText, grid: optionalText, large: optionalText
  }).nullish()
});
const searchPage = z.object({ data: z.array(z.unknown()).nullable(), total: z.number().optional() });

function subjectError(message: string, statusCode: number) {
  return Object.assign(new Error(message), { statusCode, expose: true });
}

function invalidData(context: string, error: z.ZodError, index?: number) {
  const prefix = index === undefined ? [] : ['data', index];
  const field = [...prefix, ...error.issues[0].path].join('.') || '响应正文';
  return subjectError(`${context} · ${field} 缺失或格式不正确。`, 502);
}

type RequestOptions = {
  auth?: boolean;
  collectionWrite?: boolean;
  firstTimeoutMs?: number;
};
export type BangumiFailureKind = 'network' | 'timeout' | 'invalid-response' | 'authentication' | 'http';

export class BangumiApiError extends Error {
  constructor(
    message: string,
    readonly statusCode = 502,
    readonly cause?: unknown,
    readonly kind: BangumiFailureKind = 'http',
    readonly diagnosticCode?: string
  ) {
    super(message);
    this.name = 'BangumiApiError';
  }
}

export function createBangumiClient(deps: BangumiClientDeps): BangumiClient {
  const fetchImpl = deps.fetch ?? fetch;
  const defaultRetries = deps.maxRetries ?? 2;
  const retryDelayMs = deps.retryDelayMs ?? 350;
  const requestTimeoutMs = deps.requestTimeoutMs ?? 15_000;
  const upcomingSeasonCache = new Map<string, { expiresAt: number; result: ReturnType<typeof fetchYucUpcomingCatalog> }>();
  let broadcastCatalogCache: { expiresAt: number; result: Promise<Awaited<ReturnType<typeof fetchBroadcastCatalog>>> } | null = null;
  let indexCache: { expiresAt: number; result: ReturnType<typeof fetchBangumiData> } | undefined;

  // Share the large title index. A slow download must not hold up the Yuc preview.
  async function readIndex(waitMs: number) {
    if (!indexCache || indexCache.expiresAt <= Date.now()) {
      const result = fetchBangumiData(fetchImpl, deps.userAgent, 90_000);
      const cache = { result, expiresAt: Date.now() + 6 * 60 * 60_000 };
      indexCache = cache;
      void result.then((data) => {
        if (!data.items?.length) cache.expiresAt = Date.now() + 60_000;
      });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        indexCache.result,
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), waitMs); })
      ]);
    } finally { clearTimeout(timer); }
  }

  function getCachedBroadcastCatalog() {
    if (broadcastCatalogCache && broadcastCatalogCache.expiresAt > Date.now()) {
      return broadcastCatalogCache.result;
    }
    const result = fetchBroadcastCatalog(fetchImpl, deps.userAgent, new Date(), readIndex(5_000).then((data) => data ?? {}));
    broadcastCatalogCache = { expiresAt: Date.now() + 60 * 60 * 1000, result };
    const discard = () => {
      if (broadcastCatalogCache?.result === result) broadcastCatalogCache = null;
    };
    void result.then((catalog) => {
      if (!catalog.seasonWindow.authoritative || catalog.seasonWindow.entries.size === 0) discard();
    }, discard);
    return result;
  }

  async function request<T>(path: string, init: RequestInit = {}, options: RequestOptions = {}, retryAuthentication = true, renewedToken?: string): Promise<T> {
    const token = options.auth === false ? null : renewedToken ?? await deps.getAccessToken();
    const maxRetries = options.collectionWrite ? deps.writeMaxRetries ?? defaultRetries : defaultRetries;
    let lastError: unknown = null;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const timeoutSignal = AbortSignal.timeout(attempt === 0 ? options.firstTimeoutMs ?? requestTimeoutMs : requestTimeoutMs);
      const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
      let response: Response | undefined;
      try {
        response = await fetchImpl(`${API_BASE}${path}`, {
          ...init,
          signal,
          headers: {
            Accept: 'application/json',
            'User-Agent': deps.userAgent,
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...init.headers
          }
        });

        if (!response.ok) {
          // Release rejected responses before retrying or waiting for authentication.
          await discardResponse(response);
          if (response.status === 401 && token && deps.onUnauthorized) {
            let nextToken: string | undefined;
            try {
              await deps.onUnauthorized(token);
              if (retryAuthentication) nextToken = await deps.getAccessToken();
            } catch (error) {
              const authError = error as { expose?: boolean; message?: string; statusCode?: number };
              throw new BangumiApiError(authError.expose && authError.message ? authError.message : 'Bangumi 登录续期暂时失败，请稍后重试', authError.statusCode ?? 502, error, 'authentication', getNetworkFailure(error).code);
            }
            if (nextToken && nextToken !== token) return await request<T>(path, init, options, false, nextToken);
          }
          if (TRANSIENT_STATUS_CODES.has(response.status) && attempt < maxRetries) {
            await delay(retryDelayMs * (attempt + 1));
            continue;
          }
          throw new BangumiApiError(`Bangumi API ${response.status}`, response.status);
        }

        if (response.status === 204) {
          return undefined as T;
        }
        if (options.collectionWrite && [200, 201, 205].includes(response.status)) {
          const body = await response.text();
          if (body.trim()) JSON.parse(body);
          return undefined as T;
        }

        return (await response.json()) as T;
      } catch (error) {
        if (init.signal?.aborted || (error instanceof Error && error.name === 'AbortError' && !timeoutSignal.aborted)) throw error;
        lastError = error;
        if (!(error instanceof BangumiApiError) && timeoutSignal.aborted) {
          const { code } = getNetworkFailure(timeoutSignal.reason);
          lastError = new BangumiApiError(`Bangumi API request timed out${code ? ` (${code})` : ''}`, 504, error, 'timeout', code);
        }
        if (error instanceof BangumiApiError || attempt >= maxRetries) {
          break;
        }
        await delay(retryDelayMs * (attempt + 1));
      } finally {
        await discardResponse(response);
      }
    }

    if (lastError instanceof BangumiApiError) throw lastError;

    if (lastError instanceof SyntaxError) throw new BangumiApiError('Bangumi returned invalid JSON response', 502, lastError, 'invalid-response');
    const { kind, code } = getNetworkFailure(lastError);
    const message = kind === 'timeout' ? 'Bangumi API request timed out' : 'Bangumi API request failed';
    throw new BangumiApiError(`${message}${code ? ` (${code})` : ''}`, kind === 'timeout' ? 504 : 502, lastError, kind, code);
  }

  async function writeCollection(subjectId: number, method: 'POST' | 'PATCH', body: object, episodes = false): Promise<void> {
    await request<void>(`/v0/users/-/collections/${subjectId}${episodes ? '/episodes' : ''}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }, { collectionWrite: true });
  }

  async function getAnimeCollections(username: string, type: BangumiCollectionType, limit: number, offset: number) {
    const params = new URLSearchParams({
      subject_type: '2',
      type: String(type),
      limit: String(limit),
      offset: String(offset)
    });
    const page = await request<BangumiCollectionPage>(`/v0/users/${encodeURIComponent(username)}/collections?${params}`, {}, {
      firstTimeoutMs: deps.requestTimeoutMs ?? 60_000
    });
    if (page?.total === 0 && page.data == null) return { ...page, data: [] };
    if (!Array.isArray(page?.data) || !Number.isSafeInteger(page.total) || page.total < 0) {
      throw new BangumiApiError('Bangumi returned invalid collection data', 502, undefined, 'invalid-response');
    }
    return page;
  }

  async function readSubjects(context: string, path: string, init?: RequestInit) {
    try {
      return await request<unknown>(path, init);
    } catch (error) {
      const status = error instanceof Error && 'statusCode' in error ? error.statusCode : undefined;
      if (status === 401) throw subjectError(`${context} · 请重新授权并连接 Bangumi。`, 401);
      if (status === 403) throw subjectError(`${context} · 访问权限不足，请检查授权。`, 403);
      if (status === 404) throw subjectError(`找不到 ${context}，请核对编号或访问权限。`, 404);
      if (status === 429) throw subjectError(`${context} · 请求过于频繁，请稍后重试。`, 429);
      if (error instanceof BangumiApiError) {
        if (error.kind === 'network' || error.kind === 'timeout') {
          const reason = getNetworkFailureMessage({ kind: error.kind, code: error.diagnosticCode });
          throw subjectError(`${context} · ${reason}`, error.statusCode);
        }
        if (error.kind === 'invalid-response') throw subjectError(`${context} · 无法解析返回的 JSON，请稍后重试。`, 502);
        if (error.kind === 'http') throw subjectError(`${context} · 请求失败（HTTP ${error.statusCode}），请稍后重试。`, 502);
      }
      // Token acquisition can fail before request() reaches the network.
      throw subjectError(`${context} · 登录验证失败，请检查 Bangumi 连接后重试。`, 502);
    }
  }

  async function searchAnimeSubjects(keyword: string): Promise<AnimeSearchSubject[]> {
    const params = new URLSearchParams({ limit: '8', offset: '0' });
    const raw = await readSubjects('Bangumi 搜索', `/v0/search/subjects?${params}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keyword, sort: 'match', filter: { type: [2] } })
    });
    const page = searchPage.safeParse(raw);
    if (!page.success) throw invalidData('Bangumi 搜索', page.error);
    const { data, total } = page.data;
    if (!data && total !== 0) throw subjectError('Bangumi 搜索数据异常（data 为空）。', 502);
    const results: AnimeSearchSubject[] = [];
    let invalid: Error | undefined;
    for (const [index, value] of (data ?? []).entries()) {
      const subject = subjectDetails.safeParse(value);
      if (!subject.success) invalid ??= invalidData('Bangumi 搜索', subject.error, index);
      else if (subject.data.type === 2) results.push(mapSearchResult(subject.data));
    }
    if (!results.length && invalid) throw invalid;
    return results;
  }

  return {
    getMe() {
      return request<BangumiUser>('/v0/me');
    },

    async getCalendar() {
      const [days, catalog] = await Promise.all([
        request<BangumiCalendarDay[]>('/calendar', {}, { auth: false }),
        getCachedBroadcastCatalog()
      ]);
      return mapCalendarDays(days, catalog.schedules);
    },

    getBroadcastCatalog() {
      return getCachedBroadcastCatalog();
    },

    getUpcomingSeasonCatalog(seasonKey) {
      const cached = upcomingSeasonCache.get(seasonKey);
      if (cached && cached.expiresAt > Date.now()) return cached.result;
      const result = fetchYucUpcomingCatalog(fetchImpl, deps.userAgent, seasonKey, readIndex(250)).then(async (catalog) => {
        if (catalog.entries.size || catalog.previews?.length || !cached) return catalog;
        // The station can remove an entire season before its dedicated page goes live.
        const previous = await cached.result;
        return { ...previous, matching: false, stale: true };
      });
      const cache = { expiresAt: Date.now() + 60 * 60_000, result };
      upcomingSeasonCache.set(seasonKey, cache);
      const discard = () => {
        if (upcomingSeasonCache.get(seasonKey)?.result === result) upcomingSeasonCache.delete(seasonKey);
      };
      void result.then((catalog) => {
        if (!catalog.entries.size && !catalog.previews?.length) discard();
        else if (catalog.stale) cache.expiresAt = 0;
        else if (catalog.matching) void indexCache?.result.then(() => { cache.expiresAt = 0; });
        else if (!catalog.entries.size) cache.expiresAt = Date.now() + 60_000;
      }, discard);
      return result;
    },

    getAnimeCollections,

    async getAnimeSubject(subjectId) {
      if (!Number.isSafeInteger(subjectId) || subjectId <= 0) throw subjectError('请输入有效的 Bangumi 条目编号。', 400);
      const context = `Bangumi 条目 #${subjectId}`;
      const raw = await readSubjects(context, `/v0/subjects/${subjectId}`);
      const subject = subjectDetails.safeParse(raw);
      if (!subject.success) throw invalidData(context, subject.error);
      if (subject.data.id !== subjectId) throw subjectError(`${context} 与返回的编号 #${subject.data.id} 不一致，已停止匹配。`, 502);
      if (subject.data.type !== 2) throw subjectError(`${context} 不是动画，请选择动画条目。`, 400);
      return mapSearchResult(subject.data);
    },

    async getSubjectCollection(subjectId) {
      try {
        const collection = await request<BangumiCollectionPage['data'][number]>(`/v0/users/-/collections/${subjectId}`);
        // Only a confirmed 404 permits removing the cached collection and its episodes.
        if (!collection?.subject) throw new BangumiApiError('Bangumi returned invalid collection data', 502, undefined, 'invalid-response');
        return collection;
      } catch (error) {
        if (error instanceof BangumiApiError && error.kind === 'http' && error.statusCode === 404) return null;
        throw error;
      }
    },

    async getSubjectEpisodes(subjectId, limit = 1000, offset = 0) {
      const params = new URLSearchParams({
        limit: String(limit),
        offset: String(offset)
      });
      const page = await request<BangumiEpisodePage>(`/v0/users/-/collections/${subjectId}/episodes?${params}`);
      if (page?.total === 0 && page.data == null) return { ...page, data: [] };
      if (!Array.isArray(page?.data) || page.total === undefined || !Number.isSafeInteger(page.total) || page.total < 0) {
        throw new BangumiApiError(`Bangumi returned invalid episode data for subject ${subjectId}`, 502, undefined, 'invalid-response');
      }
      return page;
    },

    markEpisodesWatched(subjectId, episodeIds) {
      return writeCollection(subjectId, 'PATCH', { episode_id: episodeIds, type: 2 }, true);
    },

    markEpisodesUnwatched(subjectId, episodeIds) {
      return writeCollection(subjectId, 'PATCH', { episode_id: episodeIds, type: 0 }, true);
    },

    setSubjectCollectionType(subjectId, type) {
      return writeCollection(subjectId, 'PATCH', { type });
    },

    addSubjectToWatching(subjectId) {
      return writeCollection(subjectId, 'POST', { type: 3 });
    },

    addSubjectToWishlist(subjectId) {
      return writeCollection(subjectId, 'POST', { type: 1 });
    },

    searchAnimeSubjects
  };
}

function mapCalendarDays(days: BangumiCalendarDay[], broadcastTimes = new Map<number, BroadcastSchedule>()): CalendarDay[] {
  const mappedDays = days.map((day) => ({ ...day, items: [] as ReturnType<typeof mapCalendarSubject>[] }));
  const byWeekday = new Map(mappedDays.map((day) => [day.weekday.id, day]));
  for (const day of days) {
    for (const item of day.items) {
      const subject = mapCalendarSubject(item, day.weekday.id, broadcastTimes.get(item.id));
      const weekdayId = weekdayFromDate(subject.airDate) ?? day.weekday.id;
      (byWeekday.get(weekdayId) ?? mappedDays[0]).items.push(subject);
    }
  }
  return mappedDays;
}

function mapCalendarSubject(item: BangumiCalendarDay['items'][number], weekdayId: number, schedule?: BroadcastSchedule): CalendarDay['items'][number] {
  return {
    id: item.id,
    name: item.name,
    nameCn: item.name_cn ?? '',
    url: normalizeBangumiUrl(item.url ?? `https://bgm.tv/subject/${item.id}`),
    airDate: calendarAirDate(item.air_date ?? '', weekdayId, schedule),
    airTime: schedule?.airTime ?? '',
    airWeekday: typeof item.air_weekday === 'number' ? item.air_weekday : null,
    image: item.images?.common ?? item.images?.medium ?? item.images?.small ?? item.images?.grid ?? null,
    ratingScore: typeof item.rating?.score === 'number' ? item.rating.score : null,
    rank: typeof item.rank === 'number' ? item.rank : null,
    collectionDoing: typeof item.collection?.doing === 'number' ? item.collection.doing : null,
    scheduleSource: schedule?.source ?? 'Bangumi',
    baseScheduleSource: null,
    isLocalOverride: false
  };
}

function calendarAirDate(airDate: string, weekdayId: number, schedule?: BroadcastSchedule): string {
  if (!airDate || !schedule) return schedule?.airDate || airDate;
  const date = upcomingShanghaiDateForWeekday(weekdayId);
  if (Number.isNaN(date.getTime())) return airDate;
  const upcomingAirDate = shiftAirDate(date.toISOString().slice(0, 10), schedule.dayOffset);
  const firstAirDate = schedule.airDate || shiftAirDate(airDate, schedule.dayOffset);
  return firstAirDate > upcomingAirDate ? firstAirDate : upcomingAirDate;
}

function upcomingShanghaiDateForWeekday(weekdayId: number): Date {
  const today = new Date(`${todayInShanghai()}T00:00:00Z`);
  const todayId = today.getUTCDay() || 7;
  const distance = (weekdayId - todayId + 7) % 7;
  return new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + distance));
}

function normalizeBangumiUrl(url: string): string {
  return url.replace(/^http:\/\/bgm\.tv\//, 'https://bgm.tv/');
}

function mapSearchResult(subject: z.infer<typeof subjectDetails>): AnimeSearchSubject {
  const images = subject.images;
  return {
    id: subject.id,
    name: subject.name,
    nameCn: subject.name_cn ?? '',
    airDate: bangumiPremiere(subject),
    eps: subject.eps ?? 0,
    image: images?.common || images?.medium || images?.small || images?.large || images?.grid || null,
    url: `https://bgm.tv/subject/${subject.id}`
  };
}

async function delay(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function discardResponse(response: Response | undefined): Promise<void> {
  if (!response?.body || response.bodyUsed) return;
  try { await response.body.cancel(); } catch {
    // Disposal must not replace the HTTP status or original request error.
  }
}
