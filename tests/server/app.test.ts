import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createQbRssClient, createRssDownloads } from '../../src/server/rss-downloads.js';
import { buildApp } from '../../src/server/app.js';
import type { AnimeSearchResult, DashboardService, OAuthManager, SubjectRow, SyncStatus } from '../../src/server/types.js';

describe('HTTP API', () => {
  it('keeps the startup build identity even when the installation is replaced in place', async () => {
    const staticRoot = mkdtempSync(join(tmpdir(), 'planner-client-'));
    const page = '<meta name="bwp-build" content="' + 'a'.repeat(64) + '">';
    writeFileSync(join(staticRoot, 'index.html'), page);
    const markEpisodeWatched = vi.fn();
    const app = testApp({ markEpisodeWatched }, { staticRoot });
    try {
      const change = { method: 'POST' as const, url: '/api/episodes/1/watched' };
      const headers = { cookie: 'bwp_token=test-token', 'x-bwp-build': 'b'.repeat(64) };
      expect((await app.inject({ ...change, headers })).statusCode).toBe(409);
      const oldTab = { origin: 'http://localhost', cookie: headers.cookie };
      expect((await app.inject({ ...change, headers: oldTab })).statusCode).toBe(409);
      expect(markEpisodeWatched).not.toHaveBeenCalled();
      headers['x-bwp-build'] = 'a'.repeat(64);
      expect((await app.inject({ ...change, headers })).statusCode).toBe(204);
      expect(markEpisodeWatched).toHaveBeenCalledExactlyOnceWith(1);
      const apiClient = { origin: 'http://localhost', 'x-bwp-token': 'test-token' };
      expect((await app.inject({ ...change, headers: apiClient })).statusCode).toBe(204);
      writeFileSync(join(staticRoot, 'index.html'), 'replacement');
      const response = await app.inject('/api/auth/status');
      expect(response.headers['x-bwp-client']).toBe(createHash('sha256').update(page).digest('hex'));
      expect(response.json().buildId).toBe('a'.repeat(64));
      for (const url of ['/', '/index.html', '/today']) {
        const stale = await app.inject(url);
        expect(stale.statusCode).toBe(503);
        expect(stale.body).toContain('重新启动');
        expect(stale.headers['cache-control']).toBe('no-store');
      }
      writeFileSync(join(staticRoot, 'index.html'), page);
      expect((await app.inject('/')).body).toBe(page);
    } finally {
      await app.close();
      rmSync(staticRoot, { recursive: true, force: true });
    }
  });

  it('limits all account changes to management devices while sharing viewing progress', async () => {
    const auth = {
      createAuthorizationUrl: vi.fn(async () => new URL('https://example.invalid/auth')),
      handleCallback: vi.fn(), setPersonalAccessToken: vi.fn(),
      getAuthStatus: vi.fn(async () => ({ authenticated: true, username: 'shared', nickname: null,
        lastSyncAt: null, callbackUrl: 'https://example.invalid/auth/callback', oauthClientId: 'private' }))
    };
    const saveOAuthConfig = vi.fn();
    const markEpisodeWatched = vi.fn();
    const markEpisodeUnwatched = vi.fn();
    const startSync = vi.fn();
    const app = testApp({ markEpisodeWatched, markEpisodeUnwatched, startSync }, { auth, settings: { saveOAuthConfig } });
    const guest = { remoteAddress: '100.64.0.2', headers: { 'x-forwarded-for': '127.0.0.1', cookie: 'bwp_token=test-token' } };
    const response = await app.inject({ ...guest, url: '/api/auth/status' });
    expect(response.json()).toMatchObject({ authenticated: true, canManageAccount: false, username: 'shared' });
    expect(response.json()).not.toHaveProperty('oauthClientId');
    expect(response.json()).not.toHaveProperty('callbackUrl');
    expect(response.headers['cache-control']).toContain('no-store');
    for (const url of ['/auth/login', '/auth/callback?code=sample&state=state']) {
      expect((await app.inject({ ...guest, url })).statusCode).toBe(403);
    }
    for (const [url, payload] of [
      ['/api/settings/token', { accessToken: 'test-only' }],
      ['/api/settings/oauth', { clientId: 'example', clientSecret: 'fake' }]
    ] as const) {
      expect((await app.inject({ ...guest, method: 'POST', url, payload })).statusCode).toBe(403);
    }
    for (const change of [auth.createAuthorizationUrl, auth.handleCallback, auth.setPersonalAccessToken, saveOAuthConfig, startSync]) {
      expect(change).not.toHaveBeenCalled();
    }
    for (const action of ['watched', 'unwatched']) {
      expect((await app.inject({ ...guest, method: 'POST', url: `/api/episodes/7/${action}` })).statusCode).toBe(204);
    }
    expect(markEpisodeWatched).toHaveBeenCalledWith(7);
    expect(markEpisodeUnwatched).toHaveBeenCalledWith(7);
    await app.close();
  });

  it('uses the explicit manager list with no downloader configured and still requires a session', async () => {
    const setPersonalAccessToken = vi.fn();
    const app = testApp({}, { auth: { setPersonalAccessToken }, managementClients: ['100.64.0.1'] });
    const change = { method: 'POST' as const, url: '/api/settings/token', payload: { accessToken: 'test-only' } };
    const headers = { 'x-bwp-token': 'test-token' };
    expect((await app.inject({ ...change, headers })).statusCode).toBe(403);
    const remoteAddress = '::ffff:100.64.0.1';
    expect((await app.inject({ ...change, remoteAddress })).statusCode).toBe(403);
    expect((await app.inject({ ...change, headers, remoteAddress })).statusCode).toBe(204);
    expect(setPersonalAccessToken).toHaveBeenCalledExactlyOnceWith('test-only');
    await app.close();
  });

  it('validates a personal token and starts background sync without returning credentials', async () => {
    const setPersonalAccessToken = vi.fn(async () => undefined);
    const startSync = vi.fn();
    const app = testApp({ startSync }, { auth: { setPersonalAccessToken }, apiToken: 'local-token' });
    const denied = await app.inject({ method: 'POST', url: '/api/settings/token', payload: { accessToken: 'personal-secret' } });
    expect(denied.statusCode).toBe(403);
    expect(setPersonalAccessToken).not.toHaveBeenCalled();
    const response = await app.inject({ method: 'POST', url: '/api/settings/token', headers: { 'x-bwp-token': 'local-token' }, payload: { accessToken: 'personal-secret' } });
    expect(response.statusCode).toBe(204);
    expect(response.body).toBe('');
    expect(setPersonalAccessToken).toHaveBeenCalledWith('personal-secret');
    expect(startSync).toHaveBeenCalledExactlyOnceWith('full');
    await app.close();
  });

  it('rejects malformed personal token payloads before calling authentication', async () => {
    const setPersonalAccessToken = vi.fn();
    const app = testApp({}, { auth: { setPersonalAccessToken }, apiToken: null });
    for (const payload of [{}, { accessToken: '' }, { accessToken: 123 }, { accessToken: 'a'.repeat(2049) }]) {
      const response = await app.inject({ method: 'POST', url: '/api/settings/token', payload });
      expect(response.statusCode).toBe(400);
    }
    expect(setPersonalAccessToken).not.toHaveBeenCalled();
    await app.close();
  });

  it('keeps the full backlog as default and bounds the Today selection without mixing caches', async () => {
    const getBacklog = vi.fn<DashboardService['getBacklog']>().mockResolvedValue({
      today: '2026-07-19', todayTasks: [], futureDays: [], active: [], held: [], completed: [], estimatedCompletionDate: null
    });
    const getTodayBacklog = vi.fn(async () => ({ active: [], completed: [], recent: [] }));
    const app = testApp({ getBacklog, getTodayBacklog });
    try {
      const url = '/api/backlog';
      const full = await app.inject(url);
      const headers = { 'x-bwp-view': 'today' };
      const today = await app.inject({ url, headers });
      for (const response of [full, today]) {
        expect(response.statusCode).toBe(200);
        expect(response.headers.vary?.toString().toLowerCase()).toContain('x-bwp-view');
        expect(response.headers.vary?.toString().toLowerCase()).toContain('x-bwp-keep');
      }
      expect(getBacklog).toHaveBeenCalledExactlyOnceWith();
      expect(getTodayBacklog).toHaveBeenCalledExactlyOnceWith([]);
      await app.inject({ url, headers: { ...headers, 'x-bwp-keep': '7,2,5,4' } });
      expect(getTodayBacklog).toHaveBeenLastCalledWith([7, 2, 5, 4]);
      for (const keep of ['1,2,3,4,5', '0', '9007199254740992', '3.5', '1,,2']) {
        expect((await app.inject({ url, headers: { ...headers, 'x-bwp-keep': keep } })).statusCode).toBe(400);
      }
      expect(getTodayBacklog).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });

  it('returns auth status and dashboard data', async () => {
    const getAuthStatus = vi.fn(async () => ({
      authenticated: true,
      username: 'sai',
      nickname: 'Sai',
      lastSyncAt: '2026-07-08T20:00:00+08:00'
    }));
    const getDashboard = vi.fn(async () => ({
      pendingEpisodes: [],
      subjects: [],
      lastSyncAt: '2026-07-08T20:00:00+08:00',
      lastError: null
    }));
    const app = testApp({ getDashboard }, { auth: { getAuthStatus } });

    const authResponse = await app.inject({ method: 'GET', url: '/api/auth/status' });
    const dashboardResponse = await app.inject({ method: 'GET', url: '/api/dashboard' });

    expect(authResponse.json()).toEqual({
      canManageAccount: true,
      authenticated: true,
      username: 'sai',
      nickname: 'Sai',
      lastSyncAt: '2026-07-08T20:00:00+08:00'
    });
    expect(authResponse.headers['set-cookie']).toContain('bwp_token=test-token');
    expect(authResponse.headers['set-cookie']).toContain('HttpOnly');
    expect(authResponse.headers['set-cookie']).toContain('SameSite=Strict');
    expect(authResponse.headers['x-bwp-app']).toBe('bangumi-watch-planner');
    expect(dashboardResponse.json()).toEqual({
      pendingEpisodes: [],
      subjects: [],
      lastSyncAt: '2026-07-08T20:00:00+08:00',
      lastError: null
    });

    await app.close();
  });

  it('does not expose internal server errors to the browser', async () => {
    const app = testApp({
      getDashboard: vi.fn(async () => {
        throw new Error('database details must stay private');
      })
    });

    const response = await app.inject({ method: 'GET', url: '/api/dashboard' });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: '服务器处理失败，请稍后重试' });
    expect(response.body).not.toContain('database details');
    expect(response.body).not.toContain('Internal server error');
    await app.close();
  });

  it('returns one subject episode grid on demand', async () => {
    const episodes = [{
      id: 11,
      subjectId: 7,
      subjectName: 'Test Anime',
      subjectNameCn: '测试番剧',
      subjectUrl: 'https://bgm.tv/subject/7',
      episodeType: 0,
      sort: 1,
      ep: 1,
      name: 'first',
      nameCn: '第一集',
      airdate: '2026-07-01',
      airTime: '20:00',
      collectionType: 0,
      dismissedAt: null,
      snoozedUntil: null
    }];
    const getSubjectEpisodes = vi.fn(async () => episodes);
    const app = testApp({ getSubjectEpisodes });

    const response = await app.inject({ method: 'GET', url: '/api/subjects/7/episodes' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ episodes });
    expect(getSubjectEpisodes).toHaveBeenCalledWith(7);
    await app.close();
  });

  it('returns Bangumi calendar data', async () => {
    const calendar = [
      {
        weekday: { en: 'Thu', cn: '星期四', ja: '木耀日', id: 4 },
        items: [
          {
            id: 456,
            name: 'Calendar Anime',
            nameCn: '测试放送',
            url: 'https://bgm.tv/subject/456',
            airDate: '2026-07-09',
            airTime: '21:00',
            airWeekday: 4,
            image: null,
            ratingScore: 7.2,
            rank: 1234,
            collectionDoing: 321
          }
        ]
      }
    ];
    const getCalendar = vi.fn(async () => structuredClone(calendar));
    const app = testApp({ getCalendar });

    const response = await app.inject({ method: 'GET', url: '/api/calendar' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(calendar);
    expect(getCalendar).toHaveBeenCalled();

    await app.close();
  });

  it('validates, saves, and removes a local broadcast correction', async () => {
    const saveBroadcastOverride = vi.fn(async () => undefined);
    const deleteBroadcastOverride = vi.fn(async () => undefined);
    const app = testApp({ saveBroadcastOverride, deleteBroadcastOverride });
    const headers = { 'x-bwp-token': 'test-token', 'content-type': 'application/json' };

    for (const invalid of [
      { airDate: '2026-02-30' }, { airDate: 123 }, { airTime: '25:00' }, { airTime: ['01:30'] }, { dateShiftDays: 1.5 }
    ]) {
      const response = await app.inject({
        method: 'PUT', url: '/api/broadcast-overrides/456', headers,
        payload: { airDate: '2026-07-19', airTime: '01:30', dateShiftDays: 1, ...invalid }
      });
      expect(response.statusCode).toBe(400);
    }
    expect(saveBroadcastOverride).not.toHaveBeenCalled();
    const saved = await app.inject({
      method: 'PUT',
      url: '/api/broadcast-overrides/456',
      headers,
      payload: { airDate: '2026-07-19', airTime: '01:30', dateShiftDays: 1 }
    });
    const removed = await app.inject({
      method: 'DELETE',
      url: '/api/broadcast-overrides/456',
      headers: { 'x-bwp-token': 'test-token' }
    });

    expect(saved.statusCode).toBe(204);
    expect(removed.statusCode).toBe(204);
    expect(saveBroadcastOverride).toHaveBeenCalledWith({
      subjectId: 456,
      airDate: '2026-07-19',
      airTime: '01:30',
      dateShiftDays: 1
    });
    expect(deleteBroadcastOverride).toHaveBeenCalledWith(456);
    await app.close();
  });

  it('accepts a weekday and Shanghai time alone and rejects mixed or invalid corrections', async () => {
    const saveBroadcastOverride = vi.fn();
    const app = testApp({ saveBroadcastOverride });
    const put = (payload: Record<string, unknown>) => app.inject({
      method: 'PUT', url: '/api/broadcast-overrides/456',
      headers: { 'x-bwp-token': 'test-token' }, payload
    });
    for (const invalid of [
      ...[0, 8, 1.5, '1', null, true].map(airWeekday => ({ airWeekday })),
      { airTime: '24:00' }, { airTime: '' }, { airDate: '2026-07-19' }, { dateShiftDays: 0 }
    ]) {
      expect((await put({ airWeekday: 1, airTime: '00:30', ...invalid })).statusCode).toBe(400);
    }
    expect(saveBroadcastOverride).not.toHaveBeenCalled();
    for (const airWeekday of [1, 7]) {
      expect((await put({ airWeekday, airTime: '00:30' })).statusCode).toBe(204);
      expect(saveBroadcastOverride).toHaveBeenLastCalledWith({ subjectId: 456, airWeekday, airTime: '00:30' });
    }
    await app.close();
  });

  it('marks one episode watched through the dashboard service', async () => {
    const markEpisodeWatched = vi.fn(async () => undefined);
    const app = testApp({ markEpisodeWatched });

    const response = await app.inject({
      method: 'POST',
      url: '/api/episodes/42/watched',
      headers: { 'x-bwp-token': 'test-token' }
    });

    expect(response.statusCode).toBe(204);
    expect(markEpisodeWatched).toHaveBeenCalledWith(42);

    await app.close();
  });

  it('marks one episode unwatched through the dashboard service', async () => {
    const markEpisodeUnwatched = vi.fn(async () => undefined);
    const app = testApp({ markEpisodeUnwatched });

    const response = await app.inject({
      method: 'POST',
      url: '/api/episodes/42/unwatched',
      headers: { 'x-bwp-token': 'test-token' }
    });

    expect(response.statusCode).toBe(204);
    expect(markEpisodeUnwatched).toHaveBeenCalledWith(42);

    await app.close();
  });

  it('snoozes one seasonal reminder until tomorrow', async () => {
    const snoozeEpisodeUntilTomorrow = vi.fn(async () => undefined);
    const app = testApp({ snoozeEpisodeUntilTomorrow });

    const response = await app.inject({
      method: 'POST',
      url: '/api/reminders/42/tomorrow',
      headers: { 'x-bwp-token': 'test-token' }
    });

    expect(response.statusCode).toBe(204);
    expect(snoozeEpisodeUntilTomorrow).toHaveBeenCalledWith(42);

    await app.close();
  });

  it('marks all episodes through a selected episode', async () => {
    const markSubjectEpisodesWatchedThrough = vi.fn(async () => [40, 42]);
    const app = testApp({ markSubjectEpisodesWatchedThrough });

    const response = await app.inject({
      method: 'POST',
      url: '/api/subjects/7/watched-through',
      headers: { 'x-bwp-token': 'test-token' },
      payload: { episodeId: 42 }
    });

    expect(response.statusCode).toBe(204);
    expect(markSubjectEpisodesWatchedThrough).toHaveBeenCalledWith(7, 42);

    const details = await app.inject({
      method: 'POST',
      url: '/api/subjects/7/watched-through',
      headers: { 'x-bwp-token': 'test-token' },
      payload: { episodeId: 42, includeChanges: true }
    });
    expect(details.statusCode).toBe(200);
    expect(details.json()).toEqual({ episodeIds: [40, 42] });

    await app.close();
  });

  it('accepts only non-empty positive integer lists for batch undo', async () => {
    const markSubjectEpisodesUnwatched = vi.fn();
    const app = testApp({ markSubjectEpisodesUnwatched });
    const undo = (episodeIds: unknown) => app.inject({
      method: 'POST', url: '/api/subjects/7/unwatched',
      headers: { 'x-bwp-token': 'test-token' }, payload: { episodeIds }
    });
    for (const invalid of [[], [42, 0], [-1], [1.2], ['42'], null, 42]) {
      expect((await undo(invalid)).statusCode).toBe(400);
    }
    expect(markSubjectEpisodesUnwatched).not.toHaveBeenCalled();
    expect((await undo([40, 42])).statusCode).toBe(204);
    expect(markSubjectEpisodesUnwatched).toHaveBeenCalledExactlyOnceWith(7, [40, 42]);

    await app.close();
  });

  it('adds an anime subject to the watching collection', async () => {
    const addSubjectToWatching = vi.fn(async () => runningSyncStatus());
    const app = testApp({ addSubjectToWatching });

    const response = await app.inject({
      method: 'POST',
      url: '/api/subjects/456/watching',
      headers: { 'x-bwp-token': 'test-token' }
    });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual(expect.objectContaining({ state: 'running' }));
    expect(addSubjectToWatching).toHaveBeenCalledWith(456);

    await app.close();
  });

  it('adds an anime subject to the wishlist collection', async () => {
    const addSubjectToWishlist = vi.fn(async () => runningSyncStatus());
    const app = testApp({ addSubjectToWishlist });

    const response = await app.inject({
      method: 'POST',
      url: '/api/subjects/456/wishlist',
      headers: { 'x-bwp-token': 'test-token' }
    });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual(expect.objectContaining({ state: 'running' }));
    expect(addSubjectToWishlist).toHaveBeenCalledWith(456);

    await app.close();
  });

  it('searches anime subjects by keyword', async () => {
    const results: AnimeSearchResult[] = [
      {
        id: 456,
        name: 'Test Anime',
        nameCn: '测试动画',
        airDate: '2026-07-01',
        eps: 12,
        image: null,
        url: 'https://bgm.tv/subject/456',
        collectionType: null,
        watchAction: 'add',
        watchActionLabel: '加入补番',
        wishlistAction: 'add',
        wishlistActionLabel: '加入想看'
      }
    ];
    const searchAnimeSubjects = vi.fn(async () => structuredClone(results));
    const app = testApp({ searchAnimeSubjects });

    const response = await app.inject({ method: 'GET', url: '/api/search/anime?q=%E6%B5%8B%E8%AF%95' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ results });
    expect(searchAnimeSubjects).toHaveBeenCalledWith('测试');

    await app.close();
  });

  it('saves Bangumi OAuth config through a protected local API', async () => {
    const saveOAuthConfig = vi.fn(async () => undefined);
    const app = testApp({}, { settings: { saveOAuthConfig }, apiToken: 'secret-token' });

    const response = await app.inject({
      method: 'POST',
      url: '/api/settings/oauth',
      headers: { 'x-bwp-token': 'secret-token' },
      payload: { clientId: 'client-id', clientSecret: 'client-secret' }
    });

    expect(response.statusCode).toBe(204);
    expect(saveOAuthConfig).toHaveBeenCalledWith({ clientId: 'client-id', clientSecret: 'client-secret' });

    await app.close();
  });

  it('redirects after OAuth callback and starts sync in the background', async () => {
    const handleCallback = vi.fn(async () => undefined);
    const afterOAuthUserLoaded = vi.fn(async () => undefined);
    const syncNow = vi.fn();
    const startSync = vi.fn(runningSyncStatus);
    const app = testApp({ syncNow, startSync }, {
      auth: { handleCallback },
      apiToken: 'secret-token',
      afterOAuthUserLoaded
    });

    const response = await app.inject({ method: 'GET', url: '/auth/callback?code=code-1&state=state-1' });

    expect(response.statusCode).toBe(302);
    expect(handleCallback).toHaveBeenCalledWith('code-1', 'state-1');
    expect(afterOAuthUserLoaded).toHaveBeenCalled();
    expect(startSync).toHaveBeenCalledOnce();
    expect(syncNow).not.toHaveBeenCalled();

    await app.close();
  });

  it('explains a rejected OAuth scope without treating it as a missing code', async () => {
    const handleCallback = vi.fn();
    const app = testApp({}, { auth: { handleCallback }, apiToken: null });

    const response = await app.inject({
      method: 'GET',
      url: '/auth/callback?error=invalid_scope&error_description=An+unsupported+scope+was+requested&state=state-1'
    });

    expect(response.statusCode).toBe(400);
    expect(response.body).toContain('不支持的权限');
    expect(response.body).toContain('重新登录');
    expect(handleCallback).not.toHaveBeenCalled();

    await app.close();
  });

  it('returns to the app when an OAuth callback is opened without parameters', async () => {
    const app = testApp({}, { apiToken: null });

    const response = await app.inject({ method: 'GET', url: '/auth/callback' });

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe('/');

    await app.close();
  });

  it('returns an already authenticated user home after a stale OAuth callback', async () => {
    const startSync = vi.fn();
    const app = testApp({ startSync }, {
      apiToken: null,
      auth: {
        handleCallback: vi.fn(async () => {
          throw Object.assign(new Error('Bangumi 登录链接已失效，请重新登录'), {
            statusCode: 400,
            expose: true
          });
        }),
        getAuthStatus: vi.fn(async () => ({
          authenticated: true,
          username: 'sai',
          nickname: 'Sai',
          lastSyncAt: null
        }))
      }
    });

    const response = await app.inject({ method: 'GET', url: '/auth/callback?code=old-code&state=old-state' });

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe('/');
    expect(startSync).not.toHaveBeenCalled();

    await app.close();
  });

  it('rejects state-changing API requests without the local API token', async () => {
    const app = testApp({}, { apiToken: 'secret-token' });

    const response = await app.inject({ method: 'POST', url: '/api/sync' });

    expect(response.statusCode).toBe(403);

    await app.close();
  });

  it('starts manual sync without waiting and exposes its status', async () => {
    const runningStatus = { ...runningSyncStatus(), totalSubjects: 3 };
    const startSync = vi.fn(() => runningStatus);
    const getSyncStatus = vi.fn(() => runningStatus);
    const app = testApp({ startSync, getSyncStatus }, { apiToken: 'secret-token' });

    const response = await app.inject({
      method: 'POST',
      url: '/api/sync',
      headers: { cookie: 'bwp_token=secret-token' }
    });
    const statusResponse = await app.inject({ method: 'GET', url: '/api/sync/status' });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual(runningStatus);
    expect(statusResponse.statusCode).toBe(200);
    expect(statusResponse.json()).toEqual(runningStatus);
    expect(startSync).toHaveBeenCalledOnce();
    expect(getSyncStatus).toHaveBeenCalledOnce();

    await app.close();
  });

  it('starts a full calibration and retries a failed durable operation', async () => {
    const idleStatus = {
      state: 'idle' as const,
      startedAt: null,
      completedAt: null,
      error: null,
      processedSubjects: 0,
      totalSubjects: 0,
      result: null
    };
    const startSync = vi.fn(() => idleStatus);
    const retryOperation = vi.fn(async () => undefined);
    const app = testApp({ startSync, retryOperation });
    const headers = { cookie: 'bwp_token=test-token' };

    const calibration = await app.inject({ method: 'POST', url: '/api/sync/full', headers });
    const retry = await app.inject({ method: 'POST', url: '/api/operations/7/retry', headers });

    expect(calibration.statusCode).toBe(202);
    expect(retry.statusCode).toBe(202);
    expect(retry.json()).toEqual({ queued: true });
    expect(startSync).toHaveBeenCalledWith('full');
    expect(retryOperation).toHaveBeenCalledWith(7);
    await app.close();
  });

  it('dismisses a failed operation through the authenticated API', async () => {
    const dismissFailedOperation = vi.fn(async () => undefined);
    const app = testApp({ dismissFailedOperation });
    const denied = await app.inject({ method: 'DELETE', url: '/api/operations/7' });
    const accepted = await app.inject({ method: 'DELETE', url: '/api/operations/7', headers: { cookie: 'bwp_token=test-token' } });

    expect(denied.statusCode).toBe(403);
    expect(accepted.statusCode).toBe(204);
    expect(dismissFailedOperation).toHaveBeenCalledOnce();
    expect(dismissFailedOperation).toHaveBeenCalledWith(7);
    await app.close();
  });

  it('requires the local session cookie before opening the event stream', async () => {
    const subscribe = vi.fn();
    const app = testApp({ subscribe });

    const response = await app.inject({ method: 'GET', url: '/api/events' });

    expect(response.statusCode).toBe(403);
    expect(subscribe).not.toHaveBeenCalled();
    await app.close();
  });

  it('exposes a failed background sync through the status endpoint', async () => {
    const getSyncStatus = vi.fn((): SyncStatus => ({
      ...runningSyncStatus(),
      state: 'error',
      completedAt: '2026-07-30T12:00:05.000Z',
      error: 'Bangumi 同步暂时失败，请稍后再试'
    }));
    const app = testApp({ getSyncStatus }, { apiToken: 'secret-token' });

    const response = await app.inject({
      method: 'GET',
      url: '/api/sync/status'
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      state: 'error',
      error: 'Bangumi 同步暂时失败，请稍后再试'
    });

    await app.close();
  });

  it('returns 400 for invalid episode ids', async () => {
    const app = testApp({}, { apiToken: 'secret-token' });

    const response = await app.inject({
      method: 'POST',
      url: '/api/episodes/not-a-number/watched',
      headers: { 'x-bwp-token': 'secret-token' }
    });

    expect(response.statusCode).toBe(400);

    await app.close();
  });

  it('returns JSON 404 for unknown API paths', async () => {
    const app = testApp({}, { apiToken: 'secret-token' });

    const response = await app.inject({ method: 'GET', url: '/api/typo' });

    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toContain('application/json');

    await app.close();
  });

  it('serves backlog, held, and strictly filtered wishlist reads without a write token', async () => {
    const getBacklog = vi.fn(async () => ({
      today: '2026-07-19',
      todayTasks: [],
      futureDays: [],
      active: [],
      held: [],
      completed: [],
      estimatedCompletionDate: null
    }));
    const getWishlist = vi.fn(async () => ({ items: [], years: [2024] }));
    const getHeldSubjects = vi.fn(async () => []);
    const app = testApp({ getBacklog, getHeldSubjects, getWishlist });

    const backlog = await app.inject({ method: 'GET', url: '/api/backlog' });
    const held = await app.inject({ method: 'GET', url: '/api/held' });
    const knownYear = await app.inject({ method: 'GET', url: '/api/wishlist?q=title&year=2024' });
    const unknownYear = await app.inject({ method: 'GET', url: '/api/wishlist?q=title&year=unknown' });
    const allYears = await app.inject({ method: 'GET', url: '/api/wishlist?year=all' });

    expect(backlog.statusCode).toBe(200);
    expect(held.statusCode).toBe(200);
    expect(backlog.json()).toMatchObject({ today: '2026-07-19' });
    expect(knownYear.statusCode).toBe(200);
    expect(unknownYear.statusCode).toBe(200);
    expect(allYears.statusCode).toBe(200);
    expect(getBacklog).toHaveBeenCalledOnce();
    expect(getHeldSubjects).toHaveBeenCalledOnce();
    expect(getWishlist.mock.calls).toEqual([
      ['title', 2024],
      ['title', 'unknown'],
      ['', null]
    ]);

    await app.close();
  });

  it('only accepts the four neighboring seasons for catalog browsing', async () => {
    const getUpcomingSeason = vi.fn(async () => ({ seasonKey: '2027Q1', available: true, items: [] }));
    const app = testApp({ getUpcomingSeason });
    for (const offset of [-1, 0, 1, 2]) {
      expect((await app.inject('/api/upcoming-season?offset=' + offset)).statusCode).toBe(200);
      expect(getUpcomingSeason).toHaveBeenLastCalledWith(offset);
    }
    for (const offset of ['-2', '3', '1a', '0.1', '']) {
      expect((await app.inject('/api/upcoming-season?offset=' + offset)).statusCode).toBe(400);
    }
    await app.close();
  });

  it('looks up one anime and only accepts explicit, authenticated, season-specific match changes', async () => {
    const anime = { id: 123, name: 'Name', nameCn: '片名', url: 'https://bgm.tv/subject/123', image: null, eps: 12, airDate: '' };
    const getAnimeSubject = vi.fn(async () => anime);
    const saveSeasonMatch = vi.fn(async () => undefined);
    const app = testApp({ getAnimeSubject, saveSeasonMatch });
    const url = '/api/upcoming-season/match';
    const headers = { 'x-bwp-token': 'test-token' };
    const payload = { seasonKey: '2026Q4', matchKey: 'b'.repeat(64), subjectId: 123, previousSubjectId: null };
    const preview = await app.inject(url + '?subjectId=123');
    expect(preview.json()).toEqual(anime);
    expect(preview.headers['cache-control']).toBe('no-store');
    for (const id of ['', '0', '1.1', 'a', '-1', '1e2', '9007199254740992', '1&subjectId=2']) {
      const response = await app.inject(url + '?subjectId=' + id);
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toContain('正整数');
    }
    expect(getAnimeSubject).toHaveBeenCalledExactlyOnceWith(123);
    expect((await app.inject({ method: 'PUT', url, payload })).statusCode).toBe(403);
    for (const bad of [{ subjectId: '123' }, { previousSubjectId: 0 }, { previousSubjectId: undefined },
      { subjectId: undefined }, { seasonKey: '2026Q5' }, { matchKey: '' }, { subjectId: null }, { unexpected: 1 }]) {
      expect((await app.inject({ method: 'PUT', url, headers, payload: { ...payload, ...bad } })).statusCode).toBe(400);
    }
    expect(saveSeasonMatch).not.toHaveBeenCalled();
    for (const change of [payload, { ...payload, subjectId: null, previousSubjectId: 123 }]) {
      expect((await app.inject({ method: 'PUT', url, headers, payload: change })).statusCode).toBe(204);
      expect(saveSeasonMatch).toHaveBeenLastCalledWith(change);
    }
    await app.close();
  });

  it('serves the upcoming Yuc season and queues a confirmed subject with the write token', async () => {
    const getUpcomingSeason = vi.fn(async () => ({ seasonKey: '2026Q4', available: true, items: [] }));
    const addUpcomingToWishlist = vi.fn(async () => ({
      ...runningSyncStatus(),
      startedAt: '2026-08-31T12:00:00.000Z'
    }));
    const app = testApp({ getUpcomingSeason, addUpcomingToWishlist });

    const read = await app.inject({ method: 'GET', url: '/api/upcoming-season' });
    const write = await app.inject({
      method: 'POST',
      url: '/api/upcoming-season/501/wishlist',
      headers: { 'x-bwp-token': 'test-token' }
    });

    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual({ seasonKey: '2026Q4', available: true, items: [] });
    expect(write.statusCode).toBe(202);
    expect(addUpcomingToWishlist).toHaveBeenCalledWith(501);
    await app.close();
  });

  it.each(['202', '20240', '20x4'])('returns 400 for invalid wishlist year %j', async (year) => {
    const app = testApp();

    const response = await app.inject({ method: 'GET', url: `/api/wishlist?year=${encodeURIComponent(year)}` });

    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it('routes every subject and backlog action with parsed positive ids and expected response codes', async () => {
    const startSubject = vi.fn(async () => runningSyncStatus());
    const pauseBacklogSubject = vi.fn(async () => undefined);
    const resumeBacklogSubject = vi.fn(async () => undefined);
    const holdSubject = vi.fn(async () => undefined);
    const resumeHeldSubject = vi.fn(async () => undefined);
    const dropSubject = vi.fn(async () => undefined);
    const completeBacklogSubject = vi.fn(async () => undefined);
    const swapBacklogTask = vi.fn(async () => undefined);
    const skipBacklogToday = vi.fn(async () => undefined);
    const replanBacklogToday = vi.fn(async () => undefined);
    const app = testApp({
      startSubject,
      holdSubject,
      resumeHeldSubject,
      dropSubject,
      pauseBacklogSubject,
      resumeBacklogSubject,
      completeBacklogSubject,
      swapBacklogTask,
      skipBacklogToday,
      replanBacklogToday
    });
    const headers = { 'x-bwp-token': 'test-token' };

    const start = await app.inject({ method: 'POST', url: '/api/subjects/101/start', headers });
    const responses = await Promise.all([
      app.inject({ method: 'POST', url: '/api/subjects/101/hold', headers }),
      app.inject({ method: 'POST', url: '/api/subjects/101/resume', headers }),
      app.inject({ method: 'POST', url: '/api/subjects/101/drop', headers }),
      app.inject({ method: 'POST', url: '/api/backlog/101/pause', headers }),
      app.inject({ method: 'POST', url: '/api/backlog/101/resume', headers }),
      app.inject({ method: 'POST', url: '/api/backlog/101/complete', headers }),
      app.inject({ method: 'POST', url: '/api/backlog/tasks/501/swap', headers }),
      app.inject({ method: 'POST', url: '/api/backlog/today/skip', headers }),
      app.inject({ method: 'POST', url: '/api/backlog/today/replan', headers })
    ]);

    expect(start.statusCode).toBe(202);
    expect(start.json()).toEqual(expect.objectContaining({ state: 'running' }));
    expect(responses.map((response) => response.statusCode)).toEqual([204, 204, 204, 204, 204, 204, 204, 204, 204]);
    expect(startSubject).toHaveBeenCalledWith(101);
    expect(holdSubject).toHaveBeenCalledWith(101);
    expect(resumeHeldSubject).toHaveBeenCalledWith(101);
    expect(dropSubject).toHaveBeenCalledWith(101);
    expect(pauseBacklogSubject).toHaveBeenCalledWith(101);
    expect(resumeBacklogSubject).toHaveBeenCalledWith(101);
    expect(completeBacklogSubject).toHaveBeenCalledWith(101);
    expect(swapBacklogTask).toHaveBeenCalledWith(501);
    expect(skipBacklogToday).toHaveBeenCalledOnce();
    expect(replanBacklogToday).toHaveBeenCalledOnce();

    await app.close();
  });

  it.each([
    '/api/subjects/0/start',
    '/api/subjects/01/start',
    '/api/subjects/0/hold',
    '/api/subjects/-1/resume',
    '/api/subjects/1.5/drop',
    '/api/backlog/-1/pause',
    '/api/backlog/1.5/resume',
    '/api/backlog/9007199254740992/complete',
    '/api/backlog/tasks/not-an-id/swap'
  ])('rejects a non-canonical positive id at %s', async (url) => {
    const app = testApp();

    const response = await app.inject({
      method: 'POST',
      url,
      headers: { 'x-bwp-token': 'test-token' }
    });

    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it.each([
    '/api/subjects/101/start',
    '/api/subjects/101/hold',
    '/api/subjects/101/resume',
    '/api/subjects/101/drop',
    '/api/backlog/101/pause',
    '/api/backlog/101/resume',
    '/api/backlog/101/complete',
    '/api/backlog/tasks/501/swap',
    '/api/backlog/today/skip',
    '/api/backlog/today/replan',
    '/api/reminders/501/tomorrow'
  ])('protects planner write route %s with the local token', async (url) => {
    const app = testApp();

    const response = await app.inject({ method: 'POST', url });

    expect(response.statusCode).toBe(403);
    await app.close();
  });
});

function runningSyncStatus(): SyncStatus {
  return {
    state: 'running',
    startedAt: '2026-07-30T12:00:00.000Z',
    completedAt: null,
    error: null,
    processedSubjects: 0,
    totalSubjects: 0,
    result: null
  };
}

type TestOptions = Omit<Parameters<typeof buildApp>[0], 'dashboard' | 'auth' | 'staticRoot'> & {
  staticRoot?: string;
  auth?: Partial<OAuthManager>;
};

function testApp(dashboardOverrides: Partial<DashboardService> = {}, { auth, ...options }: TestOptions = {}) {
  return buildApp({
    auth: {
      createAuthorizationUrl: vi.fn(),
      handleCallback: vi.fn(),
      getAccessToken: vi.fn(),
      getAuthStatus: vi.fn(),
      ...auth
    },
    dashboard: {
      getDashboard: vi.fn(),
      getSubjectEpisodes: vi.fn(),
      getTodayBacklog: vi.fn(),
      getBacklog: vi.fn(),
      getHeldSubjects: vi.fn(),
      getWishlist: vi.fn(),
      getCalendar: vi.fn(),
      getUpcomingSeason: vi.fn(),
      getAnimeSubject: vi.fn(),
      saveSeasonMatch: vi.fn(),
      saveBroadcastOverride: vi.fn(),
      deleteBroadcastOverride: vi.fn(),
      syncNow: vi.fn(),
      startSync: vi.fn(),
      getSyncStatus: vi.fn(),
      getSyncDiagnostics: vi.fn(),
      retryOperation: vi.fn(),
      dismissFailedOperation: vi.fn(),
      subscribe: vi.fn(),
      markEpisodeWatched: vi.fn(),
      markEpisodeUnwatched: vi.fn(),
      markSubjectEpisodesWatchedThrough: vi.fn(),
      markSubjectEpisodesUnwatched: vi.fn(),
      addSubjectToWatching: vi.fn(),
      addSubjectToWishlist: vi.fn(),
      addUpcomingToWishlist: vi.fn(),
      startSubject: vi.fn(),
      holdSubject: vi.fn(),
      resumeHeldSubject: vi.fn(),
      dropSubject: vi.fn(),
      pauseBacklogSubject: vi.fn(),
      resumeBacklogSubject: vi.fn(),
      completeBacklogSubject: vi.fn(),
      swapBacklogTask: vi.fn(),
      skipBacklogToday: vi.fn(),
      replanBacklogToday: vi.fn(),
      searchAnimeSubjects: vi.fn(),
      dismissEpisode: vi.fn(),
      snoozeEpisodeUntilTomorrow: vi.fn(),
      ...dashboardOverrides
    },
    settings: { saveOAuthConfig: vi.fn() },
    staticRoot: null,
    apiToken: 'test-token',
    ...options
  });
}

describe('Mikan RSS downloads', () => {
  const feedUrl = 'https://mikanime.tv/RSS/Bangumi?bangumiId=4106';
  const prior = '2026-12-05T10:00:00Z';
  const later = '2026-12-06T12:00:00Z';
  const release = (id: string, title: string, date = later, torrentURL = 'https://mikanime.tv/Download/20261206/' + id + '.torrent') =>
    ({ id, title, date, torrentURL });
  const preference = { url: 'https://mikanani.me/Home/Bangumi/4106', enabled: true, include: '1080p 简体', exclude: '合集' };

  function setup() {
    let stored: string | null = null;
    const feeds = [{ url: feedUrl, articles: [release('old', '[A] 第01话 1080p 简体', prior)] }];
    const addTorrent = vi.fn<(url: string) => Promise<void>>(async () => undefined);
    const qb = {
      items: vi.fn(async () => feeds),
      assertReady: vi.fn<(url: string) => Promise<void>>(async () => undefined),
      addFeed: vi.fn<(url: string, id: number) => Promise<void>>(async () => undefined),
      addTorrent
    };
    const subject: SubjectRow = {
      id: 42, name: 'Anime', nameCn: '番剧', eps: 3, epStatus: 0, image: null, url: 'https://bgm.tv/subject/42',
      collectionType: 3, plannerMode: 'seasonal', seasonKey: null, seasonKind: null,
      airYear: null, totalEpisodesKnown: true, completedAt: null
    };
    const repo = {
      getSetting: async () => stored,
      setSetting: async (_key: string, value: string) => { stored = value; },
      getSubject: async () => subject,
      listSubjectProgressEpisodes: async () => [1, 2, 3].map((ep) => ({
        id: ep, subjectId: subject.id, subjectName: subject.name, subjectNameCn: subject.nameCn,
        subjectUrl: subject.url, episodeType: 0, sort: 56 + ep, ep, name: '', nameCn: '',
        airdate: '', airTime: '', collectionType: 0, dismissedAt: null, snoozedUntil: null
      }))
    };
    const rss = createRssDownloads(repo, qb, () => Date.parse('2026-12-06T01:00:00Z'));
    return { feeds, qb, rss, repo };
  }

  it('keeps only the first qualified release per episode and retains history on edit', async () => {
    const { feeds, qb, rss, repo } = setup();
    const bound = await rss.save(42, preference);
    expect(bound.binding?.url).toBe(feedUrl);
    expect(qb.addFeed).not.toHaveBeenCalled();
    feeds[0].articles.push(
      release('old-new-encode', '[A] 第01话 1080p 简体'),
      release('low', '[A] [02] 720p 简体'),
      release('earlier', '[B] [02] 1080p 简体', '2026-12-06T02:00:00Z'),
      release('later', '[A] [58] 1080p 简体'),
      release('batch', '[A] [01-03] 1080p 简体 合集'),
      release('bad-source', '[A] [03] 1080p 简体', later, 'http://127.0.0.1/secret'),
      release('extra', '[A] [99] 1080p 简体')
    );
    await Promise.all([rss.poll(), rss.poll()]);
    expect(qb.addTorrent).toHaveBeenCalledExactlyOnceWith(release('earlier', '').torrentURL);
    await rss.save(42, { ...preference, include: '1080p' });
    const restarted = createRssDownloads(repo, qb);
    await restarted.poll();
    expect(qb.addTorrent).toHaveBeenCalledTimes(1);
    await expect(rss.download(42, 'later')).rejects.toMatchObject({ statusCode: 409 });
    await rss.download(42, 'earlier');
    expect(qb.addTorrent).toHaveBeenCalledTimes(1);
    await expect(rss.download(42, 'bad-source')).rejects.toMatchObject({ statusCode: 404 });
    await expect(rss.save(42, { ...preference, url: 'https://mikanime.tv.evil.test/RSS/Bangumi?bangumiId=4106' })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('reserves the first release across a failed submission and a restart', async () => {
    const { feeds, qb, rss, repo } = setup();
    await rss.save(42, preference);
    feeds[0].articles.push(
      release('wanted', '[A] [02] 1080p 简体', '2026-12-06T02:00:00Z'),
      release('alternate', '[B] [02] 1080p 简体')
    );
    qb.addTorrent.mockRejectedValueOnce(new Error('timeout'));
    await expect(rss.poll()).rejects.toMatchObject({ statusCode: 502 });
    await createRssDownloads(repo, qb).poll();
    expect(qb.addTorrent.mock.calls).toEqual([[release('wanted', '').torrentURL], [release('wanted', '').torrentURL]]);
  });

  it('enforces an explicit client allowlist as well as the API write token', async () => {
    const { rss } = setup();
    const path = '/api/subjects/42/rss';
    const allowed = testApp({}, { apiToken: 'local', rss: { downloads: rss } });
    expect((await allowed.inject({ method: 'PUT', url: path, payload: preference })).statusCode).toBe(403);
    expect((await allowed.inject({ method: 'PUT', url: path, payload: preference, headers: { 'x-bwp-token': 'local' }, remoteAddress: '100.64.0.2' })).statusCode).toBe(403);
    const saved = await allowed.inject({ method: 'PUT', url: path, payload: preference, headers: { 'x-bwp-token': 'local' } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().binding?.url).toBe(feedUrl);
    expect(saved.body).not.toContain('.torrent');
    await allowed.close();
  });

  it('requires authorization, the saved URL and one numeric episode ID for a single download', async () => {
    const { rss, qb, feeds } = setup();
    feeds[0].articles.push(release('two', '[A] 第02话 1080p 简体'));
    await rss.save(42, { ...preference, enabled: false });
    const app = testApp({}, { apiToken: 'local', rss: { downloads: rss } });
    const request = { method: 'POST' as const, url: '/api/subjects/42/rss/download-episode', payload: { url: feedUrl, episodeId: 2 } };
    const headers = { 'x-bwp-token': 'local' };
    expect((await app.inject(request)).statusCode).toBe(403);
    expect((await app.inject({ ...request, headers, remoteAddress: '100.64.0.2' })).statusCode).toBe(403);
    expect((await app.inject({ ...request, headers: { ...headers, origin: 'https://example.com' } })).statusCode).toBe(403);
    for (const episodeId of [undefined, '2', -1, 0, 2.5, null, Number.MAX_SAFE_INTEGER + 1]) {
      expect((await app.inject({ ...request, headers, payload: { url: feedUrl, episodeId } })).statusCode).toBe(400);
    }
    expect((await app.inject({ ...request, headers, payload: { episodeId: 1 } })).statusCode).toBe(400);
    expect((await app.inject({ ...request, headers, payload: { url: feedUrl + '1', episodeId: 2 } })).statusCode).toBe(409);
    expect(qb.addTorrent).not.toHaveBeenCalled();
    const response = await app.inject({ ...request, headers });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ added: 1, existing: 0, missing: 0, failed: 0 });
    expect(qb.addTorrent).toHaveBeenCalledExactlyOnceWith(release('two', '').torrentURL);
    await app.close();
  });

  it('restricts rechecking a reservation to an authenticated manager on the same origin', async () => {
    const { rss } = setup();
    const recheck = vi.spyOn(rss, 'recheck').mockResolvedValue(undefined);
    const app = testApp({}, { rss: { downloads: rss } });
    const request = { method: 'POST' as const, url: '/api/subjects/42/rss/recheck', payload: { url: feedUrl, episodeId: 2, articleId: 'old' } };
    const headers = { cookie: 'bwp_token=test-token' };
    expect((await app.inject(request)).statusCode).toBe(403);
    expect((await app.inject({ ...request, headers, remoteAddress: '192.0.2.1' })).statusCode).toBe(403);
    expect((await app.inject({ ...request, headers: { ...headers, origin: 'https://example.invalid' } })).statusCode).toBe(403);
    expect(recheck).not.toHaveBeenCalled();
    expect((await app.inject({ ...request, headers })).statusCode).toBe(204);
    expect(recheck).toHaveBeenCalledExactlyOnceWith(42, feedUrl, 2, 'old');
    await app.close();
  });

  it('requires an authorized client and a saved feed URL for an explicit series download', async () => {
    const { rss, qb } = setup();
    await rss.save(42, { ...preference, enabled: false });
    const app = testApp({}, { apiToken: 'local', rss: { downloads: rss } });
    const request = { method: 'POST' as const, url: '/api/subjects/42/rss/download-all', payload: { url: feedUrl } };
    const headers = { 'x-bwp-token': 'local' };
    expect((await app.inject(request)).statusCode).toBe(403);
    expect((await app.inject({ ...request, headers, remoteAddress: '100.64.0.2' })).statusCode).toBe(403);
    expect((await app.inject({ ...request, headers, payload: {} })).statusCode).toBe(400);
    expect((await app.inject({ ...request, headers, payload: { url: 42 } })).statusCode).toBe(400);
    expect(qb.addTorrent).not.toHaveBeenCalled();
    const result = await app.inject({ ...request, headers });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({ added: 1, failed: 0 });
    expect(qb.addTorrent).toHaveBeenCalledExactlyOnceWith(release('old', '').torrentURL);
    expect((await rss.get(42)).binding?.enabled).toBe(false);
    await app.close();
  });

  it('uses the qBittorrent session cookie and supports its newer 204 login response', async () => {
    const send = vi.fn<typeof fetch>(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/auth/login')) {
        expect(init?.body?.toString()).toBe('username=rss-user&password=rss-secret');
        return new Response(null, { status: 204, headers: { 'set-cookie': 'QBT_SID_8082=session; HttpOnly' } });
      }
      expect(new Headers(init?.headers).get('Cookie')).toBe('QBT_SID_8082=session');
      if (path.endsWith('/rss/items')) return Response.json({ folder: { mikan: { url: feedUrl, articles: [] } } });
      return new Response('Ok.');
    });
    const client = createQbRssClient({ url: 'http://127.0.0.1:8082', username: 'rss-user', password: 'rss-secret' }, send);
    expect(await client.items()).toEqual([{ url: feedUrl, articles: [] }]);
    await client.addTorrent(release('wanted', '').torrentURL);
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2][1]?.body?.toString()).toContain('urls=https');
  });
});
