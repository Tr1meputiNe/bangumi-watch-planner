import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { canAutoComplete, createDashboardService } from '../../src/server/dashboard.js';
import type {
  AnimeSearchSubject,
  BacklogTaskRow,
  BangumiClient,
  DashboardSubject,
  EpisodeRow,
  SubjectRow,
  SyncProgress
} from '../../src/server/types.js';
import { createRepository, type Repository } from '../../src/server/db.js';
import { BangumiApiError } from '../../src/server/bangumi-client.js';

describe('dashboard service', () => {
  it('checks the session before a shared sync starts fetching remote data', async () => {
    let finish!: () => void;
    const maintainSession = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const getAnimeCollections = vi.fn(async () => ({ total: 0, data: [] }));
    const service = createDashboardService({ auth: { ...authStatus(), maintainSession }, client: client({ getAnimeCollections }), repository: repository() });
    expect(maintainSession).not.toHaveBeenCalled();
    const a = service.syncNow('incremental');
    const b = service.syncNow('incremental');
    await vi.waitFor(() => expect(maintainSession).toHaveBeenCalledOnce());
    expect(getAnimeCollections).not.toHaveBeenCalled();
    finish();
    await Promise.all([a, b]);
    expect(getAnimeCollections).toHaveBeenCalled();
    expect(maintainSession).toHaveBeenCalledOnce();
  });

  it.each(['incremental', 'full'] as const)('still uses a valid session if the %s sync precheck temporarily fails', async (mode) => {
    const maintainSession = vi.fn(async () => { throw new Error('temporary Keychain or network outage'); });
    const getAnimeCollections = vi.fn(async () => ({ total: 0, data: [] }));
    const service = createDashboardService({ auth: { ...authStatus(), maintainSession }, client: client({ getAnimeCollections }), repository: repository() });
    await expect(service.syncNow(mode)).resolves.toMatchObject({ subjectsSynced: 0 });
    expect(maintainSession).toHaveBeenCalledOnce();
    expect(getAnimeCollections).toHaveBeenCalled();
  });

  it.each([
    [401, 'Bangumi 授权已失效，请重新连接'],
    [403, 'Bangumi 拒绝了请求，请检查授权权限'],
    [429, 'Bangumi 请求过于频繁，请稍后重试'],
    [504, 'Bangumi 请求超时，请稍后重试'],
    [503, 'Bangumi 服务暂时不可用（HTTP 503），请稍后重试']
  ])('distinguishes sync failure %s without exposing the upstream body', async (status, message) => {
    const service = createDashboardService({ auth: authStatus(), client: client({
      getAnimeCollections: async () => { throw new BangumiApiError('private upstream body', status as number); }
    }), repository: repository() });
    await expect(service.syncNow()).rejects.toMatchObject({ message });
  });

  it('persists and publishes an auth status failure with a safe reason', async () => {
    const repo = createRepository(':memory:');
    try {
      const service = createDashboardService({ auth: { ...authStatus(), getAuthStatus: async () => {
        throw Object.assign(new Error('系统钥匙串暂时不可用，请稍后重试'), { statusCode: 503, expose: true });
      } }, client: client(), repository: repo });
      await expect(service.syncNow()).rejects.toThrow('系统钥匙串暂时不可用，请稍后重试');
      expect((await service.getDashboard()).lastError).toBe('系统钥匙串暂时不可用，请稍后重试');
      expect(service.getSyncStatus()).toMatchObject({ state: 'error', error: '系统钥匙串暂时不可用，请稍后重试' });
    } finally { repo.close(); }
  });

  it.each([
    'Anime collection sync requires an authoritative season window',
    'Anime collection sync requires a non-empty authoritative season window',
    'Changed active collections require an authoritative season window'
  ])('explains an unavailable season catalog: %s', async (message) => {
    const service = createDashboardService({ auth: authStatus(), client: client(), repository: repository(), syncCollections: async () => { throw new Error(message); } });
    await expect(service.syncNow()).rejects.toThrow('无法获取季度番剧列表（Yuc Wiki），请稍后重试；已保留本地数据');
  });

  it('does not keep a cloud sync running while a collection edit is deferred', async () => {
    vi.useFakeTimers();
    const repo = createRepository(':memory:');
    try {
      const service = createDashboardService({
        auth: authStatus(), repository: repo,
        client: client({ addSubjectToWatching: vi.fn().mockRejectedValue(new BangumiApiError('timeout', 504)) })
      });
      await service.addSubjectToWatching(123);
      await vi.advanceTimersByTimeAsync(1);
      expect(await repo.countPendingOperations()).toBe(1);
      expect(service.getSyncStatus().state).not.toBe('running');
      expect(await repo.getSetting('sync_retry_pending')).toBe('true');
      expect(service.getSyncStatus().retryPending).toBe(true);
      expect((await service.getSyncDiagnostics()).retryPending).toBe(true);
    } finally { vi.useRealTimers(); repo.close(); }
  });

  it('persists a background recovery request only until Bangumi is reachable', async () => {
    const repo = createRepository(':memory:');
    try {
      const syncCollections = vi.fn().mockRejectedValueOnce(new BangumiApiError('timeout', 504, undefined, 'timeout'))
        .mockResolvedValueOnce({ subjectsSynced: 0, episodesSynced: 0 })
        .mockRejectedValueOnce(new BangumiApiError('auth', 401));
      const service = createDashboardService({ auth: authStatus(), client: client(), repository: repo, syncCollections });
      await expect(service.syncNow()).rejects.toThrow();
      expect(await repo.getSetting('sync_retry_pending')).toBe('true');
      expect(service.getSyncStatus().retryPending).toBe(true);
      await service.syncNow();
      expect(await repo.getSetting('sync_retry_pending')).not.toBe('true');
      expect(service.getSyncStatus().retryPending).not.toBe(true);
      await expect(service.syncNow()).rejects.toThrow();
      expect(await repo.getSetting('sync_retry_pending')).not.toBe('true');
    } finally { repo.close(); }
  });

  it('publishes recovery even when the successful sync changed no subjects', async () => {
    const listener = vi.fn();
    const syncCollections = vi.fn().mockRejectedValueOnce(new BangumiApiError('private', 429))
      .mockResolvedValue({ subjectsSynced: 0, episodesSynced: 0, changedSubjectIds: [] });
    const service = createDashboardService({ auth: authStatus(), client: client(), repository: repository(), syncCollections });
    const unsubscribe = service.subscribe(listener);
    try {
      await expect(service.syncNow()).rejects.toThrow('Bangumi 请求过于频繁');
      await service.syncNow();
      expect(listener).toHaveBeenCalledWith(expect.objectContaining({ type: 'data', subjectIds: [], syncStatus: expect.objectContaining({ state: 'idle', error: null }) }));
    } finally { unsubscribe(); }
  });

  it('publishes recovery of a persisted failure after restart even with no changes', async () => {
    const repo = createRepository(':memory:');
    const listener = vi.fn();
    let unsubscribe = () => {};
    try {
      await repo.setSetting('last_error', 'Bangumi 请求超时，请稍后重试');
      const service = createDashboardService({ auth: authStatus(), client: client(), repository: repo, syncCollections: async () => {
        await repo.setSetting('last_error', '');
        return { subjectsSynced: 0, episodesSynced: 0, changedSubjectIds: [] };
      } });
      unsubscribe = service.subscribe(listener);
      await service.syncNow();
      expect(listener).toHaveBeenCalledWith(expect.objectContaining({ type: 'data', syncStatus: expect.objectContaining({ state: 'idle', error: null }) }));
      expect((await service.getDashboard()).lastError).toBeNull();
    } finally { unsubscribe(); repo.close(); }
  });

  it('labels an earlier transport failure without replaying the failed collection operation', async () => {
    const repo = createRepository(':memory:');
    try {
      const id = await repo.enqueueOperation({ resourceKey: 'subject:501', kind: 'add_watching', payload: '{}', rollback: '{}', retryUntil: '2026-11-08T00:00:00Z' });
      await repo.failOperation(id, 'Bangumi API request failed', '2026-11-08T00:01:00Z');
      const addSubjectToWatching = vi.fn();
      const service = createDashboardService({ auth: authStatus(), client: client({ addSubjectToWatching }), repository: repo });
      expect((await service.getSyncDiagnostics()).failedOperations).toEqual([{ id, kind: 'add_watching', error: '无法连接 Bangumi，请检查网络后重试' }]);
      expect(addSubjectToWatching).not.toHaveBeenCalled();
      expect((await repo.listFailedOperations())).toHaveLength(1);
    } finally { repo.close(); }
  });

  it.each([
    ['Bangumi API request failed', '无法连接 Bangumi，请检查网络后重试'],
    ['Bangumi API 403: private upstream body', 'Bangumi 拒绝了请求，请检查授权权限']
  ])('normalizes persisted and live queued operation errors: %s', async (raw, message) => {
    const repo = createRepository(':memory:');
    const listener = vi.fn();
    let unsubscribe = () => {};
    try {
      await repo.setSetting('last_error', raw);
      const id = await repo.enqueueOperation({ resourceKey: 'subject:501', kind: 'add_watching', payload: '{}', rollback: '{}', retryUntil: '2026-01-01T00:00:00Z' });
      await repo.rescheduleOperation(id, raw, '2026-01-01T00:00:00Z');
      const readQueue = vi.spyOn(repo, 'getNextOperation');
      const service = createDashboardService({ auth: authStatus(), client: client(), repository: repo });
      expect(readQueue).not.toHaveBeenCalled();
      unsubscribe = service.subscribe(listener);
      service.resumePendingOperations();
      await vi.waitFor(() => expect(listener).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', error: message })));
      expect(JSON.stringify(listener.mock.calls)).not.toContain('private upstream body');
    } finally { unsubscribe(); repo.close(); }
  });

  it('translates a persisted transport error on dashboard load', async () => {
    const repo = createRepository(':memory:');
    try {
      await repo.setSetting('last_error', 'Bangumi API request failed');
      const service = createDashboardService({ auth: authStatus(), client: client(), repository: repo });
      expect((await service.getDashboard()).lastError).toBe('无法连接 Bangumi，请检查网络后重试');
    } finally { repo.close(); }
  });

  it.each([
    ['Bangumi API request failed (ECONNRESET)', 'Bangumi 连接被中断（ECONNRESET），请稍后重试'],
    ['Bangumi API request timed out (UND_ERR_BODY_TIMEOUT)', 'Bangumi 请求超时（UND_ERR_BODY_TIMEOUT），请稍后重试'],
    ['Bangumi API 403', 'Bangumi 拒绝了请求，请检查授权权限'],
    ['Bangumi returned invalid JSON response', 'Bangumi 返回的数据异常，请稍后重试']
  ])('keeps the diagnostic reason readable after persisting an operation: %s', async (raw, message) => {
    const repo = createRepository(':memory:');
    try {
      const id = await repo.enqueueOperation({ resourceKey: 'subject:501', kind: 'add_watching', payload: '{}', rollback: '{}', retryUntil: '2026-01-01T00:00:00Z' });
      await repo.failOperation(id, raw, '2026-01-01T00:00:00Z');
      const service = createDashboardService({ auth: authStatus(), client: client(), repository: repo });
      expect((await service.getSyncDiagnostics()).failedOperations).toEqual([{ id, kind: 'add_watching', error: message }]);
    } finally { repo.close(); }
  });

  it('acknowledges a failed operation without replaying it and clears its stale warning', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'bwp-failed-operation-'));
    const repository = createRepository(join(directory, 'app.sqlite'));
    try {
      const id = await repository.enqueueOperation({
        resourceKey: 'subject:501', kind: 'set_collection',
        payload: JSON.stringify({ subjectId: 501, type: 4 }), rollback: '{}',
        retryUntil: '2026-07-19T04:01:00.000Z'
      });
      await repository.failOperation(id, 'offline', '2026-07-19T04:01:00.000Z');
      await repository.setSetting('last_error', 'offline 可在设置中重新校准。');
      const setSubjectCollectionType = vi.fn(async () => undefined);
      const service = createDashboardService({
        auth: authStatus(), client: client({ setSubjectCollectionType }), repository
      });

      await service.dismissFailedOperation(id);

      await expect(repository.getOperation(id)).resolves.toMatchObject({ state: 'dismissed' });
      expect((await service.getDashboard()).lastError).toBeNull();
      expect((await service.getSyncDiagnostics()).failedOperations).toEqual([]);
      expect(setSubjectCollectionType).not.toHaveBeenCalled();
      await expect(service.dismissFailedOperation(id)).rejects.toMatchObject({ statusCode: 404 });
    } finally {
      repository.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('checks incrementally while at least one page is connected', async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const syncCollections = vi.fn(async () => ({ subjectsSynced: 0, episodesSynced: 0 }));
    const service = createDashboardService({
      auth: authStatus(),
      client: client(),
      repository: repository(),
      syncCollections
    });

    const unsubscribeFirst = service.subscribe(vi.fn());
    const unsubscribeSecond = service.subscribe(vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    expect(syncCollections).toHaveBeenCalledTimes(1);
    expect(syncCollections).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'incremental' }));

    await vi.advanceTimersByTimeAsync(60_000);
    expect(syncCollections).toHaveBeenCalledTimes(2);
    unsubscribeFirst();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(syncCollections).toHaveBeenCalledTimes(3);
    unsubscribeSecond();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(syncCollections).toHaveBeenCalledTimes(3);
  });

  it('queues a full calibration behind an in-flight incremental check', async () => {
    let releaseIncremental!: () => void;
    const incrementalGate = new Promise<void>((resolve) => { releaseIncremental = resolve; });
    const syncCollections = vi.fn(async (input: { mode?: string }) => {
      if (input.mode === 'incremental') await incrementalGate;
      return { subjectsSynced: 0, episodesSynced: 0 };
    });
    const service = createDashboardService({
      auth: authStatus(),
      client: client(),
      repository: repository(),
      syncCollections: syncCollections as never
    });

    const incremental = service.syncNow('incremental');
    const full = service.syncNow('full');
    await vi.waitFor(() => expect(syncCollections).toHaveBeenCalledTimes(1));
    releaseIncremental();
    await Promise.all([incremental, full]);

    expect(syncCollections.mock.calls.map(([input]) => input.mode)).toEqual(['incremental', 'full']);
  });

  it('marks every unwatched main episode through the selected episode', async () => {
    const markEpisodesWatched = vi.fn(async () => undefined);
    const markEpisodeWatched = vi.fn(async () => undefined);
    const service = createDashboardService({
      auth: authStatus(),
      client: client({ markEpisodesWatched }),
      repository: repository({
        getEpisode: async () => episode({ id: 13, sort: 3, ep: 3 }),
        listEpisodes: async () => [
          episode({ id: 10, sort: 1, ep: 1, collectionType: 2 }),
          episode({ id: 11, sort: 1, ep: 1, collectionType: 0 }),
          episode({ id: 12, sort: 2, ep: 2, collectionType: 0 }),
          episode({ id: 13, sort: 3, ep: 3, collectionType: 0 }),
          episode({ id: 14, sort: 4, ep: 4, collectionType: 0 }),
          episode({ id: 15, sort: 1, ep: null, episodeType: 1, collectionType: 0 })
        ],
        markEpisodeWatched
      })
    });

    expect(await service.markSubjectEpisodesWatchedThrough(1, 13)).toEqual([11, 12, 13]);

    expect(markEpisodesWatched).toHaveBeenCalledWith(1, [11, 12, 13]);
    expect(markEpisodeWatched).toHaveBeenCalledTimes(3);
    expect(markEpisodeWatched).toHaveBeenNthCalledWith(1, 11);
    expect(markEpisodeWatched).toHaveBeenNthCalledWith(2, 12);
    expect(markEpisodeWatched).toHaveBeenNthCalledWith(3, 13);
  });

  it('validates the whole undo before updating watched main episodes only', async () => {
    const markEpisodesUnwatched = vi.fn();
    const markEpisodeUnwatched = vi.fn();
    const service = createDashboardService({
      auth: authStatus(),
      client: client({ markEpisodesUnwatched }),
      repository: repository({
        listEpisodes: async () => [
          episode({ id: 11, collectionType: 2 }), episode({ id: 12, collectionType: 0 }),
          episode({ id: 13, episodeType: 1, collectionType: 2 }), episode({ id: 14, subjectId: 2, collectionType: 2 })
        ],
        markEpisodeUnwatched
      })
    });
    for (const id of [13, 14, 999]) {
      await expect(service.markSubjectEpisodesUnwatched(1, [11, id])).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(markEpisodesUnwatched).not.toHaveBeenCalled();
    expect(markEpisodeUnwatched).not.toHaveBeenCalled();
    await service.markSubjectEpisodesUnwatched(1, [11, 12, 11]);
    expect(markEpisodesUnwatched).toHaveBeenCalledExactlyOnceWith(1, [11]);
    expect(markEpisodeUnwatched).toHaveBeenCalledExactlyOnceWith(11);
  });

  it('marks a watched episode unwatched', async () => {
    const markEpisodesUnwatched = vi.fn(async () => undefined);
    const markEpisodeUnwatched = vi.fn(async () => undefined);
    const service = createDashboardService({
      auth: authStatus(),
      client: client({ markEpisodesUnwatched }),
      repository: repository({
        getEpisode: async () => episode({ id: 13, subjectId: 1, collectionType: 2 }),
        markEpisodeUnwatched
      })
    });

    await service.markEpisodeUnwatched(13);

    expect(markEpisodesUnwatched).toHaveBeenCalledWith(1, [13]);
    expect(markEpisodeUnwatched).toHaveBeenCalledWith(13);
  });

  it('starts adding a subject to watching in the background and reports its sync', async () => {
    let finishWrite!: () => void;
    const writePending = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    const addSubjectToWatching = vi.fn(() => writePending);
    const getAnimeCollections = vi.fn(async () => ({ total: 0, data: [] }));
    const service = createDashboardService({
      auth: authStatus(),
      client: client({ addSubjectToWatching, getAnimeCollections }),
      repository: repository()
    });

    await expect(service.addSubjectToWatching(456)).resolves.toMatchObject({ state: 'running' });

    expect(addSubjectToWatching).toHaveBeenCalledWith(456);
    expect(getAnimeCollections).not.toHaveBeenCalled();

    finishWrite();
    await vi.waitFor(() => expect(service.getSyncStatus().state).toBe('idle'));
    expect(getAnimeCollections.mock.calls).toEqual([
      ['sai', 1, 50, 0],
      ['sai', 3, 50, 0],
      ['sai', 4, 50, 0]
    ]);
  });

  it('adds a subject to the wishlist and runs one refresh sync', async () => {
    const addSubjectToWishlist = vi.fn(async () => undefined);
    const getAnimeCollections = vi.fn(async () => ({ total: 0, data: [] }));
    const service = createDashboardService({
      auth: authStatus(),
      client: client({ addSubjectToWishlist, getAnimeCollections }),
      repository: repository()
    });

    await expect(service.addSubjectToWishlist(456)).resolves.toMatchObject({ state: 'running' });

    await vi.waitFor(() => expect(service.getSyncStatus().state).toBe('idle'));
    expect(addSubjectToWishlist).toHaveBeenCalledWith(456);
    expect(getAnimeCollections).toHaveBeenCalledTimes(3);
  });

  it('adds the legal collection action to every anime search result', async () => {
    const searchAnimeSubjects = vi.fn(async (): Promise<AnimeSearchSubject[]> =>
      Array.from({ length: 9 }, (_, index) => ({
        id: 451 + index,
        name: `Test Anime ${index + 1}`,
        nameCn: `测试动画 ${index + 1}`,
        airDate: index === 8 ? '2099-01-01' : '2024-01-01',
        eps: 12,
        image: null,
        url: `https://bgm.tv/subject/${451 + index}`
      }))
    );
    const subjects = new Map([
      [452, subject({ id: 452, collectionType: 1, airDate: '2099-01-01' })],
      [453, subject({ id: 453, collectionType: 1, seasonKey: '2026Q3', airDate: '2026-07-01' })],
      [454, subject({ id: 454, collectionType: 1, airDate: '2024-01-01' })],
      [455, subject({ id: 455, collectionType: 3 })],
      [456, subject({ id: 456, collectionType: 4 })],
      [457, subject({ id: 457, collectionType: 2, completedAt: '2026-07-28T00:00:00+08:00' })],
      [458, subject({ id: 458, collectionType: 5 })]
    ]);
    const service = createDashboardService({
      auth: authStatus(),
      client: client({ searchAnimeSubjects }),
      repository: repository({
        getSubject: async (subjectId) => subjects.get(subjectId) ?? null
      })
    });

    await expect(service.searchAnimeSubjects('  测试  ')).resolves.toEqual([
      expect.objectContaining({ id: 451, collectionType: null, watchAction: 'add', watchActionLabel: '加入补番', wishlistAction: 'add', wishlistActionLabel: '加入想看' }),
      expect.objectContaining({ id: 452, collectionType: 1, watchAction: null, watchActionLabel: '尚未播出', wishlistAction: null, wishlistActionLabel: '已在想看' }),
      expect.objectContaining({ id: 453, collectionType: 1, watchAction: 'start', watchActionLabel: '开始追番', wishlistAction: null, wishlistActionLabel: '已在想看' }),
      expect.objectContaining({ id: 454, collectionType: 1, watchAction: 'start', watchActionLabel: '加入补番', wishlistAction: null, wishlistActionLabel: '已在想看' }),
      expect.objectContaining({ id: 455, collectionType: 3, watchAction: null, watchActionLabel: '已在看', wishlistAction: null, wishlistActionLabel: '已在看' }),
      expect.objectContaining({ id: 456, collectionType: 4, watchAction: 'resume', watchActionLabel: '恢复补番', wishlistAction: null, wishlistActionLabel: '已搁置' }),
      expect.objectContaining({ id: 457, collectionType: 2, watchAction: null, watchActionLabel: '已看过', wishlistAction: null, wishlistActionLabel: '已看过' }),
      expect.objectContaining({ id: 458, collectionType: 5, watchAction: null, watchActionLabel: '已抛弃', wishlistAction: null, wishlistActionLabel: '已抛弃' }),
      expect.objectContaining({ id: 459, collectionType: null, watchAction: null, watchActionLabel: '尚未播出', wishlistAction: 'add', wishlistActionLabel: '加入想看' })
    ]);
    expect(searchAnimeSubjects).toHaveBeenCalledWith('测试');
  });

  it('recognizes older completed and dropped anime by id across pages without importing them into the planner', async () => {
    const auth = authStatus();
    const repo = repository();
    const pageRow = (id: number, type: number) => ({ subject_id: id, type, ep_status: 12, subject: { id, name: '同名作品' } });
    const rows = [701, 702, 703].map(id => ({ id, name: '同名作品', nameCn: '', airDate: '', eps: 12, image: null, url: '' }));
    const getAnimeCollections = vi.fn<BangumiClient['getAnimeCollections']>(async (username, type, _limit, offset) => {
      if (username !== 'sai') return { total: 0, data: [] };
      if (type === 5) return { total: 1, data: [pageRow(702, 5)] };
      const all = [...Array.from({ length: 100 }, (_, i) => pageRow(i + 1, 2)), pageRow(701, 2)];
      return { total: all.length, data: all.slice(offset, offset + 100) };
    });
    const service = createDashboardService({ auth, client: client({ getAnimeCollections, searchAnimeSubjects: async () => rows }), repository: repo });
    const [first, second] = await Promise.all([service.searchAnimeSubjects('同名'), service.searchAnimeSubjects('另一关键词')]);
    expect(first).toMatchObject([
      { id: 701, collectionType: 2, watchActionLabel: '已看过', watchAction: null, wishlistAction: null },
      { id: 702, collectionType: 5, watchActionLabel: '已抛弃', watchAction: null, wishlistAction: null },
      { id: 703, collectionType: null, watchAction: 'add', wishlistAction: 'add' }
    ]);
    expect(second).toEqual(first);
    await service.searchAnimeSubjects('同名');
    expect(getAnimeCollections).toHaveBeenCalledTimes(3);
    expect(await repo.getSubject(701)).toBeNull();
    auth.getAuthStatus.mockResolvedValue({ authenticated: true, username: 'other', nickname: 'Other', lastSyncAt: null });
    expect((await service.searchAnimeSubjects('同名'))[0]).toMatchObject({ collectionType: null, watchAction: 'add' });
  });

  it('preserves queued edits and retries an unavailable history without offering duplicate adds', async () => {
    const item = { id: 701, name: '测试', nameCn: '', airDate: '', eps: 12, image: null, url: '' };
    const repo = repository({ pendingSubjectIds: () => [702],
      getSubject: async id => id === 702 ? subject({ id, collectionType: 3 }) : null });
    const getAnimeCollections = vi.fn<BangumiClient['getAnimeCollections']>(async (_, type) => type === 2 ? {
      total: 2, data: [701, 702].map(id => ({ subject_id: id, type: 2, ep_status: 12, subject: { id, name: '测试' } }))
    } : { total: 0, data: [] });
    getAnimeCollections.mockRejectedValueOnce(new Error('offline'));
    const service = createDashboardService({ auth: authStatus(), repository: repo,
      client: client({ getAnimeCollections, searchAnimeSubjects: async () => [item, { ...item, id: 702 }] }) });
    expect(await service.searchAnimeSubjects('测试')).toMatchObject([
      { watchAction: null, wishlistAction: null, watchActionLabel: '收藏状态暂不可用' }, { collectionType: 3 }
    ]);
    expect(await service.searchAnimeSubjects('测试')).toMatchObject([{ collectionType: 2 }, { collectionType: 3 }]);
  });

  it('passes calendar loading through to the Bangumi client', async () => {
    const getCalendar = vi.fn(async () => [
      {
        weekday: { en: 'Thu', cn: '星期四', ja: '木耀日', id: 4 },
        items: []
      }
    ]);
    const service = createDashboardService({
      auth: authStatus(),
      client: client({ getCalendar }),
      repository: repository()
    });

    await expect(service.getCalendar()).resolves.toEqual([
      {
        weekday: { en: 'Thu', cn: '星期四', ja: '木耀日', id: 4 },
        items: []
      }
    ]);
    expect(getCalendar).toHaveBeenCalled();
  });

  it('browses adjacent calendar seasons over New Year and never queues Yuc-only previews', async () => {
    const repo = createRepository(':memory:');
    const getUpcomingSeasonCatalog = vi.fn(async (seasonKey: string) => ({
      seasonKey, available: true, entries: new Map(), previews: [{
        seasonKey, name: 'Preview', nameCn: '仅预告', image: null, airTime: '', airWeekday: null,
        normalPremiereDate: '', sourceType: '原创'
      }]
    }));
    try {
      const service = createDashboardService({ auth: authStatus(), repository: repo, client: client({ getUpcomingSeasonCatalog }),
        clock: () => new Date('2026-12-31T15:59:59Z') });
      expect((await service.getUpcomingSeason(-1)).seasonKey).toBe('2026Q3');
      expect((await service.getUpcomingSeason(0)).seasonKey).toBe('2026Q4');
      expect((await service.getUpcomingSeason(2)).seasonKey).toBe('2027Q2');
      expect(await service.getUpcomingSeason()).toMatchObject({ seasonKey: '2027Q1', items: [{ id: null, action: null }] });
      await expect(service.addUpcomingToWishlist(123)).rejects.toMatchObject({ statusCode: 404 });
      expect(await repo.countPendingOperations()).toBe(0);
      expect(await repo.getSetting('auto_watch_queue')).toBeNull();
    } finally { repo.close(); }
  });

  describe('manual season matching', () => {
    function fixture() {
      const repo = createRepository(':memory:');
      onTestFinished(() => repo.close());
      const preview = (name: string) => ({ name, nameCn: name, image: null, airTime: '', airWeekday: null,
        normalPremiereDate: '', sourceType: '', seasonKey: '2026Q4' });
      const previews = [preview('第一部'), preview('第二部')];
      const catalog = { ...upcomingCatalog(), previews, stale: false };
      const getAnimeSubject = vi.fn(async (id: number): Promise<AnimeSearchSubject> => ({
        id, name: 'Anime', nameCn: '作品', image: null, airDate: '', eps: 12, url: 'https://bgm.tv/subject/' + id
      }));
      const bgm = client({
        getUpcomingSeasonCatalog: async seasonKey => seasonKey === catalog.seasonKey ? catalog : {
          seasonKey, available: true, entries: new Map(), previews: previews.map(p => ({ ...p, seasonKey }))
        },
        getAnimeSubject
      });
      const restart = () => createDashboardService({ auth: authStatus(), repository: repo, client: bgm, clock: fixedClock });
      const service = restart();
      async function input(title: string, subjectId: number) {
        const row = (await service.getUpcomingSeason()).items.find(item => item.name === title)!;
        expect(row.id).toBeNull();
        expect(row.matchKey).toMatch(/^[a-f0-9]{64}$/);
        return { seasonKey: catalog.seasonKey, matchKey: row.matchKey!, subjectId, previousSubjectId: null };
      }
      return { service, repo, bgm, catalog, restart, input, getAnimeSubject };
    }

    it('persists across refresh, reordering and restarts without altering the remote catalog, collections or queue', async () => {
      const { service, repo, bgm, catalog, restart, input, getAnimeSubject } = fixture();
      const match = await input('第一部', 601);
      await service.saveSeasonMatch(match);
      expect(getAnimeSubject).toHaveBeenCalledExactlyOnceWith(601);
      catalog.previews.reverse();
      catalog.previews[1].airTime = '22:00';
      const after = restart();
      const result = await after.getUpcomingSeason();
      expect(result.items.find(row => row.name === '第一部')).toMatchObject({
        matchKey: match.matchKey, id: 601, manualMatch: true, action: 'add', autoWatch: false,
        airTime: '22:00', url: 'https://bgm.tv/subject/601'
      });
      expect((await after.getUpcomingSeason(0)).items.every(row => row.id === null)).toBe(true);
      expect(catalog.entries.has(601)).toBe(false);
      expect(catalog.previews).toHaveLength(2);
      expect(getAnimeSubject).toHaveBeenCalledTimes(1);
      expect(bgm.addSubjectToWishlist).not.toHaveBeenCalled();
      expect(bgm.setSubjectCollectionType).not.toHaveBeenCalled();
      expect(await repo.getSubject(601)).toBeNull();
      expect(await repo.getSetting('auto_watch_queue')).toBeNull();
      await after.addUpcomingToWishlist(601);
      await vi.waitFor(() => expect(after.getSyncStatus().state).toBe('idle'));
      expect(bgm.addSubjectToWishlist).toHaveBeenCalledExactlyOnceWith(601);
      expect(await repo.getSetting('auto_watch_queue')).toContain('"subjectId":601');
    });

    it('allows a renamed preview to reclaim its previous ID only after a new confirmation', async () => {
      const { service, input, catalog } = fixture();
      const first = await input('第一部', 601);
      await service.saveSeasonMatch(first);
      const oldTitle = catalog.previews[0];
      catalog.previews[0] = { ...oldTitle, name: '新的译名', nameCn: '新的译名' };
      const renamed = await input('新的译名', 601);
      await service.saveSeasonMatch(renamed);
      catalog.previews.push(oldTitle);
      const page = await service.getUpcomingSeason();
      expect(page.items.find(row => row.matchKey === renamed.matchKey)).toMatchObject({ id: 601, manualMatch: true });
      expect(page.items.find(row => row.matchKey === first.matchKey)).toMatchObject({ id: null });
    });

    it('uses collection status for the chosen anime and supports correcting or clearing the match', async () => {
      const { service, repo, input, getAnimeSubject } = fixture();
      const match = await input('第一部', 601);
      await repo.upsertSubject(subject({ id: 601, collectionType: 3 }));
      await service.saveSeasonMatch(match);
      expect((await service.getUpcomingSeason()).items.find(row => row.id === 601)).toMatchObject({
        collectionType: 3, action: null, actionLabel: '已在看'
      });
      await service.saveSeasonMatch({ ...match, subjectId: 602, previousSubjectId: 601 });
      await expect(service.saveSeasonMatch({ ...match, subjectId: null, previousSubjectId: 601 })).rejects.toMatchObject({ statusCode: 409 });
      expect((await service.getUpcomingSeason()).items.find(row => row.name === '第一部')?.id).toBe(602);
      await service.saveSeasonMatch({ ...match, subjectId: null, previousSubjectId: 602 });
      expect(getAnimeSubject).toHaveBeenCalledTimes(2);
      expect((await service.getUpcomingSeason()).items.find(row => row.name === '第一部')).toMatchObject({ id: null, action: null });
      await expect(service.addUpcomingToWishlist(602)).rejects.toMatchObject({ statusCode: 404 });
      expect(await repo.getSubject(601)).toMatchObject({ collectionType: 3 });
    });

    it('keeps the previous binding if a confirmed replacement fails fresh validation after preview', async () => {
      const { service, repo, input, getAnimeSubject } = fixture();
      const match = await input('第一部', 601);
      await service.saveSeasonMatch(match);
      const preview = await service.getAnimeSubject(523664);
      getAnimeSubject.mockRejectedValueOnce(Object.assign(new Error('Bangumi 条目 #523664 · 请求过于频繁'), { statusCode: 429 }));
      await expect(service.saveSeasonMatch({ ...match, subjectId: preview.id, previousSubjectId: 601 }))
        .rejects.toMatchObject({ statusCode: 429, message: expect.stringContaining('#523664') });
      expect(getAnimeSubject).toHaveBeenCalledTimes(3);
      expect((await service.getUpcomingSeason()).items.find(row => row.matchKey === match.matchKey)?.id).toBe(601);
      expect(await repo.countPendingOperations()).toBe(0);
      expect(await repo.getSetting('auto_watch_queue')).toBeNull();
    });

    it('keeps manual selections when the index catches up and restores automatic matching when cleared', async () => {
      const { service, input, catalog } = fixture();
      const first = await input('第一部', 601);
      const second = await input('第二部', 603);
      await service.saveSeasonMatch(first);
      catalog.previews.shift();
      catalog.entries.set(603, upcomingCandidate(603, { nameCn: '第一部' }));
      expect((await service.getUpcomingSeason()).items.find(row => row.nameCn === '第一部')).toMatchObject({
        id: 601, matchKey: first.matchKey, manualMatch: true
      });
      await expect(service.saveSeasonMatch(second)).rejects.toMatchObject({ statusCode: 409 });
      await service.saveSeasonMatch({ ...first, subjectId: null, previousSubjectId: 601 });
      const restored = (await service.getUpcomingSeason()).items.find(row => row.nameCn === '第一部');
      expect(restored?.id).toBe(603);
      expect(restored?.matchKey).toBeUndefined();
      await expect(service.saveSeasonMatch(first)).rejects.toMatchObject({ statusCode: 409 });
    });

    it('keeps archived previews read-only and blocks scheduling previously watched manually matched anime', async () => {
      const { input, catalog, repo, bgm, restart } = fixture();
      const first = await input('第一部', 601);
      const second = await input('第二部', 602);
      catalog.previews[0].normalPremiereDate = '2026-10-01';
      const data = [601, 602].map(subject_id => ({ subject_id, type: 2, ep_status: 12, subject: {
        id: subject_id, name: subject_id === 601 ? '第一部' : '别名', date: '2026-10-01'
      } }));
      bgm.getAnimeCollections = async (_, type) => type === 2 ? { total: 2, data } : { total: 0, data: [] };
      const after = restart();
      await expect(after.saveSeasonMatch(first)).rejects.toMatchObject({ statusCode: 409 });
      await expect(after.saveSeasonMatch({ ...first, subjectId: null, previousSubjectId: 601 })).rejects.toMatchObject({ statusCode: 409 });
      await after.saveSeasonMatch(second);
      expect((await after.getUpcomingSeason()).items.find(row => row.id === 602)).toMatchObject({
        collectionType: 2, manualMatch: true, action: null, actionLabel: '已看过'
      });
      await expect(after.addUpcomingToWishlist(602)).rejects.toMatchObject({ statusCode: 409 });
      expect(await repo.countPendingOperations()).toBe(0);
      expect(await repo.getSetting('auto_watch_queue')).toBeNull();
    });

    it('fails closed for ambiguous source titles, stale data and a mismatched lookup id', async () => {
      const { service, input, catalog, getAnimeSubject } = fixture();
      const first = await input('第一部', 601);
      catalog.previews.push({ ...catalog.previews[0], nameCn: '第一部！' });
      await expect(service.saveSeasonMatch(first)).rejects.toMatchObject({ statusCode: 409 });
      catalog.previews.pop();
      catalog.stale = true;
      await expect(service.saveSeasonMatch(first)).rejects.toMatchObject({ statusCode: 409 });
      catalog.stale = false;
      getAnimeSubject.mockResolvedValueOnce(await getAnimeSubject(999));
      await expect(service.saveSeasonMatch(first)).rejects.toMatchObject({ statusCode: 409 });
      expect((await service.getUpcomingSeason()).items.find(row => row.name === '第一部')?.id).toBeNull();
    });

    it('rejects missing, obsolete, duplicate and conflicting matches, including concurrent edits', async () => {
      const { service, input, getAnimeSubject, catalog } = fixture();
      const first = await input('第一部', 601);
      const second = await input('第二部', 601);
      await expect(service.saveSeasonMatch({ ...first, seasonKey: '2026Q3' })).rejects.toThrow();
      await expect(service.saveSeasonMatch({ ...first, seasonKey: '2020Q3' })).rejects.toThrow();
      await expect(service.saveSeasonMatch({ ...first, subjectId: 501 })).rejects.toMatchObject({ statusCode: 409 });
      getAnimeSubject.mockRejectedValueOnce(Object.assign(new Error('不是动画'), { statusCode: 400 }));
      await expect(service.saveSeasonMatch(first)).rejects.toMatchObject({ statusCode: 400 });
      const changes = await Promise.allSettled([service.saveSeasonMatch(first), service.saveSeasonMatch(second)]);
      expect(changes.filter(c => c.status === 'fulfilled')).toHaveLength(1);
      expect((await service.getUpcomingSeason()).items.filter(row => row.id === 601)).toHaveLength(1);
      catalog.previews.length = 0;
      await expect(service.saveSeasonMatch({ ...first, subjectId: 602 })).rejects.toThrow();
      await expect(service.addUpcomingToWishlist(601)).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  it('shares watched and dropped history across search and seasons without overriding pending changes', async () => {
    const catalog = upcomingCatalog();
    catalog.entries.set(503, upcomingCandidate(503));
    const getAnimeCollections = vi.fn<BangumiClient['getAnimeCollections']>(async (_, type) => {
      const ids = type === 2 ? [501, 503] : [502];
      return { total: ids.length, data: ids.map(id => ({ subject_id: id, type, ep_status: 12, subject: { id, name: '同名作品' } })) };
    });
    const service = createDashboardService({
      auth: authStatus(),
      client: client({ getAnimeCollections, getUpcomingSeasonCatalog: async () => catalog, searchAnimeSubjects: async () => [] }),
      repository: repository({ pendingSubjectIds: () => [503],
        getSubject: async id => id === 503 ? subject({ id, collectionType: 3 }) : null,
        getSetting: async key => key === 'auto_watch_queue' ? JSON.stringify([{ subjectId: 501, seasonKey: '2026Q4' }]) : null }),
      clock: () => new Date('2026-12-27T10:00:00+08:00')
    });
    const [prev, current] = await Promise.all([service.getUpcomingSeason(-1), service.getUpcomingSeason(0), service.searchAnimeSubjects('同名')]);
    for (const page of [prev, current]) {
      expect(page.items).toMatchObject([
        { id: 501, collectionType: 2, actionLabel: '已看过', action: null, autoWatch: false },
        { id: 502, collectionType: 5, actionLabel: '已抛弃', action: null },
        { id: 503, collectionType: 3, actionLabel: '已在看', action: null }
      ]);
    }
    expect(getAnimeCollections).toHaveBeenCalledTimes(2);
  });

  it('requires a unique matching premiere date and title for a read-only archived season preview', async () => {
    const date = '2026-10-06';
    const preview = (name: string, normalPremiereDate = date) => ({
      name, nameCn: '', normalPremiereDate, seasonKey: '2026Q4', image: null, airTime: '', airWeekday: null, sourceType: ''
    });
    const previews = [preview('作品 A！'), preview('作品 A', '2026-10-07'), preview('作品 B'), preview('作品 C', '')];
    const data = ['作品A', '作品 B', '作品 B', '作品 C'].map((name_cn, i) => ({
      subject_id: 601 + i, type: 2, ep_status: 12, subject: { id: 601 + i, name: 'Anime ' + i, name_cn, date }
    }));
    const service = createDashboardService({
      auth: authStatus(), repository: repository(), client: client({
        getUpcomingSeasonCatalog: async () => ({ ...upcomingCatalog(), entries: new Map(), previews }),
        getAnimeCollections: async (_, type) => type === 2 ? { total: data.length, data } : { total: 0, data: [] }
      })
    });
    const page = await service.getUpcomingSeason(0);
    expect(page.items.find(row => row.name === '作品 A！')).toMatchObject({
      id: 601, collectionType: 2, actionLabel: '已看过', action: null, url: 'https://bgm.tv/subject/601'
    });
    expect(page.items.filter(item => item.id === null)).toHaveLength(3);
  });

  it('does not offer to add an unknown title while season history is offline and recovers on retry', async () => {
    const getAnimeCollections = vi.fn<BangumiClient['getAnimeCollections']>(async () => ({ total: 0, data: [] }));
    getAnimeCollections.mockRejectedValueOnce(new Error('offline'));
    const service = createDashboardService({ auth: authStatus(),
      client: client({ getAnimeCollections, getUpcomingSeasonCatalog: async () => upcomingCatalog() }),
      repository: repository({ getSubject: async id => id === 502 ? subject({ id, collectionType: 2 }) : null }) });
    expect((await service.getUpcomingSeason(-1)).items).toMatchObject([
      { action: null, actionLabel: '收藏状态暂不可用' }, { action: null, actionLabel: '已看过' }
    ]);
    expect((await service.getUpcomingSeason(-1)).items[0].action).toBe('add');
  });

  it('returns confirmed new titles with their actions for the next Yuc quarter', async () => {
    const getUpcomingSeasonCatalog = vi.fn(async () => upcomingCatalog());
    const service = createDashboardService({
      auth: authStatus(),
      client: client({ getUpcomingSeasonCatalog }),
      repository: repository({
        getSubject: vi.fn(async (subjectId) => subjectId === 502 ? subject({ id: 502, collectionType: 1 }) : null),
        getSetting: vi.fn(async (key) => key === 'auto_watch_queue'
          ? JSON.stringify([{ subjectId: 502, seasonKey: '2026Q4' }])
          : null)
      }),
      clock: () => new Date('2026-08-31T12:00:00+08:00')
    });

    await expect(service.getUpcomingSeason()).resolves.toEqual({
      seasonKey: '2026Q4',
      available: true,
      items: [
        expect.objectContaining({ id: 501, action: 'add', actionLabel: '加入想看', autoWatch: false }),
        expect.objectContaining({ id: 502, action: null, actionLabel: '已安排开季在看', autoWatch: true })
      ]
    });
    expect(getUpcomingSeasonCatalog).toHaveBeenCalledWith('2026Q4');
  });

  it('sorts upcoming titles by actual Shanghai weekday and broadcast time with unknown slots last', async () => {
    const catalog = upcomingCatalog();
    catalog.entries = new Map([
      [503, upcomingCandidate(503, { nameCn: '时间待定' })],
      [502, upcomingCandidate(502, { nameCn: '周二较晚', normalPremiereDate: '2026-10-06', airTime: '23:30', airWeekday: 2 })],
      [501, upcomingCandidate(501, { nameCn: '周一晚间', normalPremiereDate: '2026-10-05', airTime: '22:00', airWeekday: 1 })],
      [504, upcomingCandidate(504, { nameCn: '周二较早', normalPremiereDate: '2026-10-06', airTime: '00:30', airWeekday: 2 })]
    ]);
    const service = createDashboardService({
      auth: authStatus(),
      client: client({ getUpcomingSeasonCatalog: vi.fn(async () => catalog) }),
      repository: repository(),
      clock: () => new Date('2026-08-31T12:00:00+08:00')
    });

    const result = await service.getUpcomingSeason();

    expect(result.items.map((item) => item.id)).toEqual([501, 504, 502, 503]);
    expect(result.items[1]).toMatchObject({ normalPremiereDate: '2026-10-06', airTime: '00:30', airWeekday: 2 });
  });

  it('adds a next-quarter title to the wishlist and queues its automatic start', async () => {
    const addSubjectToWishlist = vi.fn(async () => undefined);
    const setSetting = vi.fn(async () => undefined);
    const service = createDashboardService({
      auth: authStatus(),
      client: client({
        getUpcomingSeasonCatalog: vi.fn(async () => upcomingCatalog()),
        addSubjectToWishlist
      }),
      repository: repository({ setSetting }),
      clock: () => new Date('2026-08-31T12:00:00+08:00')
    });

    await expect(service.addUpcomingToWishlist(501)).resolves.toMatchObject({ state: 'running' });
    await vi.waitFor(() => expect(service.getSyncStatus().state).toBe('idle'));

    expect(addSubjectToWishlist).toHaveBeenCalledWith(501);
    expect(setSetting).toHaveBeenCalledWith('auto_watch_queue', JSON.stringify([
      { subjectId: 501, seasonKey: '2026Q4' }
    ]));
  });

  it('moves a scheduled wishlist title into the watching dashboard when its season starts', async () => {
    let now = new Date('2026-08-31T12:00:00+08:00');
    let remoteCollectionType: 1 | 3 | null = null;
    let savedSubject: SubjectRow | null = null;
    const settings = new Map<string, string>();
    const setSubjectCollectionType = vi.fn(async (_subjectId: number, type: 2 | 3 | 4 | 5) => {
      remoteCollectionType = type === 3 ? 3 : remoteCollectionType;
    });
    const testRepository = repository({
      getSetting: vi.fn(async (key) => settings.get(key) ?? null),
      setSetting: vi.fn(async (key, value) => { settings.set(key, value); }),
      getSubject: vi.fn(async () => savedSubject),
      upsertSubject: vi.fn(async (input) => { savedSubject = subject(input); }),
      listSubjectsByMode: vi.fn(async (mode, types) =>
        savedSubject && savedSubject.plannerMode === mode && types.includes(savedSubject.collectionType)
          ? [dashboardSubject(savedSubject)]
          : [])
    });
    const service = createDashboardService({
      auth: authStatus(),
      client: client({
        getUpcomingSeasonCatalog: vi.fn(async () => upcomingCatalog()),
        addSubjectToWishlist: vi.fn(async () => { remoteCollectionType = 1; }),
        setSubjectCollectionType,
        getAnimeCollections: vi.fn(async (_username, type) => ({
          total: remoteCollectionType === type ? 1 : 0,
          data: remoteCollectionType === type ? [{
            subject_id: 501,
            type,
            ep_status: 0,
            subject: { id: 501, name: 'Title 501', name_cn: '新番一', date: '2026-10-05', eps: 12, images: {} }
          }] : []
        })),
        getSubjectEpisodes: vi.fn(async () => ({ total: 0, data: [] })),
        getBroadcastCatalog: vi.fn(async () => seasonCatalog(now < new Date('2026-10-01T00:00:00+08:00') ? '2026Q3' : '2026Q4'))
      }),
      repository: testRepository,
      clock: () => now
    });

    await service.addUpcomingToWishlist(501);
    await vi.waitFor(() => expect(service.getSyncStatus().state).toBe('idle'));
    expect(settings.get('auto_watch_queue')).toBe('[{"subjectId":501,"seasonKey":"2026Q4"}]');
    expect(remoteCollectionType).toBe(1);

    now = new Date('2026-10-01T12:00:00+08:00');
    await service.syncNow();

    expect(setSubjectCollectionType).toHaveBeenCalledWith(501, 3);
    expect(settings.get('auto_watch_queue')).toBe('[]');
    expect((await service.getDashboard()).subjects).toEqual([expect.objectContaining({ id: 501, collectionType: 3, plannerMode: 'seasonal' })]);
  });

  it('moves corrected broadcasts to the corrected weekday and identifies the source', async () => {
    const service = createDashboardService({
      auth: authStatus(),
      client: client({
        getCalendar: vi.fn(async () => [
          {
            weekday: { en: 'Sat', cn: '星期六', ja: '土耀日', id: 6 },
            items: [{
              id: 501,
              name: 'Corrected Anime',
              nameCn: '校正番剧',
              url: 'https://bgm.tv/subject/501',
              airDate: '2026-07-18',
              airTime: '23:30',
              airWeekday: 6,
              image: null,
              ratingScore: null,
              rank: null,
              collectionDoing: null,
              scheduleSource: 'Yuc Wiki' as const
            }]
          },
          { weekday: { en: 'Sun', cn: '星期日', ja: '日耀日', id: 7 }, items: [] }
        ])
      }),
      repository: repository({
        listBroadcastOverrides: vi.fn(async () => [{
          subjectId: 501,
          airDate: '2026-07-19',
          airTime: '01:30',
          dateShiftDays: 1,
          updatedAt: '2026-07-30'
        }])
      })
    });

    const days = await service.getCalendar();

    expect(days.find((day) => day.weekday.id === 6)?.items).toEqual([]);
    expect(days.find((day) => day.weekday.id === 7)?.items).toEqual([
      expect.objectContaining({
        id: 501,
        airDate: '2026-07-19',
        airTime: '01:30',
        scheduleSource: '本地修正',
        baseScheduleSource: 'Yuc Wiki',
        isLocalOverride: true,
        localDateShiftDays: 1
      })
    ]);
  });

  it('snoozes a seasonal reminder until the next Shanghai date', async () => {
    const snoozeEpisodeUntil = vi.fn(async () => undefined);
    const service = createDashboardService({
      auth: authStatus(),
      client: client(),
      repository: repository({
        getEpisode: vi.fn(async () => episode()),
        getSubject: vi.fn(async () => subject({ plannerMode: 'seasonal' })),
        snoozeEpisodeUntil
      }),
      clock: fixedClock
    });

    await service.snoozeEpisodeUntilTomorrow(11);

    expect(snoozeEpisodeUntil).toHaveBeenCalledWith(11, '2026-07-20');
  });

  it.each([
    ['watched', { collectionType: 2 }],
    ['special', { episodeType: 1 }],
    ['unaired', { airdate: '2026-07-20' }],
    ['dismissed', { dismissedAt: '2026-07-19T00:00:00+08:00' }],
    ['already snoozed', { snoozedUntil: '2026-07-20' }]
  ])('rejects snoozing a %s episode that is not a pending reminder', async (_label, overrides) => {
    const snoozeEpisodeUntil = vi.fn(async () => undefined);
    const service = createDashboardService({
      auth: authStatus(),
      client: client(),
      repository: repository({
        getEpisode: vi.fn(async () => episode(overrides)),
        getSubject: vi.fn(async () => subject({ plannerMode: 'seasonal' })),
        snoozeEpisodeUntil
      }),
      clock: fixedClock
    });

    await expect(service.snoozeEpisodeUntilTomorrow(11)).rejects.toMatchObject({ statusCode: 400 });
    expect(snoozeEpisodeUntil).not.toHaveBeenCalled();
  });

  it('keeps backlog, wishlist, held, and completed titles out of the seasonal dashboard', async () => {
    const seasonalEpisode = episode({ id: 11, subjectId: 1, airdate: '2026-07-19' });
    const seasonal = dashboardSubject({ id: 1, plannerMode: 'seasonal', collectionType: 3, unwatchedMainEpisodes: [seasonalEpisode] });
    const listSubjectsByMode = vi.fn(async () => [seasonal]);
    const listEpisodes = vi.fn();
    const service = createDashboardService({
      auth: authStatus(),
      client: client(),
      repository: repository({
        listEpisodes,
        listSubjectsByMode
      }),
      clock: fixedClock
    });

    const dashboard = await service.getDashboard();
    expect(dashboard.pendingEpisodes).toEqual([seasonalEpisode]);
    expect(dashboard.subjects).toHaveLength(1);
    expect(dashboard.subjects[0]).toMatchObject({ id: seasonal.id, plannerMode: 'seasonal' });
    expect(dashboard.subjects[0]).not.toHaveProperty('mainEpisodes');
    expect(dashboard.subjects[0]).not.toHaveProperty('unwatchedMainEpisodes');
    expect(listSubjectsByMode).toHaveBeenCalledWith('seasonal', [3]);
    expect(listEpisodes).not.toHaveBeenCalled();
  });

  it.each([true, false])('hides fully watched seasonal titles without changing their collection (known total: %s)', async (totalEpisodesKnown) => {
    const db = repository();
    const service = createDashboardService({ auth: authStatus(), client: client(), repository: db, clock: fixedClock });
    const title = subject({ plannerMode: 'seasonal', totalEpisodesKnown, epStatus: 2 });
    const watched = [episode({ collectionType: 2 }), episode({ id: 12, ep: 2, sort: 2, collectionType: 2 })];
    await db.upsertSubject(title);
    await db.replaceSubjectEpisodes(1, watched);

    expect((await service.getDashboard()).subjects).toEqual([]);
    expect(await db.getSubject(1)).toMatchObject({ collectionType: 3, epStatus: 2, completedAt: null });

    await db.markEpisodeUnwatched(11);
    expect((await service.getDashboard()).subjects).toMatchObject([{ id: 1, nextEpisode: { id: 11 } }]);
    await db.markEpisodeWatched(11);
    expect((await service.getDashboard()).subjects).toEqual([]);

    await db.upsertSubject({ ...title, eps: 3 });
    expect((await service.getDashboard()).subjects).toMatchObject([{ id: 1, nextEpisode: null }]);
    await db.replaceSubjectEpisodes(1, [...watched, episode({ id: 13, ep: 3, sort: 3 })]);
    expect((await service.getDashboard()).subjects).toMatchObject([{ id: 1, nextEpisode: { id: 13 } }]);
  });

  it('deduplicates concurrent manual sync requests', async () => {
    let releaseSync!: () => void;
    let resolveSyncStarted: (() => void) | null = null;
    const syncStarted = new Promise<void>((resolve) => {
      resolveSyncStarted = resolve;
    });
    const getAnimeCollections = vi.fn(
      async (_username: string, type: 1 | 3 | 4) => {
        if (type !== 1) return { total: 0, data: [] };
        return new Promise<{ total: number; data: [] }>((resolve) => {
          releaseSync = () => resolve({ total: 0, data: [] });
          resolveSyncStarted?.();
        });
      }
    );
    const service = createDashboardService({
      auth: authStatus(),
      client: client({ getAnimeCollections }),
      repository: repository()
    });

    const first = service.syncNow();
    const second = service.syncNow();
    await syncStarted;
    releaseSync();

    await expect(Promise.all([first, second])).resolves.toEqual([
      { subjectsSynced: 0, episodesSynced: 0, mode: 'incremental', changedSubjectIds: [], durationMs: expect.any(Number) },
      { subjectsSynced: 0, episodesSynced: 0, mode: 'incremental', changedSubjectIds: [], durationMs: expect.any(Number) }
    ]);
    expect(getAnimeCollections).toHaveBeenCalledTimes(3);
  });

  it('starts a background sync and reports progress without making the caller wait', async () => {
    let reportProgress!: (progress: SyncProgress) => void;
    let finishSync!: () => void;
    const syncCollections = vi.fn(async (input: { onProgress?: (progress: SyncProgress) => void }) => {
      reportProgress = input.onProgress!;
      await new Promise<void>((resolve) => {
        finishSync = resolve;
      });
      return { subjectsSynced: 4, episodesSynced: 48 };
    });
    const service = createDashboardService({
      auth: authStatus(),
      client: client(),
      repository: repository(),
      clock: () => new Date('2026-07-30T12:00:00.000Z'),
      syncCollections: syncCollections as never
    });

    expect(service.startSync()).toMatchObject({
      state: 'running',
      processedSubjects: 0,
      totalSubjects: 0
    });

    await vi.waitFor(() => expect(syncCollections).toHaveBeenCalledOnce());
    reportProgress({ processedSubjects: 2, totalSubjects: 4 });
    expect(service.getSyncStatus()).toMatchObject({
      state: 'running',
      processedSubjects: 2,
      totalSubjects: 4
    });

    finishSync();
    await expect(service.syncNow()).resolves.toEqual({ subjectsSynced: 4, episodesSynced: 48 });
    expect(service.getSyncStatus()).toMatchObject({
      state: 'idle',
      processedSubjects: 4,
      totalSubjects: 4,
      result: { subjectsSynced: 4, episodesSynced: 48 }
    });
  });

  it('stores and throws a readable sync error for transient Bangumi failures', async () => {
    const setSetting = vi.fn(async () => undefined);
    const service = createDashboardService({
      auth: authStatus(),
      client: client({
        getAnimeCollections: vi.fn(async () => {
          throw new TypeError('fetch failed');
        })
      }),
      repository: repository({ setSetting })
    });

    await expect(service.syncNow()).rejects.toMatchObject({
      message: '无法连接 Bangumi，请检查网络后重试',
      statusCode: 502,
      expose: true
    });
    expect(setSetting).toHaveBeenCalledWith('last_error', '无法连接 Bangumi，请检查网络后重试');
    expect(service.getSyncStatus()).toMatchObject({
      state: 'error',
      error: '无法连接 Bangumi，请检查网络后重试'
    });
  });

  it('auto-completes only known totals with enough fetched and watched progress episodes', () => {
    const complete = [episode({ id: 11, collectionType: 2 }), episode({ id: 12, sort: 2, ep: 2, collectionType: 2 })];

    expect(canAutoComplete(subject(), complete)).toBe(true);
    expect(canAutoComplete(subject({ totalEpisodesKnown: false }), complete)).toBe(false);
    expect(canAutoComplete(subject({ eps: 3 }), complete)).toBe(false);
    expect(canAutoComplete(subject(), [complete[0], { ...complete[1], collectionType: 0 }])).toBe(false);
    expect(canAutoComplete(subject(), [...complete, episode({ id: 99, episodeType: 1, collectionType: 0 })])).toBe(true);
    expect(canAutoComplete(
      subject({ eps: 3 }),
      [...complete, episode({ id: 13, episodeType: 1, sort: 3, ep: 0, collectionType: 2 })]
    )).toBe(true);
    expect(canAutoComplete(
      subject({ eps: 4 }),
      [
        ...complete,
        episode({ id: 13, episodeType: 1, sort: 3, ep: 0, collectionType: 2 }),
        episode({ id: 14, episodeType: 1, sort: 4, ep: 0, collectionType: 2 })
      ]
    )).toBe(false);
  });

  it.each([
    [true, '2026-07-01', 'seasonal'],
    [false, '2026-07-01', 'backlog'],
    [false, '2026-07-19', 'seasonal']
  ] as const)('starts a wishlist title and syncs it into the correct planning mode', async (isActive, subjectDate, plannerMode) => {
    const setSubjectCollectionType = vi.fn(async () => undefined);
    const getAnimeCollections = vi.fn(async (_username: string, type: 1 | 3 | 4) => ({
      total: type === 3 ? 1 : 0,
      data: type === 3 ? [{
        subject_id: 1,
        type: 3,
        ep_status: 0,
        subject: { id: 1, name: 'Test Anime', eps: 2, date: subjectDate }
      }] : []
    }));
    const upsertSubject = vi.fn(async () => undefined);
    const service = createDashboardService({
      auth: authStatus(),
      client: client({
        setSubjectCollectionType,
        getAnimeCollections,
        getSubjectEpisodes: vi.fn(async () => ({ total: 0, data: [] })),
        getBroadcastCatalog: vi.fn(async () => seasonCatalog('2026Q3', isActive ? 1 : 999))
      }),
      repository: repository({ upsertSubject, getSubject: vi.fn(async () => subject({ collectionType: 1, plannerMode: null })) }),
      clock: () => new Date('2026-07-19T04:00:00.000Z')
    });

    await expect(service.startSubject(1)).resolves.toMatchObject({ state: 'running' });

    await vi.waitFor(() => expect(service.getSyncStatus().state).toBe('idle'));
    expect(setSubjectCollectionType).toHaveBeenCalledWith(1, 3);
    expect(setSubjectCollectionType.mock.invocationCallOrder[0]).toBeLessThan(getAnimeCollections.mock.invocationCallOrder[0]);
    expect(upsertSubject).toHaveBeenCalledWith(expect.objectContaining({ id: 1, collectionType: 3, plannerMode }));
  });

  it('offers tracking for a reserved early premiere in wishlist and search before the next sync', async () => {
    const db = repository();
    const title = subject({ collectionType: 1, plannerMode: null, airDate: '2026-12-27' });
    await db.upsertSubject(title);
    await db.upsertSubject({ ...title, id: 2 });
    await db.setSetting('auto_watch_queue', JSON.stringify([{ subjectId: 1, seasonKey: '2027Q1' }]));
    const service = createDashboardService({
      auth: authStatus(), repository: db, clock: () => new Date('2026-12-27T17:00:00+08:00'),
      client: client({ searchAnimeSubjects: async () => [{ ...title, airDate: '2026-12-27' }] })
    });
    const { items } = await service.getWishlist('', null);
    expect(items.find(row => row.id === 1)).toMatchObject({ isUpcoming: false, isCurrentSeason: true });
    expect(items.find(row => row.id === 2)).toMatchObject({ isCurrentSeason: false });
    expect(await service.searchAnimeSubjects('测试')).toMatchObject([{ watchAction: 'start', watchActionLabel: '开始追番' }]);
  });

  it('keeps an upcoming wishlist title in wishlist when start is requested', async () => {
    const setSubjectCollectionType = vi.fn(async () => undefined);
    const syncCollections = vi.fn(async () => ({ subjectsSynced: 1, episodesSynced: 0 }));
    const service = createDashboardService({
      auth: authStatus(),
      client: client({ setSubjectCollectionType }),
      repository: repository({
        getSubject: vi.fn(async () => subject({
          collectionType: 1,
          plannerMode: null,
          ...{ airDate: '2026-08-01' }
        }))
      }),
      clock: () => new Date('2026-07-19T04:00:00.000Z'),
      syncCollections
    });

    await expect(service.startSubject(1)).rejects.toMatchObject({
      message: '尚未播出，已保留在想看',
      statusCode: 400
    });
    expect(setSubjectCollectionType).not.toHaveBeenCalled();
    expect(syncCollections).not.toHaveBeenCalled();
  });

  it('never promotes an old wishlist title during sync alone', async () => {
    const setSubjectCollectionType = vi.fn(async () => undefined);
    const upsertSubject = vi.fn(async () => undefined);
    const service = createDashboardService({
      auth: authStatus(),
      client: client({
        setSubjectCollectionType,
        getAnimeCollections: vi.fn(async (_username, type) => ({
          total: type === 1 ? 1 : 0,
          data: type === 1 ? [{
            subject_id: 1,
            type: 1,
            ep_status: 0,
            subject: { id: 1, name: 'Old Wishlist', eps: 12, date: '2024-01-01' }
          }] : []
        }))
      }),
      repository: repository({ upsertSubject }),
      clock: () => new Date('2026-07-19T04:00:00.000Z')
    });

    await service.syncNow();

    expect(setSubjectCollectionType).not.toHaveBeenCalled();
    expect(upsertSubject).toHaveBeenCalledWith(expect.objectContaining({ collectionType: 1, plannerMode: null }));
  });

  it('pauses a backlog title remotely before local state without scheduling', async () => {
    const events: string[] = [];
    const setSubjectCollectionType = vi.fn(async () => { events.push('remote'); });
    const setSubjectState = vi.fn(async () => { events.push('local'); });
    const deleteBacklogTask = vi.fn(async () => { events.push('delete task'); });
    const rebuildPlan = vi.fn(async () => { events.push('replan'); });
    const service = createDashboardService({
      auth: authStatus(),
      client: client({ setSubjectCollectionType }),
      repository: repository({
        getSubject: vi.fn(async () => subject()),
        listBacklogTasks: vi.fn(async () => [backlogTask()]),
        deleteBacklogTask,
        setSubjectState
      }),
      rebuildPlan,
      clock: fixedClock
    });

    await service.pauseBacklogSubject(1);

    expect(events).toEqual(['remote', 'local']);
    expect(setSubjectCollectionType).toHaveBeenCalledWith(1, 4);
    expect(setSubjectState).toHaveBeenCalledWith(1, {
      collectionType: 4,
      plannerMode: 'backlog',
      completedAt: null
    });
    expect(rebuildPlan).not.toHaveBeenCalled();
    expect(deleteBacklogTask).not.toHaveBeenCalled();
  });

  it('resumes a held title as backlog without scheduling', async () => {
    const setSubjectCollectionType = vi.fn(async () => undefined);
    const setSubjectState = vi.fn(async () => undefined);
    const rebuildPlan = vi.fn(async () => undefined);
    const service = createDashboardService({
      auth: authStatus(),
      client: client({ setSubjectCollectionType }),
      repository: repository({ getSubject: vi.fn(async () => subject({ collectionType: 4 })), setSubjectState }),
      rebuildPlan,
      clock: fixedClock
    });

    await service.resumeBacklogSubject(1);

    expect(setSubjectCollectionType).toHaveBeenCalledWith(1, 3);
    expect(setSubjectState).toHaveBeenCalledWith(1, {
      collectionType: 3,
      plannerMode: 'backlog',
      completedAt: null
    });
    expect(rebuildPlan).not.toHaveBeenCalled();
  });

  it.each([
    ['holdSubject', subject({ plannerMode: 'seasonal', collectionType: 3 }), 4, 'seasonal'],
    ['resumeHeldSubject', subject({ plannerMode: 'backlog', collectionType: 4 }), 3, 'backlog'],
    ['dropSubject', subject({ plannerMode: 'seasonal', collectionType: 3 }), 5, 'seasonal']
  ] as const)('%s preserves the planning origin while changing Bangumi state', async (action, storedSubject, collectionType, plannerMode) => {
    const setSubjectCollectionType = vi.fn(async () => undefined);
    const setSubjectState = vi.fn(async () => undefined);
    const rebuildPlan = vi.fn(async () => undefined);
    const service = createDashboardService({
      auth: authStatus(),
      client: client({ setSubjectCollectionType }),
      repository: repository({ getSubject: vi.fn(async () => storedSubject), setSubjectState }),
      rebuildPlan,
      clock: fixedClock
    });

    await service[action](1);

    expect(setSubjectCollectionType).toHaveBeenCalledWith(1, collectionType);
    expect(setSubjectState).toHaveBeenCalledWith(1, { collectionType, plannerMode, completedAt: null });
    expect(rebuildPlan).not.toHaveBeenCalled();
  });

  it('returns all held titles with seasonal titles first', async () => {
    const backlog = dashboardSubject({ id: 1, plannerMode: 'backlog', collectionType: 4 });
    const seasonal = dashboardSubject({ id: 2, plannerMode: 'seasonal', collectionType: 4 });
    const listSubjectsByCollection = vi.fn(async () => [backlog, seasonal]);
    const service = createDashboardService({
      auth: authStatus(),
      client: client(),
      repository: repository({ listSubjectsByCollection })
    });

    await expect(service.getHeldSubjects()).resolves.toEqual([seasonal, backlog]);
    expect(listSubjectsByCollection).toHaveBeenCalledWith([4]);
  });

  it.each([
    ['pause', subject({ plannerMode: 'seasonal', collectionType: 3 })],
    ['pause', subject({ plannerMode: 'backlog', collectionType: 4 })],
    ['resume', subject({ plannerMode: 'seasonal', collectionType: 4 })],
    ['resume', subject({ plannerMode: 'backlog', collectionType: 3 })]
  ] as const)('rejects %s when the subject is not in the required backlog state', async (action, storedSubject) => {
    const setSubjectCollectionType = vi.fn(async () => undefined);
    const setSubjectState = vi.fn(async () => undefined);
    const rebuildPlan = vi.fn(async () => undefined);
    const service = createDashboardService({
      auth: authStatus(),
      client: client({ setSubjectCollectionType }),
      repository: repository({ getSubject: vi.fn(async () => storedSubject), setSubjectState }),
      rebuildPlan,
      clock: fixedClock
    });

    const operation = action === 'pause'
      ? service.pauseBacklogSubject(1)
      : service.resumeBacklogSubject(1);
    await expect(operation).rejects.toMatchObject({ statusCode: 400 });

    expect(setSubjectCollectionType).not.toHaveBeenCalled();
    expect(setSubjectState).not.toHaveBeenCalled();
    expect(rebuildPlan).not.toHaveBeenCalled();
  });

  it('marks the final main episode before completing the subject without scheduling', async () => {
    const events: string[] = [];
    const markEpisodesWatched = vi.fn(async () => { events.push('remote episode'); });
    const markEpisodeWatched = vi.fn(async () => { events.push('local episode'); });
    const setSubjectCollectionType = vi.fn(async () => { events.push('remote subject'); });
    const setSubjectState = vi.fn(async () => { events.push('local subject'); });
    const rebuildPlan = vi.fn(async () => { events.push('replan'); });
    const service = createDashboardService({
      auth: authStatus(),
      client: client({ markEpisodesWatched, setSubjectCollectionType }),
      repository: repository({
        getEpisode: vi.fn(async () => episode({ id: 12, sort: 2, ep: 2 })),
        getSubject: vi.fn(async () => subject()),
        listEpisodes: vi.fn(async () => [
          episode({ id: 11, collectionType: 2 }),
          episode({ id: 12, sort: 2, ep: 2, collectionType: 2 })
        ]),
        markEpisodeWatched,
        setSubjectState
      }),
      rebuildPlan,
      clock: fixedClock
    });

    await service.markEpisodeWatched(12);

    expect(events).toEqual(['remote episode', 'local episode', 'remote subject', 'local subject']);
    expect(setSubjectCollectionType).toHaveBeenCalledWith(1, 2);
    expect(setSubjectState).toHaveBeenCalledWith(1, {
      collectionType: 2,
      plannerMode: 'backlog',
      completedAt: '2026-07-19T04:00:00.000Z'
    });
    expect(rebuildPlan).not.toHaveBeenCalled();
  });

  it('records a watched episode without touching legacy tasks or scheduling', async () => {
    const deleteBacklogTask = vi.fn(async () => undefined);
    const rebuildPlan = vi.fn(async () => undefined);
    const service = createDashboardService({
      auth: authStatus(),
      client: client({ markEpisodesWatched: vi.fn(async () => undefined) }),
      repository: repository({
        getEpisode: vi.fn(async () => episode()),
        listBacklogTasks: vi.fn(async () => [backlogTask()]),
        markEpisodeWatched: vi.fn(async () => undefined),
        deleteBacklogTask
      }),
      rebuildPlan,
      clock: fixedClock
    });

    await service.markEpisodeWatched(11);

    expect(deleteBacklogTask).not.toHaveBeenCalled();
    expect(rebuildPlan).not.toHaveBeenCalled();
  });

  it.each([
    [subject({ totalEpisodesKnown: false }), [episode({ id: 11, collectionType: 2 }), episode({ id: 12, sort: 2, ep: 2, collectionType: 2 })]],
    [subject({ eps: 3 }), [episode({ id: 11, collectionType: 2 }), episode({ id: 12, sort: 2, ep: 2, collectionType: 2 })]],
    [subject(), [episode({ id: 11, collectionType: 2 }), episode({ id: 12, sort: 2, ep: 2, collectionType: 0 })]]
  ])('does not auto-complete when the known-total predicate fails', async (storedSubject, episodes) => {
    const setSubjectCollectionType = vi.fn(async () => undefined);
    const rebuildPlan = vi.fn(async () => undefined);
    const service = createDashboardService({
      auth: authStatus(),
      client: client({ setSubjectCollectionType }),
      repository: repository({
        getEpisode: vi.fn(async () => episode({ id: 12, sort: 2, ep: 2 })),
        getSubject: vi.fn(async () => storedSubject),
        listEpisodes: vi.fn(async () => episodes),
        markEpisodeWatched: vi.fn(async () => undefined)
      }),
      rebuildPlan,
      clock: fixedClock
    });

    await service.markEpisodeWatched(12);

    expect(setSubjectCollectionType).not.toHaveBeenCalledWith(1, 2);
    expect(rebuildPlan).not.toHaveBeenCalled();
  });

  it('does not change SQLite when the episode write fails remotely', async () => {
    const markEpisodeWatched = vi.fn(async () => undefined);
    const rebuildPlan = vi.fn(async () => undefined);
    const service = createDashboardService({
      auth: authStatus(),
      client: client({ markEpisodesWatched: vi.fn(async () => { throw new Error('remote failed'); }) }),
      repository: repository({ getEpisode: vi.fn(async () => episode()), markEpisodeWatched }),
      rebuildPlan,
      clock: fixedClock
    });

    await expect(service.markEpisodeWatched(11)).rejects.toThrow('remote failed');

    expect(markEpisodeWatched).not.toHaveBeenCalled();
    expect(rebuildPlan).not.toHaveBeenCalled();
  });

  it('does not mark a subject complete when the remote completion write fails', async () => {
    const setSubjectState = vi.fn(async () => undefined);
    const rebuildPlan = vi.fn(async () => undefined);
    const service = createDashboardService({
      auth: authStatus(),
      client: client({
        setSubjectCollectionType: vi.fn(async () => { throw new Error('completion failed'); })
      }),
      repository: repository({
        getEpisode: vi.fn(async () => episode({ id: 12, sort: 2, ep: 2 })),
        getSubject: vi.fn(async () => subject()),
        listEpisodes: vi.fn(async () => [
          episode({ id: 11, collectionType: 2 }),
          episode({ id: 12, sort: 2, ep: 2, collectionType: 2 })
        ]),
        markEpisodeWatched: vi.fn(async () => undefined),
        setSubjectState
      }),
      rebuildPlan,
      clock: fixedClock
    });

    await expect(service.markEpisodeWatched(12)).rejects.toThrow('completion failed');

    expect(setSubjectState).not.toHaveBeenCalled();
    expect(rebuildPlan).not.toHaveBeenCalled();
  });

  it('reopens a completed subject in its existing planner mode', async () => {
    const events: string[] = [];
    const setSubjectCollectionType = vi.fn(async () => { events.push('remote subject'); });
    const setSubjectState = vi.fn(async () => { events.push('local subject'); });
    const rebuildPlan = vi.fn(async () => { events.push('replan'); });
    const service = createDashboardService({
      auth: authStatus(),
      client: client({
        markEpisodesUnwatched: vi.fn(async () => { events.push('remote episode'); }),
        setSubjectCollectionType
      }),
      repository: repository({
        getEpisode: vi.fn(async () => episode({ collectionType: 2 })),
        getSubject: vi.fn(async () => subject({ collectionType: 2, plannerMode: 'backlog', completedAt: '2026-07-18' })),
        markEpisodeUnwatched: vi.fn(async () => { events.push('local episode'); }),
        setSubjectState
      }),
      rebuildPlan,
      clock: fixedClock
    });

    await service.markEpisodeUnwatched(11);

    expect(events).toEqual(['remote episode', 'local episode', 'remote subject', 'local subject']);
    expect(setSubjectCollectionType).toHaveBeenCalledWith(1, 3);
    expect(setSubjectState).toHaveBeenCalledWith(1, {
      collectionType: 3,
      plannerMode: 'backlog',
      completedAt: null
    });
  });

  it('manually completes only a subject with an unknown total', async () => {
    const setSubjectCollectionType = vi.fn(async () => undefined);
    const setSubjectState = vi.fn(async () => undefined);
    const rebuildPlan = vi.fn(async () => undefined);
    const service = createDashboardService({
      auth: authStatus(),
      client: client({ setSubjectCollectionType }),
      repository: repository({
        getSubject: vi.fn(async () => subject({ totalEpisodesKnown: false })),
        setSubjectState
      }),
      rebuildPlan,
      clock: fixedClock
    });

    await service.completeBacklogSubject(1);

    expect(setSubjectCollectionType).toHaveBeenCalledWith(1, 2);
    expect(setSubjectState).toHaveBeenCalledWith(1, {
      collectionType: 2,
      plannerMode: 'backlog',
      completedAt: '2026-07-19T04:00:00.000Z'
    });
    expect(rebuildPlan).not.toHaveBeenCalled();
  });

  it('rejects manual completion when the total is known', async () => {
    const setSubjectCollectionType = vi.fn(async () => undefined);
    const setSubjectState = vi.fn(async () => undefined);
    const service = createDashboardService({
      auth: authStatus(),
      client: client({ setSubjectCollectionType }),
      repository: repository({ getSubject: vi.fn(async () => subject()), setSubjectState }),
      rebuildPlan: vi.fn(async () => undefined),
      clock: fixedClock
    });

    await expect(service.completeBacklogSubject(1)).rejects.toMatchObject({ statusCode: 400 });

    expect(setSubjectCollectionType).not.toHaveBeenCalled();
    expect(setSubjectState).not.toHaveBeenCalled();
  });

  it('rejects manual backlog completion for a seasonal title', async () => {
    const setSubjectCollectionType = vi.fn(async () => undefined);
    const setSubjectState = vi.fn(async () => undefined);
    const service = createDashboardService({
      auth: authStatus(),
      client: client({ setSubjectCollectionType }),
      repository: repository({
        getSubject: vi.fn(async () => subject({ plannerMode: 'seasonal', totalEpisodesKnown: false })),
        setSubjectState
      }),
      rebuildPlan: vi.fn(async () => undefined),
      clock: fixedClock
    });

    await expect(service.completeBacklogSubject(1)).rejects.toMatchObject({ statusCode: 400 });

    expect(setSubjectCollectionType).not.toHaveBeenCalled();
    expect(setSubjectState).not.toHaveBeenCalled();
  });

  it.each(['swapBacklogTask', 'skipBacklogToday', 'replanBacklogToday'] as const)(
    'rejects retired %s actions without mutating old planner data', async (action) => {
      const stored = repository();
      const rebuildPlan = vi.fn(async () => undefined);
      const service = createDashboardService({ auth: authStatus(), client: client(), repository: stored, rebuildPlan });

      const operation = action === 'swapBacklogTask' ? service[action](11) : service[action]();
      await expect(operation).rejects.toMatchObject({ statusCode: 410 });

      expect(stored.replaceBacklogTasks).not.toHaveBeenCalled();
      expect(stored.deleteBacklogTask).not.toHaveBeenCalled();
      expect(stored.skipBacklogDate).not.toHaveBeenCalled();
      expect(rebuildPlan).not.toHaveBeenCalled();
    }
  );

  it('builds the backlog read model and trims wishlist queries with the injected Shanghai clock', async () => {
    const todayTask = backlogTask({ plannedDate: '2026-07-19' });
    const futureTask = backlogTask({ id: 2, episodeId: 12, plannedDate: '2026-07-20', slot: 0 });
    const active = dashboardSubject({ unwatchedMainEpisodeCount: 2 });
    const held = dashboardSubject({ id: 2, collectionType: 4 });
    const completed = dashboardSubject({ id: 3, collectionType: 2, completedAt: '2026-07-18' });
    const seasonalEpisode = episode({ id: 90, subjectId: 9, airdate: '2026-07-20', collectionType: 2 });
    const seasonal = dashboardSubject({ id: 9, plannerMode: 'seasonal', mainEpisodes: [seasonalEpisode] });
    const listWishlist = vi.fn(async () => ({ items: [], years: [2026] }));
    const service = createDashboardService({
      auth: authStatus(),
      client: client(),
      repository: repository({
        listBacklogTasks: vi.fn(async () => [todayTask, futureTask]),
        listSubjectsByMode: vi.fn(async (mode, types) => {
          if (mode === 'seasonal') return [seasonal];
          return [active, held, completed].filter((item) => types.includes(item.collectionType));
        }),
        listWishlist
      }),
      clock: fixedClock
    });

    const backlog = await service.getBacklog();
    expect(backlog).toMatchObject({
      today: '2026-07-19',
      todayTasks: [],
      active: [active],
      held: [held],
      completed: [completed],
      estimatedCompletionDate: null
    });
    expect(backlog.futureDays).toEqual([]);
    expect(backlog.recent).toEqual([]);
    await expect(service.getWishlist('  title  ', 2026)).resolves.toEqual({ items: [], years: [2026] });
    expect(listWishlist).toHaveBeenCalledWith('title', 2026);
  });
});

function authStatus() {
  return {
    createAuthorizationUrl: vi.fn(),
    handleCallback: vi.fn(),
    getAccessToken: vi.fn(),
    getAuthStatus: vi.fn(async () => ({
      authenticated: true,
      username: 'sai',
      nickname: 'Sai',
      lastSyncAt: null
    }))
  };
}

function client(overrides: Partial<BangumiClient> = {}): BangumiClient {
  return {
    getMe: vi.fn(),
    getCalendar: vi.fn(async () => []),
    getAnimeCollections: vi.fn(async () => ({ total: 0, data: [] })),
    getSubjectEpisodes: vi.fn(async () => ({ total: 0, data: [] })),
    getBroadcastCatalog: vi.fn(async () => seasonCatalog('2026Q3')),
    markEpisodesWatched: vi.fn(),
    markEpisodesUnwatched: vi.fn(),
    setSubjectCollectionType: vi.fn(),
    addSubjectToWatching: vi.fn(),
    addSubjectToWishlist: vi.fn(),
    searchAnimeSubjects: vi.fn(),
    ...overrides
  };
}

function upcomingCatalog() {
  return {
    seasonKey: '2026Q4',
    available: true,
    entries: new Map([
      [501, upcomingCandidate(501, { nameCn: '新番一', sourceType: '原创' })],
      [502, upcomingCandidate(502, { nameCn: '新番二', sourceType: '漫改' })]
    ])
  };
}

function upcomingCandidate(id: number, overrides: Record<string, unknown> = {}) {
  return {
    subjectId: id,
    name: `Title ${id}`,
    nameCn: `新番 ${id}`,
    image: `${id}.jpg`,
    seasonKey: '2026Q4',
    sourceType: '原创',
    normalPremiereDate: '',
    airTime: '',
    airWeekday: null,
    ...overrides
  };
}

function seasonCatalog(seasonKey: '2026Q3' | '2026Q4', subjectId = seasonKey === '2026Q4' ? 501 : 999) {
  return {
    schedules: new Map(),
    seasonWindow: {
      currentSeasonKey: seasonKey,
      previousSeasonKey: seasonKey === '2026Q4' ? '2026Q3' : '2026Q2',
      anchorDate: seasonKey === '2026Q4' ? '2026-10-01' : '2026-07-01',
      overlapThrough: seasonKey === '2026Q4' ? '2026-10-14' : '2026-07-14',
      authoritative: true,
      activeSubjectIds: new Set([subjectId]),
      entries: new Map([[subjectId, {
        subjectId,
        seasonKey,
        seasonKind: 'new' as const,
        normalPremiereDate: seasonKey === '2026Q4' ? '2026-10-05' : '2026-07-01',
        airTime: '20:00',
        dayOffset: 0
      }]])
    }
  };
}

function repository(overrides: Partial<Repository> = {}) {
  const db = createRepository(':memory:');
  onTestFinished(() => db.close());
  // Exercise the direct-write path here. Queue integration tests use the full repository.
  return {
    ...db,
    enqueueOperation: undefined,
    replaceBacklogTasks: vi.fn(),
    deleteBacklogTask: vi.fn(),
    skipBacklogDate: vi.fn(),
    ...overrides
  };
}

function episode(overrides: Partial<EpisodeRow> = {}): EpisodeRow {
  return {
    id: 11,
    subjectId: 1,
    subjectName: 'Test Anime',
    subjectNameCn: '测试番剧',
    subjectUrl: 'https://bgm.tv/subject/1',
    episodeType: 0,
    sort: 1,
    ep: 1,
    name: 'episode',
    nameCn: '第 1 集',
    airdate: '2026-07-08',
    airTime: '',
    collectionType: 0,
    dismissedAt: null,
    snoozedUntil: null,
    ...overrides
  };
}

function subject(overrides: Partial<SubjectRow> = {}): SubjectRow {
  return {
    id: 1,
    name: 'Test Anime',
    nameCn: '测试番剧',
    eps: 2,
    epStatus: 1,
    image: null,
    url: 'https://bgm.tv/subject/1',
    collectionType: 3,
    plannerMode: 'backlog',
    seasonKey: null,
    seasonKind: null,
    airYear: 2024,
    totalEpisodesKnown: true,
    completedAt: null,
    ...overrides
  };
}

function dashboardSubject(overrides: Partial<DashboardSubject> = {}): DashboardSubject {
  return {
    ...subject(overrides),
    nextEpisode: null,
    mainEpisodes: [],
    progressEpisodes: [],
    unwatchedMainEpisodeCount: 0,
    unwatchedProgressEpisodeCount: 0,
    unwatchedMainEpisodes: [],
    ...overrides
  };
}

function backlogTask(overrides: Partial<BacklogTaskRow> = {}): BacklogTaskRow {
  const episodeId = overrides.episodeId ?? 11;
  return {
    id: 1,
    episodeId,
    subjectId: 1,
    plannedDate: '2026-07-19',
    slot: 0,
    locked: false,
    episode: episode({ id: episodeId }),
    ...overrides
  };
}

function fixedClock(): Date {
  return new Date('2026-07-19T04:00:00.000Z');
}
