import { afterEach, describe, expect, it, vi } from 'vitest';
import { BangumiApiError, createBangumiClient } from '../../src/server/bangumi-client.js';

afterEach(() => {
  vi.useRealTimers();
});

function yucSeason(title: string, subjectTitle: string, cover: string, premiere: string): string {
  return `
    <table class="date_"><tr><td class="date2">周六</td></tr></table>
    <div style="float:left"><div class="div_date"><p class="imgtext4">21:00~</p><img data-src="${cover}"></div>
      <div><table><tr><td class="date_title_">${title}</td></tr></table></div></div>
    <div style="float:left"><img width="180px" data-src="${cover}"></div><div><table>
      <tr><td><p class="title_cn_r">${title}</p><p class="title_jp_r">${subjectTitle}</p></td></tr>
      <tr><td><p class="broadcast_r">${premiere}</p></td></tr>
    </table></div>
  `;
}

describe('Bangumi client', () => {
  it('gives slow collection pages more time without extending the deadline for progress writes', async () => {
    const deadlines = vi.spyOn(AbortSignal, 'timeout');
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ total: 0, data: [] }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const client = createBangumiClient({ fetch: fetcher, getAccessToken: async () => 'token', userAgent: 'test' });
    await client.getAnimeCollections('test', 3, 50, 0);
    await client.markEpisodesWatched(42, [3]);
    expect(deadlines.mock.calls).toEqual([[60_000], [15_000]]);
  });

  it('does not add attempts or change progress writes on a transport timeout', async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new DOMException('deadline', 'TimeoutError'));
    const client = createBangumiClient({ fetch: fetcher, userAgent: 'test', getAccessToken: async () => 'token', retryDelayMs: 0 });
    await expect(client.markEpisodesWatched(42, [3])).rejects.toMatchObject({ kind: 'timeout' });
    expect(fetcher).toHaveBeenCalledTimes(3);
    for (const [, init] of fetcher.mock.calls) {
      expect(init).toMatchObject({ method: 'PATCH', body: JSON.stringify({ episode_id: [3], type: 2 }) });
    }
  });

  it('releases a transient error response before the next attempt', async () => {
    let cancelled = false;
    const body = new ReadableStream({ cancel() { cancelled = true; } });
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(body, { status: 503 }))
      .mockImplementationOnce(async () => {
        expect(cancelled).toBe(true);
        return Response.json({ id: 1 });
      });
    const client = createBangumiClient({ fetch: fetcher, getAccessToken: async () => 'token', userAgent: 'test', retryDelayMs: 0 });
    await expect(client.getMe()).resolves.toMatchObject({ id: 1 });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('does not expose an HTTP error body or let cancellation errors mask the status', async () => {
    const cancel = vi.fn(async () => { throw new Error('cancel failed'); });
    const response = new Response(new ReadableStream({ cancel }), { status: 403 });
    const text = vi.spyOn(response, 'text').mockResolvedValue('private bearer credential in upstream error body');
    const fetcher = vi.fn(async () => response);
    const client = createBangumiClient({ fetch: fetcher, getAccessToken: async () => 'token', userAgent: 'test', maxRetries: 0 });
    await expect(client.getMe()).rejects.toMatchObject({ statusCode: 403, kind: 'http', message: 'Bangumi API 403' });
    expect(text).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalled();
  });

  it.each(['read', 'write'])('classifies a stalled %s response body as a timeout even when fetch rejects with AbortError', async (operation) => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    const fetcher = vi.fn<typeof fetch>(async (_url, options) => new Response(new ReadableStream({
      start(stream) {
        options?.signal?.addEventListener('abort', () => stream.error(new DOMException('body aborted', 'AbortError')), { once: true });
      }
    })));
    const client = createBangumiClient({ fetch: fetcher, getAccessToken: async () => 'token', userAgent: 'test', maxRetries: 0 });
    try {
      const pending = operation === 'read' ? client.getMe() : client.markEpisodesWatched(123, [1]);
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
      controller.abort(new DOMException('deadline elapsed', 'TimeoutError'));
      await expect(pending).rejects.toMatchObject({ statusCode: 504, kind: 'timeout' });
    } finally { timeout.mockRestore(); }
  });

  it('reports invalid JSON separately from connection failure without exposing response content', async () => {
    const fetcher = vi.fn(async () => new Response('<html>private session data</html>', { status: 200 }));
    const client = createBangumiClient({ fetch: fetcher, getAccessToken: async () => 'token', userAgent: 'test', maxRetries: 0 });
    await expect(client.getMe()).rejects.toMatchObject({ statusCode: 502, kind: 'invalid-response', message: 'Bangumi returned invalid JSON response' });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('preserves a safe network code for persistent operation diagnostics', async () => {
    const fetcher = vi.fn(async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('DNS details'), { code: 'ENOTFOUND' }) }); });
    const client = createBangumiClient({ fetch: fetcher, getAccessToken: async () => 'token', userAgent: 'test', maxRetries: 0 });
    await expect(client.getMe()).rejects.toMatchObject({ kind: 'network', diagnosticCode: 'ENOTFOUND', message: 'Bangumi API request failed (ENOTFOUND)' });
  });

  it('keeps a renewal failure classified as authentication rather than a generic network error', async () => {
    const fetcher = vi.fn(async () => new Response('', { status: 401 }));
    const getAccessToken = vi.fn().mockResolvedValueOnce('rejected-token').mockRejectedValue(Object.assign(new Error('系统钥匙串暂时无法访问，请解锁后重试'), { statusCode: 503, expose: true }));
    const client = createBangumiClient({ fetch: fetcher, getAccessToken, onUnauthorized: async () => undefined, userAgent: 'test' });
    await expect(client.getMe()).rejects.toMatchObject({ statusCode: 503, kind: 'authentication', message: '系统钥匙串暂时无法访问，请解锁后重试' });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('does not retry an explicitly aborted request that did not reach its timeout', async () => {
    const abort = new DOMException('caller cancelled', 'AbortError');
    const fetcher = vi.fn(async () => { throw abort; });
    const client = createBangumiClient({ fetch: fetcher, getAccessToken: async () => 'token', userAgent: 'test', retryDelayMs: 0 });
    await expect(client.getMe()).rejects.toBe(abort);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('does not relabel a renewed request transport failure as an authentication failure', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockRejectedValueOnce(new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) }));
    const getAccessToken = vi.fn().mockResolvedValueOnce('old-token').mockResolvedValueOnce('new-token');
    const client = createBangumiClient({ fetch: fetcher, getAccessToken, onUnauthorized: async () => undefined, userAgent: 'test', maxRetries: 0 });
    await expect(client.getMe()).rejects.toMatchObject({ kind: 'network', diagnosticCode: 'ECONNRESET' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('retries an unavailable broadcast catalog immediately instead of caching the failure for an hour', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-18T12:00:00+08:00'));
    let unavailable = true;
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('unpkg.com')) return Response.json({ items: [{ title: '今期作品', titleTranslate: { 'zh-Hans': ['本季作品'] }, begin: '2026-07-04T12:00:00Z', sites: [{ site: 'bangumi', id: '101' }] }] });
      if (url === 'https://yuc.wiki/202607/' && !unavailable) return new Response(yucSeason('本季作品', '今期作品', 'current.jpg', '7/4周六晚间'));
      return new Response('', { status: 404 });
    });
    const client = createBangumiClient({ fetch: fetcher, getAccessToken: async () => 'token', userAgent: 'test' });
    expect((await client.getBroadcastCatalog!()).seasonWindow.authoritative).toBe(false);
    unavailable = false;
    expect((await client.getBroadcastCatalog!()).seasonWindow.authoritative).toBe(true);
    const callsAfterRecovery = fetcher.mock.calls.length;
    await client.getBroadcastCatalog!();
    expect(fetcher).toHaveBeenCalledTimes(callsAfterRecovery);
    vi.setSystemTime(new Date(Date.now() + 60 * 60_000 + 1));
    unavailable = true;
    expect((await client.getBroadcastCatalog!()).seasonWindow.authoritative).toBe(false);
    unavailable = false;
    expect((await client.getBroadcastCatalog!()).seasonWindow.authoritative).toBe(true);
  });

  it('bridges a source handoff only with a snapshot from the very same quarter', async () => {
    vi.useFakeTimers();
    try {
      let title = '旧预告';
      const fetcher = vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes('unpkg.com')) return Response.json({ items: [] });
        if (String(input).includes('/202701/') && title) return new Response(`<div style="float:left"><img data-src="a.jpg"></div><div><table><tr><td><p class="title_cn_r1">${title}</p></td></tr></table></div>`);
        return new Response('');
      });
      const client = createBangumiClient({ fetch: fetcher, getAccessToken: async () => 'token', userAgent: 'test' });
      expect((await client.getUpcomingSeasonCatalog!('2027Q1')).previews?.[0].nameCn).toBe('旧预告');
      title = '';
      vi.advanceTimersByTime(3_600_001);
      const retained = await client.getUpcomingSeasonCatalog!('2027Q1');
      expect(retained.stale).toBe(true);
      expect(retained.previews?.[0].nameCn).toBe('旧预告');
      expect((await client.getUpcomingSeasonCatalog!('2027Q2')).previews).toHaveLength(0);
      title = '正式表';
      expect((await client.getUpcomingSeasonCatalog!('2027Q1')).previews?.[0].nameCn).toBe('正式表');
    } finally { vi.useRealTimers(); }
  });

  it('returns Yuc previews before a slow shared index and fills the ID once it arrives', async () => {
    let release!: (response: Response) => void;
    const download = new Promise<Response>((resolve) => { release = resolve; });
    const getAccessToken = vi.fn(async () => 'unused');
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('unpkg.com')) return download;
      if (String(input).includes('/202701/')) return new Response('<div style="float:left"><img data-src="a.jpg"></div><div><table><tr><td><p class="title_cn_r1">新作</p></td></tr></table></div>');
      return new Response('');
    });
    const client = createBangumiClient({ fetch: fetcher, getAccessToken, userAgent: 'test' });
    const first = await client.getUpcomingSeasonCatalog!('2027Q1');
    expect(first.matching).toBe(true);
    expect(first.previews?.[0].nameCn).toBe('新作');
    release(Response.json({ items: [{ title: '新作', begin: '2027-01-05T12:00:00Z', sites: [{ site: 'bangumi', id: '42' }] }] }));
    await vi.waitFor(async () => expect((await client.getUpcomingSeasonCatalog!('2027Q1')).entries.has(42)).toBe(true));
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes('unpkg.com'))).toHaveLength(1);
    expect(getAccessToken).not.toHaveBeenCalled();
  });

  it('never pins an empty season when both pages load before the announcements arrive', async () => {
    let ready = false;
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('unpkg.com')) return Response.json({ items: [] });
      if (String(input).includes('/202701/') && ready) return new Response('<div style="float:left"><img data-src="a.jpg"></div><div><table><tr><td><p class="title_cn_r1">新作</p></td></tr></table></div>');
      return new Response('');
    });
    const client = createBangumiClient({ fetch: fetcher, getAccessToken: async () => 'token', userAgent: 'test' });
    await client.getUpcomingSeasonCatalog!('2027Q1');
    ready = true;
    expect((await client.getUpcomingSeasonCatalog!('2027Q1')).previews).toHaveLength(1);
  });

  it('retries an unavailable upcoming catalog instead of caching it for six hours', async () => {
    let unavailable = true;
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('unpkg.com')) return Response.json({ items: [{ title: 'Upcoming One', titleTranslate: { 'zh-Hans': ['新番一'] }, begin: '2026-10-03T12:00:00Z', sites: [{ site: 'bangumi', id: '501' }] }] });
      if (url === 'https://yuc.wiki/new/' && !unavailable) return new Response('<div style="float:left"><div class="future_div"><p class="future_type_a">原创</p><p class="future_date">2026秋</p><img data-src="501.jpg"></div><div><table class="future_table"><tr><td class="future_title_">新番一</td></tr></table></div></div>');
      return new Response('', { status: 404 });
    });
    const client = createBangumiClient({ fetch: fetcher, getAccessToken: async () => 'token', userAgent: 'test' });
    expect((await client.getUpcomingSeasonCatalog!('2026Q4')).available).toBe(false);
    unavailable = false;
    expect((await client.getUpcomingSeasonCatalog!('2026Q4')).entries.has(501)).toBe(true);
    const count = fetcher.mock.calls.length;
    await client.getUpcomingSeasonCatalog!('2026Q4');
    expect(fetcher).toHaveBeenCalledTimes(count);
  });

  it('bounds a stalled API request without clearing the login', async () => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    const onUnauthorized = vi.fn(async () => undefined);
    const fetcher = vi.fn((_url: RequestInfo | URL, options?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true });
    }));
    const client = createBangumiClient({ fetch: fetcher, getAccessToken: async () => 'valid-token', onUnauthorized, userAgent: 'test', maxRetries: 0, requestTimeoutMs: 2500 });
    try {
      const pending = client.getMe();
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
      controller.abort(new DOMException('timeout', 'TimeoutError'));
      await expect(pending).rejects.toMatchObject({ statusCode: 504 });
      expect(timeout).toHaveBeenCalledWith(2500);
      expect(onUnauthorized).not.toHaveBeenCalled();
    } finally { timeout.mockRestore(); }
  });

  it('renews a rejected OAuth token and retries the same request once, even with no transport retries', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(Response.json({ id: 1, username: 'test', nickname: '' }));
    const getAccessToken = vi.fn().mockResolvedValueOnce('old-access').mockResolvedValueOnce('renewed-access');
    const onUnauthorized = vi.fn(async () => undefined);
    const client = createBangumiClient({ fetch: fetcher, getAccessToken, onUnauthorized, userAgent: 'test', maxRetries: 0 });
    await expect(client.getMe()).resolves.toMatchObject({ id: 1 });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls.map((call) => call[1].headers.Authorization)).toEqual(['Bearer old-access', 'Bearer renewed-access']);
    expect(onUnauthorized).toHaveBeenCalledExactlyOnceWith('old-access');
  });

  it('does not loop when the renewed credential is also rejected', async () => {
    const fetcher = vi.fn(async () => new Response('', { status: 401 }));
    const getAccessToken = vi.fn().mockResolvedValueOnce('old-access').mockResolvedValue('new-access');
    const onUnauthorized = vi.fn(async () => undefined);
    const client = createBangumiClient({ fetch: fetcher, getAccessToken, onUnauthorized, userAgent: 'test' });
    await expect(client.getMe()).rejects.toMatchObject({ statusCode: 401 });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(onUnauthorized).toHaveBeenCalledTimes(2);
  });

  it('does not retry expired personal credentials or turn refresh outages into repeated rejected requests', async () => {
    for (const statusCode of [401, 503]) {
      const fetcher = vi.fn(async () => new Response('', { status: 401 }));
      const getAccessToken = vi.fn().mockResolvedValueOnce('old-access').mockRejectedValue(Object.assign(new Error('safe auth error'), { statusCode, expose: true }));
      const client = createBangumiClient({ fetch: fetcher, getAccessToken, onUnauthorized: async () => undefined, userAgent: 'test' });
      await expect(client.getMe()).rejects.toMatchObject({ statusCode });
      expect(fetcher).toHaveBeenCalledOnce();
    }
  });

  it('invalidates the rejected authenticated token without retrying a 401', async () => {
    const fetcher = vi.fn(async () => new Response('Unauthorized', { status: 401 }));
    const onUnauthorized = vi.fn(async () => undefined);
    const client = createBangumiClient({ fetch: fetcher, getAccessToken: async () => 'expired-token', onUnauthorized, userAgent: 'test' });
    await expect(client.getMe()).rejects.toMatchObject({ statusCode: 401 });
    expect(onUnauthorized).toHaveBeenCalledExactlyOnceWith('expired-token');
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('does not invalidate a saved token when a public request returns 401', async () => {
    const onUnauthorized = vi.fn(async () => undefined);
    const client = createBangumiClient({ fetch: vi.fn(async () => new Response('', { status: 401 })), getAccessToken: async () => 'valid-token', onUnauthorized, userAgent: 'test' });
    await expect(client.getCalendar()).rejects.toMatchObject({ statusCode: 401 });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it('keeps collection write results void even when Bangumi returns JSON', async () => {
    const client = createBangumiClient({
      fetch: vi.fn(async () => Response.json({ ok: true })),
      getAccessToken: async () => 'token',
      userAgent: 'tester/bangumi-watch-planner'
    });
    await expect(client.addSubjectToWishlist(123)).resolves.toBeUndefined();
    await expect(client.markEpisodesWatched(123, [1])).resolves.toBeUndefined();
  });

  it.each([200, 201, 204, 205])('accepts an empty HTTP %i write acknowledgement without resubmitting', async (status) => {
    const fetcher = vi.fn(async () => new Response(status === 200 ? '' : null, { status }));
    const client = createBangumiClient({ fetch: fetcher, getAccessToken: async () => 'token', userAgent: 'test', retryDelayMs: 0 });
    await expect(client.addSubjectToWatching(123)).resolves.toBeUndefined();
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it.each(['<html>gateway error</html>', '{"truncated":'])('rejects malformed write responses without retrying: %s', async (body) => {
    const fetcher = vi.fn(async () => new Response(body));
    const client = createBangumiClient({ fetch: fetcher, getAccessToken: async () => 'token', userAgent: 'test', writeMaxRetries: 0, retryDelayMs: 0 });
    await expect(client.markEpisodesWatched(123, [1])).rejects.toMatchObject({ kind: 'invalid-response' });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('leaves retries to the write queue while keeping read and search retries', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new DOMException('deadline', 'TimeoutError'))
      .mockResolvedValueOnce(new Response(''))
      .mockResolvedValueOnce(Response.json({ id: 1 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ data: [] }));
    const client = createBangumiClient({ fetch: fetcher, getAccessToken: async () => 'token', userAgent: 'test', writeMaxRetries: 0, retryDelayMs: 0 });
    await expect(client.markEpisodesWatched(123, [1])).rejects.toMatchObject({ statusCode: 503 });
    await expect(client.addSubjectToWatching(123)).rejects.toMatchObject({ kind: 'timeout' });
    await expect(client.getMe()).resolves.toMatchObject({ id: 1 });
    await expect(client.searchAnimeSubjects('test')).resolves.toEqual([]);
    expect(fetcher).toHaveBeenCalledTimes(6);
  });

  it('still renews a rejected token once with write retries disabled', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const getAccessToken = vi.fn().mockResolvedValueOnce('old').mockResolvedValueOnce('new');
    const client = createBangumiClient({ fetch: fetcher, getAccessToken, onUnauthorized: vi.fn(), userAgent: 'test', writeMaxRetries: 0 });
    await expect(client.setSubjectCollectionType(123, 3)).resolves.toBeUndefined();
    expect(fetcher.mock.calls.map(([, init]) => new Headers(init?.headers).get('Authorization'))).toEqual(['Bearer old', 'Bearer new']);
  });

  it('accepts null data only on empty subject collection pages', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ total: 0, data: null }))
      .mockResolvedValueOnce(Response.json({ total: 1, data: null }));
    const client = createBangumiClient({ fetch, getAccessToken: async () => 'token', userAgent: 'test' });
    await expect(client.getAnimeCollections('sai', 4, 50, 0)).resolves.toEqual({ total: 0, data: [] });
    await expect(client.getAnimeCollections('sai', 1, 50, 0)).rejects.toMatchObject({ kind: 'invalid-response' });
  });

  it('accepts omitted data only when the page explicitly states that nothing is collected', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ total: 0, limit: 0 }))
      .mockResolvedValueOnce(Response.json({ total: 0 }))
      .mockResolvedValueOnce(Response.json({ data: [] }));
    const client = createBangumiClient({ fetch, getAccessToken: async () => 'token', userAgent: 'test' });
    await expect(client.getAnimeCollections('sai', 1, 50, 0)).resolves.toMatchObject({ total: 0, data: [] });
    await expect(client.getSubjectEpisodes(501)).resolves.toEqual({ total: 0, data: [] });
    await expect(client.getAnimeCollections('sai', 1, 50, 0)).rejects.toMatchObject({ kind: 'invalid-response' });
  });

  it('only treats an HTTP 404 as a removed collection', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(null))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    const client = createBangumiClient({ fetch, getAccessToken: async () => 'token', userAgent: 'test' });
    await expect(client.getSubjectCollection!(501)).rejects.toMatchObject({ kind: 'invalid-response' });
    await expect(client.getSubjectCollection!(501)).rejects.toMatchObject({ kind: 'invalid-response' });
    await expect(client.getSubjectCollection!(501)).resolves.toBeNull();
  });

  it('rejects an empty episode page without a confirmed total', async () => {
    const client = createBangumiClient({
      fetch: async () => Response.json({ data: [] }), getAccessToken: async () => 'token', userAgent: 'test'
    });
    await expect(client.getSubjectEpisodes(501)).rejects.toMatchObject({ kind: 'invalid-response' });
  });

  it('normalizes Bangumi null data for an empty episode collection', async () => {
    const client = createBangumiClient({
      fetch: vi.fn(async () => Response.json({ total: 0, data: null })),
      getAccessToken: async () => 'token-1',
      userAgent: 'tester/bangumi-watch-planner',
      maxRetries: 0
    });

    await expect(client.getSubjectEpisodes(501)).resolves.toEqual({ total: 0, data: [] });
  });

  it('rejects null episode data when Bangumi reports existing episodes', async () => {
    const client = createBangumiClient({
      fetch: vi.fn(async () => Response.json({ total: 1, data: null })),
      getAccessToken: async () => 'token-1',
      userAgent: 'tester/bangumi-watch-planner',
      maxRetries: 0
    });

    await expect(client.getSubjectEpisodes(501)).rejects.toBeInstanceOf(BangumiApiError);
  });

  it('returns the concrete broadcast catalog from current and previous Yuc pages', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-17T12:00:00+08:00'));
    const getAccessToken = vi.fn(async () => 'token-1');
    const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
      if (url === 'https://unpkg.com/bangumi-data@0.3/dist/data.json') {
        return Response.json({
          items: [
            { title: '今期作品', titleTranslate: { 'zh-Hans': ['本季作品'] }, begin: '2026-07-04T12:00:00.000Z', sites: [{ site: 'bangumi', id: '101' }] },
            { title: '前期作品', titleTranslate: { 'zh-Hans': ['上季作品'] }, begin: '2026-04-04T12:00:00.000Z', sites: [{ site: 'bangumi', id: '202' }] }
          ]
        });
      }
      if (url === 'https://bgm.tv/index/99544') return new Response('');
      if (url === 'https://yuc.wiki/202610/') return new Response(null, { status: 404 });
      return new Response(url === 'https://yuc.wiki/202607/'
        ? yucSeason('本季作品', '今期作品', 'current.jpg', '7/4周六晚间')
        : yucSeason('上季作品', '前期作品', 'previous.jpg', '4/4周六晚间'));
    });
    const client = createBangumiClient({
      fetch,
      getAccessToken,
      userAgent: 'tester/bangumi-watch-planner'
    });

    expect(client.getBroadcastCatalog).toBeTypeOf('function');
    const catalog = await client.getBroadcastCatalog!();

    expect(catalog.seasonWindow).toMatchObject({
      currentSeasonKey: '2026Q3',
      previousSeasonKey: '2026Q2',
      anchorDate: '2026-07-04',
      overlapThrough: '2026-07-17'
    });
    expect([...catalog.seasonWindow.activeSubjectIds]).toEqual([101, 202]);
    expect(catalog.schedules.get(101)).toMatchObject({ airDate: '2026-07-04', airTime: '21:00' });
    expect(catalog.schedules.get(202)).toMatchObject({ airDate: '2026-04-04', airTime: '21:00' });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(expect.arrayContaining([
      'https://yuc.wiki/202607/',
      'https://yuc.wiki/202604/'
    ]));
    for (const [, init] of fetch.mock.calls) {
      expect(init).toEqual(expect.objectContaining({
        headers: expect.objectContaining({ 'User-Agent': 'tester/bangumi-watch-planner' })
      }));
    }
    expect(getAccessToken).not.toHaveBeenCalled();

    await client.getBroadcastCatalog!();
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it('loads one collection detail and treats a missing collection as removed', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (url) => String(url).endsWith('/456')
      ? Response.json({
          subject_id: 456,
          type: 5,
          ep_status: 3,
          updated_at: 1720000000,
          subject: { id: 456, name: 'Test Anime', eps: 12 }
        })
      : new Response('not found', { status: 404 }));
    const client = createBangumiClient({
      fetch,
      getAccessToken: async () => 'token-1',
      userAgent: 'tester/bangumi-watch-planner',
      maxRetries: 0
    });

    await expect(client.getSubjectCollection!(456)).resolves.toMatchObject({ subject_id: 456, type: 5 });
    await expect(client.getSubjectCollection!(999)).resolves.toBeNull();
  });

  it('fetches public calendar data without an access token', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-09T12:00:00+08:00'));
    const getAccessToken = vi.fn(async () => 'token-1');
    const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
      if (url !== 'https://api.bgm.tv/calendar') return Response.json({
        items: [
          {
            begin: '2026-07-09T14:30:00.000Z',
            broadcast: 'R/2026-07-09T14:30:00.000Z/P7D',
            sites: [{ site: 'bangumi', id: '456' }]
          }
        ]
      });
      return Response.json([
        {
          weekday: { en: 'Thu', cn: '星期四', ja: '木耀日', id: 4 },
          items: [
            {
              id: 456,
              url: 'http://bgm.tv/subject/456',
              type: 2,
              name: 'Calendar Anime',
              name_cn: '测试放送',
              air_date: '2026-07-09',
              air_weekday: 4,
              rating: { score: 7.2, total: 100 },
              rank: 1234,
              images: { common: 'cover.jpg' },
              collection: { doing: 321 }
            }
          ]
        }
      ]);
    });
    const client = createBangumiClient({
      fetch,
      getAccessToken,
      userAgent: 'tester/bangumi-watch-planner'
    });

    await expect(client.getCalendar()).resolves.toEqual([
      {
        weekday: { en: 'Thu', cn: '星期四', ja: '木耀日', id: 4 },
        items: [
          {
            id: 456,
            name: 'Calendar Anime',
            nameCn: '测试放送',
            url: 'https://bgm.tv/subject/456',
            airDate: '2026-07-09',
            firstAirDate: '2026-07-09',
            airTime: '22:30',
            airWeekday: 4,
            image: 'cover.jpg',
            ratingScore: 7.2,
            rank: 1234,
            collectionDoing: 321,
            scheduleSource: 'Bangumi Data',
            baseScheduleSource: null,
            isLocalOverride: false
          }
        ]
      }
    ]);
    expect(getAccessToken).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith(
      'https://api.bgm.tv/calendar',
      expect.objectContaining({
        headers: expect.not.objectContaining({ Authorization: expect.any(String) })
      })
    );
  });

  it('moves 30-hour index broadcasts to their Shanghai calendar day', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-18T12:00:00+08:00'));
    const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
      if (url === 'https://bgm.tv/index/99544') {
        return new Response(`
            <li id="item_501963"><div class="text">2026年7月12日星期日24:00 第3话以后</div></li>
            <li id="item_587109"><div class="text">2026年7月11日星期六26:00</div></li>
            <li id="item_602733"><div class="text">2026年7月4日星期六26:38</div></li>
            <li id="item_552533"><div class="text">2026年7月4日星期六23:30</div></li>
          `);
      }
      if (url !== 'https://api.bgm.tv/calendar') return Response.json({ items: [] });
      return Response.json([
        {
          weekday: { en: 'Sun', cn: '星期日', ja: '日耀日', id: 7 },
          items: [
            {
              id: 501963,
              url: 'http://bgm.tv/subject/501963',
              type: 2,
              name: 'Mushoku Tensei III',
              name_cn: '无职转生 第三季',
              air_date: '2026-07-12',
              air_weekday: 7,
              images: null
            }
          ]
        },
        {
          weekday: { en: 'Sat', cn: '星期六', ja: '土耀日', id: 6 },
          items: [
            {
              id: 587109,
              url: 'http://bgm.tv/subject/587109',
              type: 2,
              name: 'Kaori',
              name_cn: '花织即使是转生也想打架',
              air_date: '2026-07-18',
              air_weekday: 6,
              images: null
            },
            {
              id: 602733,
              url: 'http://bgm.tv/subject/602733',
              type: 2,
              name: 'Saijo',
              name_cn: '才女的侍从',
              air_date: '2026-07-18',
              air_weekday: 6,
              images: null
            },
            {
              id: 552533,
              url: 'http://bgm.tv/subject/552533',
              type: 2,
              name: 'Jaadugar',
              name_cn: '穹庐下的魔女',
              air_date: '2026-07-04',
              air_weekday: 6,
              images: null
            }
          ]
        },
        {
          weekday: { en: 'Mon', cn: '星期一', ja: '月耀日', id: 1 },
          items: []
        }
      ]);
    });
    const client = createBangumiClient({
      fetch,
      getAccessToken: async () => 'token-1',
      userAgent: 'tester/bangumi-watch-planner'
    });

    const calendar = await client.getCalendar();

    expect(calendar.find((day) => day.weekday.id === 1)?.items).toEqual([
      expect.objectContaining({
        id: 501963,
        airDate: '2026-07-20',
        airTime: '23:00'
      })
    ]);
    expect(calendar.find((day) => day.weekday.id === 7)?.items).toEqual([
      expect.objectContaining({
        id: 587109,
        airDate: '2026-07-19',
        airTime: '01:00'
      }),
      expect.objectContaining({
        id: 602733,
        airDate: '2026-07-19',
        airTime: '01:38'
      })
    ]);
    expect(calendar.find((day) => day.weekday.id === 6)?.items).toEqual([
      expect.objectContaining({
        id: 552533,
        airDate: '2026-07-18'
      })
    ]);
  });

  it.each([1, 3, 4] as const)('loads anime collection type %s with pagination', async (type) => {
    const fetch = vi.fn(async () => Response.json({
      total: 1,
      data: [{
        subject_id: 456,
        type,
        ep_status: 0,
        subject: { id: 456, name: 'Test Anime', date: '2026-07-01' }
      }]
    }));
    const client = createBangumiClient({
      fetch,
      getAccessToken: async () => 'token',
      userAgent: 'tester/bangumi-watch-planner'
    });

    const page = await client.getAnimeCollections('sai', type, 50, 100);

    expect(fetch).toHaveBeenCalledWith(
      `https://api.bgm.tv/v0/users/sai/collections?subject_type=2&type=${type}&limit=50&offset=100`,
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer token' }) })
    );
    expect(page.data[0]?.subject.date).toBe('2026-07-01');
  });

  it.each([2, 3, 4, 5] as const)('writes collection type %s with PATCH', async (type) => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    const client = createBangumiClient({
      fetch,
      getAccessToken: async () => 'token',
      userAgent: 'tester/bangumi-watch-planner'
    });

    await client.setSubjectCollectionType(456, type);

    expect(fetch).toHaveBeenCalledWith(
      'https://api.bgm.tv/v0/users/-/collections/456',
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ type }) })
    );
  });

  it('sends the expected watched episode patch request', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    const client = createBangumiClient({
      fetch,
      getAccessToken: async () => 'token-1',
      userAgent: 'tester/bangumi-watch-planner'
    });

    await client.markEpisodesWatched(123, [10, 11]);

    expect(fetch).toHaveBeenCalledWith(
      'https://api.bgm.tv/v0/users/-/collections/123/episodes',
      expect.objectContaining({
        method: 'PATCH',
        headers: expect.objectContaining({
          Authorization: 'Bearer token-1',
          'Content-Type': 'application/json',
          'User-Agent': 'tester/bangumi-watch-planner'
        }),
        body: JSON.stringify({ episode_id: [10, 11], type: 2 })
      })
    );
  });

  it('sends the expected unwatched episode patch request', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    const client = createBangumiClient({
      fetch,
      getAccessToken: async () => 'token-1',
      userAgent: 'tester/bangumi-watch-planner'
    });

    await client.markEpisodesUnwatched(123, [10]);

    expect(fetch).toHaveBeenCalledWith(
      'https://api.bgm.tv/v0/users/-/collections/123/episodes',
      expect.objectContaining({
        method: 'PATCH',
        headers: expect.objectContaining({
          Authorization: 'Bearer token-1',
          'Content-Type': 'application/json',
          'User-Agent': 'tester/bangumi-watch-planner'
        }),
        body: JSON.stringify({ episode_id: [10], type: 0 })
      })
    );
  });

  it('adds an anime subject to the watching collection', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    const client = createBangumiClient({
      fetch,
      getAccessToken: async () => 'token-1',
      userAgent: 'tester/bangumi-watch-planner'
    });

    await client.addSubjectToWatching(456);

    expect(fetch).toHaveBeenCalledWith(
      'https://api.bgm.tv/v0/users/-/collections/456',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ type: 3 })
      })
    );
  });

  it('adds an anime subject to the wishlist collection', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    const client = createBangumiClient({
      fetch,
      getAccessToken: async () => 'token-1',
      userAgent: 'tester/bangumi-watch-planner'
    });

    await client.addSubjectToWishlist(456);

    expect(fetch).toHaveBeenCalledWith(
      'https://api.bgm.tv/v0/users/-/collections/456',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ type: 1 })
      })
    );
  });

  it('looks up one animation on the fixed subject endpoint without touching collections', async () => {
    const fetch = vi.fn(async () => Response.json({
      id: 789, type: 2, name: 'Test Anime', name_cn: '测试动画', date: '2026-07-01', eps: 12,
      images: { medium: 'cover.jpg' }, url: 'https://untrusted.example', summary: 'not needed'
    }));
    const client = createBangumiClient({ fetch, getAccessToken: async () => 'token', userAgent: 'test' });
    await expect(client.getAnimeSubject!(789)).resolves.toEqual({
      id: 789, name: 'Test Anime', nameCn: '测试动画', airDate: '2026-07-01', eps: 12,
      image: 'cover.jpg', url: 'https://bgm.tv/subject/789'
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith('https://api.bgm.tv/v0/subjects/789', expect.any(Object));
  });

  it('uses a valid air date or a labelled premiere when the date field is empty without inventing days', async () => {
    const results = [
      { id: 1, date: null, air_date: '2027-01-04' },
      { id: 2, date: null, infobox: [{ key: '放送开始', value: '2027年1月5日' }] },
      { id: 3, date: '2027-02-29', infobox: [{ key: '放送结束', value: '2027年3月31日' }] },
      { id: 4, date: '2027-01-06', infobox: [{ key: '放送开始', value: '2027年1月5日' }] },
      { id: 5, date: null, infobox: [{ key: '播放开始', value: '2027年4月' }] },
      { id: 6, date: '2027-00-00' }
    ].map(row => ({ ...row, type: 2, name: '新番' }));
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ data: results }))
      .mockResolvedValueOnce(Response.json(results[1]));
    const client = createBangumiClient({ fetch, getAccessToken: async () => 'token', userAgent: 'test' });
    expect((await client.searchAnimeSubjects('新番')).map(hit => hit.airDate))
      .toEqual(['2027-01-04', '2027-01-05', '', '2027-01-06', '2027-04', '2027']);
    expect((await client.getAnimeSubject!(2)).airDate).toBe('2027-01-05');
  });

  it('accepts the null date from /v0/subjects/523664 and revalidates on each lookup', async () => {
    const subject = {
      id: 523664, type: 2, name: 'ゆるキャン△ SEASON４', name_cn: '摇曳露营△ 第四季', date: null, eps: 0,
      images: { common: 'https://lain.bgm.tv/r/400/pic/cover/l/d8/f3/523664_NUNO0.jpg' }
    };
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ data: [subject] }))
      .mockResolvedValueOnce(Response.json(subject))
      .mockResolvedValueOnce(Response.json({ ...subject, type: 1 }));
    const client = createBangumiClient({ fetch, getAccessToken: async () => 'token', userAgent: 'test' });
    const [hit] = await client.searchAnimeSubjects('摇曳露营');
    expect(hit).toMatchObject({ id: 523664, nameCn: subject.name_cn, image: subject.images.common, airDate: '', eps: 0 });
    await expect(client.getAnimeSubject!(523664)).resolves.toEqual(hit);
    await expect(client.getAnimeSubject!(523664)).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('动画') });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('falls back on missing and nullable display fields without coercing identity fields', async () => {
    const base = { id: 718694, type: 2, name: 'スピリットサークル' };
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ ...base, name_cn: null, eps: null, images: { common: null, medium: ' ', small: 'cover.jpg' } }))
      .mockResolvedValueOnce(Response.json({ ...base, images: null }));
    const client = createBangumiClient({ fetch, getAccessToken: async () => 'token', userAgent: 'test' });
    await expect(client.getAnimeSubject!(base.id)).resolves.toMatchObject({ name: base.name, nameCn: '', airDate: '', eps: 0, image: 'cover.jpg' });
    await expect(client.getAnimeSubject!(base.id)).resolves.toMatchObject({ name: base.name, image: null });
    for (const [field, value] of [['id', '718694'], ['type', '2'], ['name', null], ['date', {}], ['images.common', ['bad']]]) {
      const patch = field === 'images.common' ? { images: { common: value } } : { [String(field)]: value };
      fetch.mockResolvedValueOnce(Response.json({ ...base, ...patch }));
      const result = client.getAnimeSubject!(base.id);
      await expect(result).rejects.toMatchObject({ statusCode: 502, expose: true, message: expect.stringContaining(String(field)) });
      await expect(result).rejects.toThrow('#718694');
    }
  });

  it('rejects invalid subject IDs without a request', async () => {
    const fetch = vi.fn();
    const client = createBangumiClient({ fetch, getAccessToken: async () => 'token', userAgent: 'test' });
    for (const id of [-1, 0, 0.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(client.getAnimeSubject!(id)).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('编号') });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects non-anime and malformed or unrelated subject responses', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ id: 789, type: 1, name: '漫画' }))
      .mockResolvedValueOnce(Response.json({ id: 790, type: 2, name: '同名作品' }))
      .mockResolvedValueOnce(Response.json({ id: 789, type: 2, name: ' ' }))
      .mockResolvedValueOnce(Response.json({ id: 789, type: 2, name: '作品', name_cn: {} }));
    const client = createBangumiClient({ fetch, getAccessToken: async () => 'token', userAgent: 'test' });
    await expect(client.getAnimeSubject!(789)).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('动画') });
    for (const detail of ['#790', 'name', 'name_cn']) {
      await expect(client.getAnimeSubject!(789)).rejects.toMatchObject({ statusCode: 502, expose: true, message: expect.stringContaining(detail) });
    }
  });

  it('shows safe subject errors for missing entries, upstream errors and timeouts', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response('secret', { status: 404 }))
      .mockRejectedValueOnce(new TypeError('secret'))
      .mockRejectedValueOnce(new DOMException('secret', 'TimeoutError'));
    const client = createBangumiClient({ fetch, getAccessToken: async () => 'token', userAgent: 'test', maxRetries: 0 });
    for (const [statusCode, keyword] of [[404, '找不到'], [502, '连接'], [504, '超时']] as const) {
      const result = client.getAnimeSubject!(789);
      await expect(result).rejects.toMatchObject({ statusCode, expose: true, message: expect.stringContaining(keyword) });
      await expect(result).rejects.not.toThrow('secret');
    }
  });

  it.each([[401, '授权'], [403, '权限'], [429, '频繁'], [503, '503'], [200, 'JSON']] as const)(
    'identifies lookup and search failures safely for upstream HTTP %i', async (status, reason) => {
      const fetch = vi.fn(async () => new Response('secret', { status }));
      const client = createBangumiClient({ fetch, getAccessToken: async () => 'token', userAgent: 'test', maxRetries: 0 });
      for (const request of [() => client.getAnimeSubject!(789), () => client.searchAnimeSubjects('secret')]) {
        const result = request();
        await expect(result).rejects.toMatchObject({ expose: true, message: expect.stringContaining(reason) });
        await expect(result).rejects.not.toThrow('secret');
      }
    });

  it('distinguishes token failures from a missing subject and rejects malformed search data', async () => {
    const getAccessToken = vi.fn(async () => 'token')
      .mockRejectedValueOnce(Object.assign(new Error('sensitive'), { statusCode: 401, expose: true }));
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ data: null, total: 0 }))
      .mockResolvedValueOnce(Response.json({ data: null, total: 1 }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: 1, type: 2, name: {} }] }));
    const client = createBangumiClient({ fetch, getAccessToken, userAgent: 'test' });
    await expect(client.getAnimeSubject!(789)).rejects.toMatchObject({ statusCode: 401, message: expect.stringContaining('授权') });
    await expect(client.searchAnimeSubjects('test')).resolves.toEqual([]);
    await expect(client.searchAnimeSubjects('test')).rejects.toThrow('data');
    await expect(client.searchAnimeSubjects('test')).rejects.toThrow('data.0.name');
  });

  it('keeps valid anime in a mixed search page without accepting invalid or non-anime hits', async () => {
    const fetch = vi.fn(async () => Response.json({ data: [
      { id: 1, type: 2, name: null }, { id: 2, type: 1, name: '漫画' }, { id: 3, type: 2, name: '动画', date: null }
    ] }));
    const client = createBangumiClient({ fetch, getAccessToken: async () => 'token', userAgent: 'test' });
    expect((await client.searchAnimeSubjects('test')).map(result => result.id)).toEqual([3]);
  });

  it('returns each valid search ID once in upstream order', async () => {
    const hit = { id: 3, type: 2, name: '动画' };
    const fetch = vi.fn(async () => Response.json({ data: [
      { ...hit, type: 1 }, hit, { ...hit, id: 2 }, { ...hit, name: '别名' }
    ] }));
    const client = createBangumiClient({ fetch, getAccessToken: async () => 'token', userAgent: 'test' });
    expect((await client.searchAnimeSubjects('test')).map(({ id, name }) => [id, name])).toEqual([[3, '动画'], [2, '动画']]);
  });

  it('searches only anime subjects', async () => {
    const fetch = vi.fn(async () => Response.json({
      total: 1,
      data: [
        {
          id: 789,
          type: 2,
          name: 'Test Anime',
          name_cn: '测试动画',
          date: '2026-07-01',
          eps: 12,
          images: { common: 'cover.jpg' }
        }
      ]
    }));
    const client = createBangumiClient({
      fetch,
      getAccessToken: async () => 'token-1',
      userAgent: 'tester/bangumi-watch-planner'
    });

    const results = await client.searchAnimeSubjects('测试');

    expect(fetch).toHaveBeenCalledWith(
      'https://api.bgm.tv/v0/search/subjects?limit=8&offset=0',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ keyword: '测试', sort: 'match', filter: { type: [2] } })
      })
    );
    expect(results).toEqual([
      {
        id: 789,
        name: 'Test Anime',
        nameCn: '测试动画',
        airDate: '2026-07-01',
        eps: 12,
        image: 'cover.jpg',
        url: 'https://bgm.tv/subject/789'
      }
    ]);
  });

  it('retries transient network failures before surfacing a Bangumi error', async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const client = createBangumiClient({
      fetch,
      getAccessToken: async () => 'token-1',
      userAgent: 'tester/bangumi-watch-planner',
      retryDelayMs: 0
    });

    await client.markEpisodesWatched(123, [10]);

    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
