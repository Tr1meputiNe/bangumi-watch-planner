import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BangumiApiError } from '../../src/server/bangumi-client.js';
import { createDashboardService } from '../../src/server/dashboard.js';
import { createRepository, type Repository } from '../../src/server/db.js';
import { buildSeasonWindow } from '../../src/server/season-window.js';
import { rebuildBacklogPlan, syncAnimeCollections } from '../../src/server/sync.js';
import type { BangumiClient, BroadcastCatalog, SeasonCatalog, SeasonEntry } from '../../src/server/types.js';

describe('collection sync integration', () => {
  let tempDir: string;
  let repository: Repository;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'bwp-sync-'));
    repository = createRepository(join(tempDir, 'test.sqlite'));
  });

  afterEach(() => {
    repository.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function progressService(client: BangumiClient, now?: string) {
    return createDashboardService({
      auth: { createAuthorizationUrl: vi.fn(), handleCallback: vi.fn(), getAccessToken: vi.fn(), getAuthStatus: vi.fn() },
      client, repository, clock: now ? () => new Date(now) : undefined
    });
  }

  it.each([
    ['missing', undefined],
    ['empty', async () => emptyCatalog('2026-07-17')],
    ['partial', async () => partialCatalog('2026-07-17')]
  ] as const)('preserves planning data and still syncs progress when the season catalog is %s', async (_case, getBroadcastCatalog) => {
    await repository.upsertSubject({
      ...subjectWrite(101, 3),
      plannerMode: 'seasonal',
      seasonKey: '2026Q3',
      seasonKind: 'new'
    });
    await repository.replaceSubjectEpisodes(101, [episodeRow(1010, 101, '2026-07-04')]);
    await repository.replaceBacklogTasks({
      fromDate: '2026-07-20',
      throughDate: '2026-07-20',
      preserveLocked: false,
      tasks: [{ episodeId: 1010, subjectId: 101, plannedDate: '2026-07-20', slot: 0, locked: false }]
    });
    const upsertSubject = vi.spyOn(repository, 'upsertSubject');
    const replaceBacklogTasks = vi.spyOn(repository, 'replaceBacklogTasks');
    const getAnimeCollections = vi.fn(async (_username, type) => ({ total: type === 3 ? 1 : 0, data: type === 3 ? [collection(101, 3)] : [] }));
    const client = clientFor({ 1: [], 3: [], 4: [] }, catalogFor('2026-07-17'), {
      getAnimeCollections,
      getBroadcastCatalog,
      getSubjectEpisodes: async () => ({ total: 1, data: [{ ...episodeCollection(1010, 101, 1), type: 2 }] })
    });

    await expect(syncAnimeCollections({ username: 'sai', client, repository, today: '2026-07-17' }))
      .resolves.toMatchObject({ subjectsSynced: 1, episodesSynced: 1 });

    expect(getAnimeCollections).toHaveBeenCalledTimes(3);
    expect(upsertSubject).toHaveBeenCalledOnce();
    expect(replaceBacklogTasks).not.toHaveBeenCalled();
    await expect(repository.getSubject(101)).resolves.toMatchObject({
      collectionType: 3,
      plannerMode: 'seasonal',
      seasonKey: '2026Q3',
      seasonKind: 'new'
    });
    expect(await repository.listSubjectProgressEpisodes(101)).toEqual([expect.objectContaining({ id: 1010, collectionType: 2 })]);
    await expect(repository.listBacklogTasks('2026-07-20', '2026-07-20')).resolves.toEqual([
      expect.objectContaining({ episodeId: 1010, plannedDate: '2026-07-20' })
    ]);
  });

  it.each([
    { progress: 0, missing: 'empty', replacement: [] },
    { progress: 1, missing: 'empty', replacement: [] },
    { progress: 0, missing: 'special only', replacement: [episodeCollection(110, 101, 1, 1)] },
    { progress: 1, missing: 'special only', replacement: [episodeCollection(110, 101, 1, 1)] }
  ])('preserves progress and reminders when main episodes disappear ($missing, progress $progress)', async ({ progress, replacement }) => {
    const today = '2026-07-19';
    const data = mainEpisodes(101, 3);
    if (progress) data[0].type = 2;
    const getSubjectEpisodes = vi.fn(async () => ({ total: data.length, data }));
    const client = clientFor({ 1: [], 3: [{ ...collection(101, 3), ep_status: progress }], 4: [] },
      catalogFor(today), { getSubjectEpisodes });
    const deps = { username: 'sai', client, repository, today };
    await syncAnimeCollections(deps);
    await repository.snoozeEpisodeUntil(data[1].episode.id, '2026-07-20');
    await repository.dismissEpisode(data[2].episode.id, today);
    const cached = await repository.listEpisodes(101);

    getSubjectEpisodes.mockResolvedValueOnce({ total: replacement.length, data: replacement });
    await expect(syncAnimeCollections(deps)).rejects.toMatchObject({ kind: 'invalid-response' });
    expect((await repository.getSubject(101))?.epStatus).toBe(progress);
    expect(await repository.listEpisodes(101)).toEqual(cached);

    expect((await syncAnimeCollections({ ...deps, mode: 'incremental' })).changedSubjectIds).toEqual([101]);
    expect(await repository.listEpisodes(101)).toEqual(cached);
  });

  it.each([
    { progress: 2, remaining: 1, special: false },
    { progress: 2, remaining: 1, special: true },
    { progress: 1, remaining: 2, special: false }
  ])('preserves a truncated season with $remaining regular episodes and $progress watched (special $special)', async ({ progress, remaining, special }) => {
    const today = '2026-07-19';
    const full = mainEpisodes(101, 3);
    for (const entry of full.slice(0, progress)) entry.type = 2;
    const data = full.slice(0, remaining);
    if (special) data.push(episodeCollection(9999, 101, 1, 1));
    const getSubjectEpisodes = vi.fn(async () => ({ total: full.length, data: full }));
    const summary = { ...collection(101, 3, 3), ep_status: progress };
    const client = clientFor({ 1: [], 3: [summary], 4: [] }, catalogFor(today), { getSubjectEpisodes });
    const deps = { username: 'sai', client, repository, today };
    await syncAnimeCollections(deps);
    if (!special) await repository.snoozeEpisodeUntil(full[2].episode.id, '2026-07-20');
    const saved = await repository.listEpisodes(101);

    getSubjectEpisodes.mockResolvedValueOnce({ total: data.length, data });
    await expect(syncAnimeCollections(deps)).rejects.toMatchObject({ kind: 'invalid-response' });
    expect((await repository.getSubject(101))?.epStatus).toBe(progress);
    expect(await repository.listEpisodes(101)).toEqual(saved);
    expect((await syncAnimeCollections({ ...deps, mode: 'incremental' })).changedSubjectIds).toEqual([101]);
    expect(await repository.listEpisodes(101)).toEqual(saved);
  });

  it.each([
    { previousTotal: 4, received: [1, 2] },
    { previousTotal: 3, received: [1, 2] },
    { previousTotal: 4, received: [1, 2, 4] }
  ])('keeps reminders when $previousTotal changes to three episodes but only $received arrive', async ({ previousTotal, received }) => {
    const today = '2026-07-19';
    const summary = collection(101, 3, previousTotal);
    const full = mainEpisodes(101, 4);
    let data = full;
    const client = clientFor({ 1: [], 3: [summary], 4: [] }, catalogFor(today), {
      getSubjectEpisodes: async () => ({ total: data.length, data })
    });
    const deps = { username: 'sai', client, repository, today };
    await syncAnimeCollections(deps);
    const reminder = full[2].episode.id;
    await repository.snoozeEpisodeUntil(reminder, '2026-07-20');
    summary.subject.eps = 3;
    data = received.map(number => full[number - 1]);
    await expect(syncAnimeCollections(deps)).rejects.toMatchObject({ kind: 'invalid-response' });
    data = full.slice(0, 3);
    expect((await syncAnimeCollections({ ...deps, mode: 'incremental' })).changedSubjectIds).toEqual([101]);
    expect((await repository.listEpisodes(101))[2]).toMatchObject({ id: reminder, snoozedUntil: '2026-07-20' });
  });

  it('accepts a corrected shorter season when the declared total also shrinks', async () => {
    const today = '2026-07-19';
    const summary = collection(101, 3, 3);
    const client = clientFor({ 1: [], 3: [summary], 4: [] }, catalogFor(today), {
      getSubjectEpisodes: async () => ({ total: summary.subject.eps, data: mainEpisodes(101, summary.subject.eps) })
    });
    const deps = { username: 'sai', client, repository, today };
    await syncAnimeCollections(deps);
    await repository.dismissEpisode(mainEpisodes(101, 3)[2].episode.id, today);
    summary.subject.eps = 2;
    await expect(syncAnimeCollections(deps)).resolves.toMatchObject({ episodesSynced: 2 });
    expect(await repository.listSubjectProgressEpisodes(101)).toHaveLength(2);
  });

  it('retries a first sync with reported progress but no episodes even if the summary does not change', async () => {
    const today = '2026-07-19';
    const getSubjectEpisodes = vi.fn<BangumiClient['getSubjectEpisodes']>()
      .mockResolvedValueOnce({ total: 0, data: [] })
      .mockResolvedValueOnce({ total: 1, data: [{ ...episodeCollection(1, 101, 1), type: 2 }] });
    const client = clientFor({ 1: [], 3: [{ ...collection(101, 3), ep_status: 1 }], 4: [] },
      catalogFor(today), { getSubjectEpisodes });
    const deps = { username: 'sai', client, repository, today };
    await expect(syncAnimeCollections(deps)).rejects.toMatchObject({ kind: 'invalid-response' });
    expect(await repository.listCollectionSnapshots()).toEqual([]);
    expect((await syncAnimeCollections({ ...deps, mode: 'incremental' })).changedSubjectIds).toEqual([101]);
    expect((await repository.getSubject(101))?.epStatus).toBe(1);
  });

  it('keeps ordinary specials without progress and counts a numbered finale after its main episodes', async () => {
    const today = '2026-07-19';
    const finale = episodeCollection(3, 102, 3, 1);
    finale.episode.ep = 0;
    const client = clientFor({ 1: [], 3: [collection(101, 3), { ...collection(102, 3, 3), ep_status: 3 }], 4: [] },
      catalogFor(today), {
        getSubjectEpisodes: async id => id === 101
          ? { total: 1, data: [episodeCollection(1, id, 1, 1)] }
          : { total: 3, data: [...mainEpisodes(id, 2), finale].map(episode => ({ ...episode, type: 2 })) }
      });
    const result = await syncAnimeCollections({ username: 'sai', client, repository, today });
    expect(result.subjectsSynced).toBe(2);
    expect(await repository.listEpisodes(101)).toHaveLength(1);
    expect(await repository.listSubjectProgressEpisodes(101)).toEqual([]);
    expect((await repository.getSubject(102))?.epStatus).toBe(3);
  });

  it('accepts an empty episode list for an unaired title without progress', async () => {
    const today = '2026-07-19';
    const client = clientFor({ 1: [], 3: [collection(101, 3, 12, '2026-07-30')], 4: [] },
      catalogFor(today), { getSubjectEpisodes: async () => ({ total: 0, data: [] }) });
    const deps = { username: 'sai', client, repository, today };
    await expect(syncAnimeCollections(deps)).resolves.toMatchObject({ subjectsSynced: 1, episodesSynced: 0 });
    expect((await syncAnimeCollections({ ...deps, mode: 'incremental' })).changedSubjectIds).toEqual([]);
    expect(await repository.getSubject(101)).toMatchObject({ eps: 12, epStatus: 0 });
  });

  it('classifies current seasonal, unrelated backlog, wishlist, and held collections without remote writes', async () => {
    await repository.upsertSubject({
      ...subjectWrite(999, 2),
      collectionType: 2,
      plannerMode: 'backlog',
      completedAt: '2026-07-01T00:00:00+08:00'
    });
    const setSubjectCollectionType = vi.fn();
    const client = clientFor({
      1: [collection(201, 1, 12, '2024-10-03')],
      3: [collection(101, 3), collection(102, 3), collection(104, 3)],
      4: [collection(401, 4)]
    }, catalogFor('2026-07-17'), { setSubjectCollectionType });

    await syncAnimeCollections({ username: 'sai', client, repository, today: '2026-07-17' });

    await expect(repository.getSubject(101)).resolves.toMatchObject({ plannerMode: 'seasonal', seasonKind: 'new', seasonKey: '2026Q3' });
    await expect(repository.getSubject(102)).resolves.toMatchObject({ plannerMode: 'seasonal', seasonKind: 'continuing', seasonKey: '2026Q3' });
    await expect(repository.getSubject(104)).resolves.toMatchObject({ collectionType: 3, plannerMode: 'backlog', seasonKey: null });
    await expect(repository.getSubject(201)).resolves.toMatchObject({ collectionType: 1, plannerMode: null, airDate: '2024-10-03', airYear: 2024 });
    await expect(repository.getSubject(401)).resolves.toMatchObject({ collectionType: 4, plannerMode: 'backlog' });
    await expect(repository.getSubject(999)).resolves.toMatchObject({ collectionType: 2, completedAt: '2026-07-01T00:00:00+08:00' });
    expect(client.getSubjectEpisodes).not.toHaveBeenCalledWith(201, expect.anything(), expect.anything());
    expect(setSubjectCollectionType).not.toHaveBeenCalled();
  });

  it.each(['full', 'incremental'] as const)('automatically starts current-season wishes and syncs their episodes in %s mode', async (mode) => {
    const setSubjectCollectionType = vi.fn();
    const client = clientFor({
      1: [collection(101, 1), collection(102, 1), collection(203, 1), collection(201, 1, 12, '2024-10-03'), collection(202, 1, 12, '2026-10-03')],
      3: [],
      4: [collection(401, 4)]
    }, catalogFor('2026-07-17'), { setSubjectCollectionType });

    const result = await syncAnimeCollections({ username: 'sai', client, repository, today: '2026-07-17', mode });

    expect(setSubjectCollectionType.mock.calls).toEqual([[101, 3], [102, 3]]);
    for (const [id, seasonKind] of [[101, 'new'], [102, 'continuing']] as const) {
      expect(await repository.getSubject(id)).toMatchObject({ collectionType: 3, plannerMode: 'seasonal', seasonKey: '2026Q3', seasonKind });
      expect(await repository.listSubjectProgressEpisodes(id)).toHaveLength(1);
    }
    for (const id of [201, 202, 203]) {
      expect(await repository.getSubject(id)).toMatchObject({ collectionType: 1, plannerMode: null });
      expect(client.getSubjectEpisodes).not.toHaveBeenCalledWith(id, expect.anything(), expect.anything());
    }
    expect(await repository.getSubject(401)).toMatchObject({ collectionType: 4 });
    expect(await repository.getSetting('auto_watch_queue')).toBe('[]');
    expect(result).toMatchObject({ subjectsSynced: 6, episodesSynced: 3 });
  });

  it('starts a reserved early premiere on its air date even with unchanged winter wishlist data', async () => {
    const catalog = { schedules: new Map(), seasonWindow: buildSeasonWindow('2026-12-26',
      seasonCatalog('2026Q4', [seasonEntry(101, '2026Q4', 'new', '2026-10-03')]), seasonCatalog('2026Q3', [])) };
    const early = collection(501, 1, 18, '2026-12-27');
    const upcoming = collection(502, 1, 12, '2027-01-06');
    const other = collection(503, 1, 12, '2026-12-27');
    const queued = [501, 502, 504].map(subjectId => ({ subjectId, seasonKey: '2027Q1' }));
    await repository.setSetting('auto_watch_queue', JSON.stringify(queued));
    const episodes = mainEpisodes(501, 7);
    for (const row of episodes) row.episode.airdate = '2026-12-27';
    const client = clientFor({ 1: [early, upcoming, other], 3: [collection(504, 3, 12, '2026-12-26')], 4: [] },
      catalog, { getSubjectEpisodes: vi.fn(async (id) => id === 501 ? { total: 7, data: episodes } : { total: 0, data: [] }) });
    const sync = (today: string) => syncAnimeCollections({ username: 'sai', client, repository, today, mode: 'incremental' });
    await sync('2026-12-26');
    expect(client.setSubjectCollectionType).not.toHaveBeenCalled();
    expect(JSON.parse((await repository.getSetting('auto_watch_queue'))!)).toEqual(queued.slice(0, 2));

    expect((await sync('2026-12-27')).changedSubjectIds).toEqual([501]);
    expect(client.setSubjectCollectionType).toHaveBeenCalledExactlyOnceWith(501, 3);
    expect(await repository.getSubject(501)).toMatchObject({ collectionType: 3, plannerMode: 'seasonal', seasonKey: '2027Q1' });
    expect(await repository.listSubjectProgressEpisodes(501)).toHaveLength(7);
    expect(JSON.parse((await repository.getSetting('auto_watch_queue'))!)).toEqual([queued[1]]);
    for (const id of [502, 503]) expect(await repository.getSubject(id)).toMatchObject({ collectionType: 1 });

    const next = clientFor({ 1: [upcoming, other], 3: [collection(501, 3, 18, '2026-12-27')], 4: [] }, catalog);
    await syncAnimeCollections({ username: 'sai', client: next, repository, today: '2026-12-28', mode: 'full' });
    expect(await repository.getSubject(501)).toMatchObject({ plannerMode: 'seasonal', seasonKey: '2027Q1' });
    expect(next.setSubjectCollectionType).not.toHaveBeenCalled();
  });

  it('also checks the alternate Bangumi date before starting a reserved early premiere', async () => {
    const early = collection(501, 1);
    Object.assign(early.subject, { air_date: '2026-09-29' });
    await repository.setSetting('auto_watch_queue', JSON.stringify([{ subjectId: 501, seasonKey: '2026Q4' }]));
    const client = clientFor({ 1: [early], 3: [], 4: [] }, catalogFor('2026-09-29'));
    await syncAnimeCollections({ username: 'sai', client, repository, today: '2026-09-29' });
    expect(client.setSubjectCollectionType).toHaveBeenCalledExactlyOnceWith(501, 3);
    expect(await repository.getSubject(501)).toMatchObject({ airDate: '2026-09-29', plannerMode: 'seasonal', seasonKey: '2026Q4' });
  });

  it('keeps manually confirmed new series in tracking after a user starts them, without auto-starting unrelated wishes', async () => {
    const catalog = catalogFor('2026-07-17');
    const client = clientFor({ 1: [collection(502, 1)], 3: [collection(501, 3)], 4: [] }, catalog);
    await repository.setSetting('season_matches_v1_2026Q3', JSON.stringify({ ['a'.repeat(64)]: 501, ['b'.repeat(64)]: 502 }));
    await repository.setSetting('season_premiere_v1_501', JSON.stringify({ date: '2026-07-12', expires: 1800000000000 }));
    await syncAnimeCollections({ username: 'sai', client, repository, today: '2026-07-17' });
    expect(await repository.getSubject(501)).toMatchObject({ airDate: '2026-07-12', plannerMode: 'seasonal', seasonKey: '2026Q3' });
    expect(await repository.getSubject(502)).toMatchObject({ collectionType: 1 });
    expect(client.setSubjectCollectionType).not.toHaveBeenCalled();
  });

  it('preserves incomplete premiere dates and fills missing wishlist dates from matched schedules', async () => {
    const catalog = catalogFor('2026-07-17');
    catalog.schedules.set(501, { airDate: '2026-10-06', airTime: '21:00', dayOffset: 0, source: 'Yuc Wiki' });
    const client = clientFor({ 1: [
      collection(501, 1), collection(502, 1, 0, '2027-01'), collection(503, 1, 0, '2027')
    ], 3: [], 4: [] }, catalog);
    await syncAnimeCollections({ username: 'sai', client, repository, today: '2026-07-17' });
    expect(await repository.getSubject(501)).toMatchObject({ airDate: '2026-10-06', airYear: 2026 });
    expect(await repository.getSubject(502)).toMatchObject({ airDate: '2027-01', airYear: 2027 });
    expect(await repository.getSubject(503)).toMatchObject({ airDate: '2027', airYear: 2027 });
    const service = progressService(client, '2026-07-17T10:00:00+08:00');
    expect((await service.getWishlist('', 2027)).items.filter(row => row.isUpcoming)).toHaveLength(2);
    expect(client.setSubjectCollectionType).not.toHaveBeenCalled();
  });

  it('detects a season change even when wishlist summaries are unchanged', async () => {
    const wish = collection(501, 1, 12, '2026-10-03');
    let catalog = catalogFor('2026-07-17');
    const getBroadcastCatalog = vi.fn(async () => catalog);
    const setSubjectCollectionType = vi.fn();
    const client = clientFor({ 1: [wish], 3: [], 4: [] }, catalog, { getBroadcastCatalog, setSubjectCollectionType });
    await syncAnimeCollections({ username: 'sai', client, repository, today: '2026-07-17', mode: 'incremental' });
    expect(setSubjectCollectionType).not.toHaveBeenCalled();

    catalog = { schedules: new Map(), seasonWindow: buildSeasonWindow('2026-10-01',
      seasonCatalog('2026Q4', [seasonEntry(501, '2026Q4', 'new', '2026-10-03')]),
      seasonCatalog('2026Q3', [])) };
    const result = await syncAnimeCollections({ username: 'sai', client, repository, today: '2026-10-01', mode: 'incremental' });

    expect(getBroadcastCatalog).toHaveBeenCalledTimes(2);
    expect(setSubjectCollectionType).toHaveBeenCalledExactlyOnceWith(501, 3);
    expect(await repository.getSubject(501)).toMatchObject({ collectionType: 3, plannerMode: 'seasonal', seasonKey: '2026Q4' });
    expect(result.changedSubjectIds).toEqual([501]);

    // The next collection summary reflects the successful remote write.
    client.getAnimeCollections = vi.fn(async (_username, type) => ({ total: type === 3 ? 1 : 0, data: type === 3 ? [{ ...wish, type: 3 }] : [] }));
    const unchanged = await syncAnimeCollections({ username: 'sai', client, repository, today: '2026-10-01', mode: 'incremental' });
    expect(setSubjectCollectionType).toHaveBeenCalledTimes(1);
    expect(unchanged.changedSubjectIds).toEqual([]);
    expect(client.getSubjectEpisodes).toHaveBeenCalledTimes(1);
  });

  it('retains a failed automatic start in the queue and retries unchanged wishes on the next sync', async () => {
    const setSubjectCollectionType = vi.fn()
      .mockRejectedValueOnce(new BangumiApiError('temporary outage', 503))
      .mockResolvedValue(undefined);
    const client = clientFor({ 1: [collection(101, 1), collection(102, 1)], 3: [], 4: [] }, catalogFor('2026-07-17'), { setSubjectCollectionType });

    await syncAnimeCollections({ username: 'sai', client, repository, today: '2026-07-17', mode: 'incremental' });
    expect(await repository.getSubject(101)).toMatchObject({ collectionType: 1 });
    expect(await repository.getSubject(102)).toMatchObject({ collectionType: 3 });
    expect(await repository.listSubjectProgressEpisodes(101)).toEqual([]);
    expect(JSON.parse((await repository.getSetting('auto_watch_queue'))!)).toEqual([{ subjectId: 101, seasonKey: '2026Q3' }]);

    client.getAnimeCollections = vi.fn(async (_username, type) => ({
      total: type === 4 ? 0 : 1,
      data: type === 1 ? [collection(101, 1)] : type === 3 ? [collection(102, 3)] : []
    }));
    await syncAnimeCollections({ username: 'sai', client, repository, today: '2026-07-17', mode: 'incremental' });
    expect(setSubjectCollectionType.mock.calls).toEqual([[101, 3], [102, 3], [101, 3]]);
    expect(await repository.getSubject(101)).toMatchObject({ collectionType: 3, plannerMode: 'seasonal' });
    expect(await repository.listSubjectProgressEpisodes(101)).toHaveLength(1);
    expect(await repository.getSetting('auto_watch_queue')).toBe('[]');
  });

  it.each(['missing', 'empty', 'partial', 'cached'] as const)('keeps current-season wishes unchanged when the catalog is %s', async (state) => {
    const catalog = catalogFor('2026-07-17');
    if (state === 'cached') {
      // Seed a valid cached catalog before simulating a source outage.
      await syncAnimeCollections({ username: 'sai', client: clientFor({ 1: [], 3: [], 4: [] }, catalog), repository, today: '2026-07-17' });
    }
    const setSubjectCollectionType = vi.fn();
    const client = clientFor({ 1: [collection(101, 1, 12, '2026-07-04')], 3: [], 4: [] }, catalog, {
      setSubjectCollectionType,
      getBroadcastCatalog: state === 'missing' ? undefined : async () => {
        if (state === 'cached') throw new Error('metadata offline');
        return state === 'empty' ? emptyCatalog('2026-07-17') : partialCatalog('2026-07-17');
      }
    });

    await syncAnimeCollections({ username: 'sai', client, repository, today: '2026-07-17', mode: 'incremental' });

    expect(setSubjectCollectionType).not.toHaveBeenCalled();
    expect(await repository.getSubject(101)).toMatchObject({ collectionType: 1, plannerMode: null });
    expect(client.getSubjectEpisodes).not.toHaveBeenCalled();
  });

  it('reconciles active rows missing from collection lists during a full calibration', async () => {
    await repository.upsertSubject({ ...subjectWrite(700, 3), plannerMode: 'backlog' });
    await repository.upsertSubject({ ...subjectWrite(701, 4), plannerMode: 'backlog' });
    const getSubjectCollection = vi.fn(async (subjectId: number) => subjectId === 700 ? {
      subject_id: 700,
      type: 2,
      ep_status: 12,
      updated_at: 1720000000,
      subject: { id: 700, name: 'Completed', name_cn: '已看完', eps: 12, images: {} }
    } : null);

    await syncAnimeCollections({
      username: 'sai',
      repository,
      today: '2026-07-19',
      mode: 'full',
      client: clientFor({ 1: [], 3: [], 4: [] }, catalogFor('2026-07-19'), { getSubjectCollection })
    });

    await expect(repository.getSubject(700)).resolves.toMatchObject({ collectionType: 2, plannerMode: 'backlog' });
    await expect(repository.getSubject(701)).resolves.toBeNull();
    expect(getSubjectCollection.mock.calls.map(([subjectId]) => subjectId).sort()).toEqual([700, 701]);
  });

  it('keeps previous-quarter watching seasonal through overlap day 14, then moves it to backlog on day 15', async () => {
    const collections = { 1: [collection(203, 1)], 3: [collection(103, 3)], 4: [] };

    await syncAnimeCollections({
      username: 'sai',
      repository,
      today: '2026-07-17',
      client: clientFor(collections, catalogFor('2026-07-17'))
    });
    await expect(repository.getSubject(103)).resolves.toMatchObject({ plannerMode: 'seasonal', seasonKey: '2026Q2' });
    await expect(repository.listWishlist('', null)).resolves.toMatchObject({
      items: [expect.objectContaining({ id: 203, isCurrentSeason: true })]
    });

    await syncAnimeCollections({
      username: 'sai',
      repository,
      today: '2026-07-18',
      client: clientFor(collections, catalogFor('2026-07-18'))
    });
    await expect(repository.getSubject(103)).resolves.toMatchObject({ plannerMode: 'backlog', seasonKey: null, seasonKind: null });
    await expect(repository.listWishlist('', null)).resolves.toMatchObject({
      items: [expect.objectContaining({ id: 203, isCurrentSeason: false })]
    });
  });

  it('uses only fetched main episodes to correct display totals and known-total safety', async () => {
    const episodesBySubject = new Map([
      [301, mainEpisodes(301, 12)],
      [302, mainEpisodes(302, 12)],
      [303, [...mainEpisodes(303, 2), episodeCollection(30399, 303, 99, 1), episodeCollection(30400, 303, 100, 2)]]
    ]);
    const client = clientFor({
      1: [],
      3: [collection(301, 3, 0), collection(302, 3, 10), collection(303, 3, 0)],
      4: []
    }, catalogFor('2026-07-18'), {
      getSubjectEpisodes: vi.fn(async (subjectId) => ({ total: episodesBySubject.get(subjectId)?.length ?? 0, data: episodesBySubject.get(subjectId) ?? [] }))
    });

    await syncAnimeCollections({ username: 'sai', client, repository, today: '2026-07-18' });

    await expect(repository.getSubject(301)).resolves.toMatchObject({ eps: 12, totalEpisodesKnown: false });
    await expect(repository.getSubject(302)).resolves.toMatchObject({ eps: 12, totalEpisodesKnown: true });
    await expect(repository.getSubject(303)).resolves.toMatchObject({ eps: 2, totalEpisodesKnown: false });
    const withExtras = (await repository.listSubjects()).find((subject) => subject.id === 303);
    expect(withExtras?.mainEpisodes).toHaveLength(2);
    expect(withExtras?.unwatchedMainEpisodeCount).toBe(2);
  });

  it('keeps an out-of-season title in watching while its main episodes are still updating', async () => {
    const updatingEpisode = episodeCollection(1501, 150, 1);
    updatingEpisode.episode.airdate = '2026-07-25';
    const finishedEpisode = episodeCollection(1511, 151, 1);
    finishedEpisode.episode.airdate = '2025-01-01';
    const heldUpdatingEpisode = episodeCollection(1521, 152, 1);
    heldUpdatingEpisode.episode.airdate = '2026-07-26';
    const client = clientFor({
      1: [],
      3: [collection(150, 3, 12, '2024-01-01'), collection(151, 3, 12, '2024-01-01')],
      4: [collection(152, 4, 12, '2024-01-01')]
    }, catalogFor('2026-07-19'), {
      getSubjectEpisodes: vi.fn(async (subjectId) => ({
        total: 1,
        data: subjectId === 150 ? [updatingEpisode] : subjectId === 152 ? [heldUpdatingEpisode] : [finishedEpisode]
      }))
    });

    await repository.upsertSubject({ ...subjectWrite(150, 3), plannerMode: 'backlog' });
    await repository.replaceSubjectEpisodes(150, [episodeRow(1501, 150, '2026-07-25')]);
    await repository.replaceBacklogTasks({
      fromDate: '2026-07-19',
      throughDate: '2026-07-19',
      preserveLocked: false,
      tasks: [{ episodeId: 1501, subjectId: 150, plannedDate: '2026-07-19', slot: 0, locked: false }]
    });

    await syncAnimeCollections({ username: 'sai', client, repository, today: '2026-07-19' });

    await expect(repository.getSubject(150)).resolves.toMatchObject({ plannerMode: 'seasonal' });
    await expect(repository.getSubject(151)).resolves.toMatchObject({ plannerMode: 'backlog' });
    await expect(repository.getSubject(152)).resolves.toMatchObject({ collectionType: 4, plannerMode: 'seasonal' });
    // Legacy rows are inert; classification no longer consults or rewrites the old task table.
    expect((await repository.listBacklogTasks('2026-07-19', '2026-07-25')).some((item) => item.subjectId === 150)).toBe(true);
  });

  it('does not generate or modify legacy tasks when an older integration requests a plan', async () => {
    await repository.upsertSubject({ ...subjectWrite(1, 3), plannerMode: 'seasonal' });
    await repository.replaceSubjectEpisodes(1, [episodeRow(11, 1, '2026-07-26')]);
    await repository.upsertSubject({ ...subjectWrite(2, 3), plannerMode: 'backlog' });
    await repository.replaceSubjectEpisodes(2, [
      episodeRow(21, 2, '2020-01-01'),
      episodeRow(22, 2, '2020-01-08'),
      episodeRow(23, 2, '2020-01-15'),
      episodeRow(24, 2, '2020-01-22')
    ]);
    await repository.replaceBacklogTasks({
      fromDate: '2026-07-18',
      throughDate: '2026-07-20',
      preserveLocked: false,
      tasks: [
        task(21, '2026-07-18', 0),
        task(22, '2026-07-19', 0),
        task(23, '2026-07-20', 0)
      ]
    });
    await repository.skipBacklogDate('2026-07-20');
    await repository.excludeEpisodeOnDate('2026-07-21', 21);

    await rebuildBacklogPlan({ repository, today: '2026-07-19', includeToday: false });

    const tasks = await repository.listBacklogTasks('2026-07-18', '2026-07-26');
    expect(tasks.map(({ episodeId, plannedDate, locked }) => ({ episodeId, plannedDate, locked }))).toEqual([
      { episodeId: 21, plannedDate: '2026-07-18', locked: false },
      { episodeId: 22, plannedDate: '2026-07-19', locked: false },
      { episodeId: 23, plannedDate: '2026-07-20', locked: false }
    ]);
    expect(await repository.getSetting('backlog_rotation_cursor')).toBeNull();
  });

  it('records freely chosen episodes without creating daily or future tasks', async () => {
    await repository.upsertSubject({ ...subjectWrite(2, 3), plannerMode: 'backlog' });
    await repository.replaceSubjectEpisodes(2, [
      episodeRow(21, 2, '2020-01-01'),
      episodeRow(22, 2, '2020-01-08'),
      episodeRow(23, 2, '2020-01-15'),
      episodeRow(24, 2, '2020-01-22')
    ]);
    await rebuildBacklogPlan({ repository, today: '2026-07-19', includeToday: true });
    const plannedToday = await repository.listBacklogTasks('2026-07-19', '2026-07-19');
    expect(plannedToday).toHaveLength(0);

    const service = createDashboardService({
      auth: {
        createAuthorizationUrl: vi.fn(),
        handleCallback: vi.fn(),
        getAccessToken: vi.fn(),
        getAuthStatus: vi.fn()
      },
      client: clientFor({ 1: [], 3: [], 4: [] }, catalogFor('2026-07-19')),
      repository,
      clock: () => new Date('2026-07-19T04:00:00.000Z')
    });

    await service.markEpisodeWatched(21);
    await vi.waitFor(async () => expect(await repository.countPendingOperations()).toBe(0));

    await expect(repository.listBacklogTasks('2026-07-19', '2026-07-19')).resolves.toEqual([]);
    expect(await repository.listBacklogTasks('2026-07-20', '2026-07-25')).toHaveLength(0);
    expect((await service.getBacklog()).recent?.map((item) => item.id)).toEqual([2]);
  });

  it.each(['before', 'during'])('protects a local edit made %s a stale remote read', async (when) => {
    await repository.upsertSubject(subjectWrite(1, 3));
    await repository.replaceSubjectEpisodes(1, [episodeRow(11, 1, '2020-01-01')]);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const getSubjectEpisodes = vi.fn(async () => {
      if (when === 'during') await gate;
      return { total: 1, data: [episodeCollection(11, 1, 1)] };
    });
    const service = createDashboardService({
      auth: { createAuthorizationUrl: vi.fn(), handleCallback: vi.fn(), getAccessToken: vi.fn(),
        getAuthStatus: vi.fn().mockResolvedValue({ username: 'test' }) },
      client: clientFor({ 1: [], 3: [collection(1, 3)], 4: [] }, catalogFor('2026-07-19'), {
        getSubjectEpisodes, markEpisodesWatched: async () => { if (when === 'before') await gate; }
      }), repository
    });
    if (when === 'before') await service.markEpisodeWatched(11);
    const sync = service.syncNow('full');
    try {
      if (when === 'during') {
        await vi.waitFor(() => expect(getSubjectEpisodes).toHaveBeenCalled());
        await service.markEpisodeWatched(11);
        await vi.waitFor(async () => expect(await repository.countPendingOperations()).toBe(0));
        release();
      }
      await sync;
      expect((await repository.getEpisode(11))?.collectionType).toBe(2);
      expect(await repository.listCollectionSnapshots()).toHaveLength(0);
    } finally {
      release();
      await vi.waitFor(async () => expect(await repository.countPendingOperations()).toBe(0));
    }
  });

  it('resumes just the collection step after the episode was acknowledged', async () => {
    vi.useFakeTimers();
    try {
      await repository.upsertSubject({ ...subjectWrite(1, 3), eps: 1 });
      await repository.replaceSubjectEpisodes(1, [{ ...episodeRow(11, 1, '2020-01-01'), sort: 1, ep: 1 }]);
      const client = clientFor({ 1: [], 3: [], 4: [] }, catalogFor('2026-07-19'), {
        setSubjectCollectionType: vi.fn().mockRejectedValueOnce(new BangumiApiError('timeout', 504)).mockResolvedValue(undefined)
      });
      const service = progressService(client);
      await service.markEpisodeWatched(11);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(await repository.countPendingOperations()).toBe(0);
      expect(client.setSubjectCollectionType).toHaveBeenCalledTimes(2);
      expect(client.markEpisodesWatched).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it.each([true, false])('keeps acknowledged episodes when the collection step is refused (watching: %s)', async (watching) => {
    const now = '2026-07-19T12:00:00.000Z';
    await repository.upsertSubject({ ...subjectWrite(1, watching ? 3 : 2), eps: 1, epStatus: watching ? 0 : 1, plannerMode: 'backlog' });
    await repository.replaceSubjectEpisodes(1, [{ ...episodeRow(1, 1, '2020-01-01'), collectionType: watching ? 0 : 2 }]);
    const client = clientFor({ 1: [], 3: [], 4: [] }, catalogFor('2026-07-19'), {
      setSubjectCollectionType: vi.fn().mockRejectedValueOnce(new BangumiApiError('denied', 403)).mockResolvedValue(undefined)
    });
    const service = progressService(client, now);
    if (watching) await service.markEpisodeWatched(1);
    else await service.markEpisodeUnwatched(1);
    await vi.waitFor(async () => expect(await repository.listFailedOperations()).toHaveLength(1));
    expect((await repository.getEpisode(1))?.collectionType).toBe(watching ? 2 : 0);
    expect(await repository.getSubject(1)).toMatchObject({
      collectionType: watching ? 3 : 2, epStatus: watching ? 1 : 0, lastWatchedAt: watching ? now : null
    });
    await service.retryOperation((await repository.listFailedOperations())[0].id);
    await vi.waitFor(async () => expect((await repository.getSubject(1))?.collectionType).toBe(watching ? 2 : 3));
    expect(await repository.countPendingOperations()).toBe(0);
    expect(watching ? client.markEpisodesWatched : client.markEpisodesUnwatched).toHaveBeenCalledOnce();
    expect(client.setSubjectCollectionType).toHaveBeenCalledTimes(2);
  });

  it('rechecks completion when an earlier queued episode was refused', async () => {
    await repository.upsertSubject({ ...subjectWrite(1, 3), eps: 2 });
    await repository.replaceSubjectEpisodes(1, [1, 2].map(id => episodeRow(id, 1, '2020-01-01')));
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const client = clientFor({ 1: [], 3: [], 4: [] }, catalogFor('2026-07-19'), {
      markEpisodesWatched: vi.fn().mockImplementationOnce(async () => {
        await gate;
        throw new BangumiApiError('denied', 403);
      }).mockResolvedValue(undefined)
    });
    const service = progressService(client);
    await service.markEpisodeWatched(1);
    await service.markEpisodeWatched(2);
    release();
    await vi.waitFor(async () => expect(await repository.countPendingOperations()).toBe(0));
    expect(client.setSubjectCollectionType).not.toHaveBeenCalled();
    expect(await repository.getSubject(1)).toMatchObject({ collectionType: 3, epStatus: 1, completedAt: null });
    expect((await repository.listEpisodes(1)).map(row => row.collectionType)).toEqual([0, 2]);
    await service.retryOperation((await repository.listFailedOperations())[0].id);
    await vi.waitFor(async () => expect(await repository.countPendingOperations()).toBe(0));
    expect(client.setSubjectCollectionType).toHaveBeenCalledExactlyOnceWith(1, 2);
    expect(await repository.getSubject(1)).toMatchObject({ collectionType: 2, epStatus: 2 });
  });

  it.each(['markEpisodesWatched', 'setSubjectCollectionType'] as const)(
    'isolates an account switch while %s is in flight', async step => {
      await repository.setSetting('username', 'prior');
      await repository.upsertSubject({ ...subjectWrite(1, 3), eps: 1 });
      await repository.replaceSubjectEpisodes(1, [episodeRow(1, 1, '2020-01-01')]);
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const client = clientFor({ 1: [], 3: [], 4: [] }, catalogFor('2026-07-19'), { [step]: vi.fn(() => gate) });
      const service = progressService(client);
      await service.markEpisodeWatched(1);
      await vi.waitFor(() => expect(client[step]).toHaveBeenCalledOnce());
      await repository.setSetting('username', 'current');
      await repository.markEpisodeUnwatched(1);
      await repository.setSubjectState(1, { collectionType: 3, plannerMode: 'backlog', completedAt: null });
      release();
      await vi.waitFor(async () => expect(await repository.countPendingOperations()).toBe(0));
      expect(client.setSubjectCollectionType).toHaveBeenCalledTimes(step === 'markEpisodesWatched' ? 0 : 1);
      expect(await repository.getSubject(1)).toMatchObject({ collectionType: 3, epStatus: 0, completedAt: null });
      expect((await repository.getEpisode(1))?.collectionType).toBe(0);
    }
  );

  it.each(['snooze', 'second undo'])('preserves a later %s while the first undo is in flight', async action => {
    await repository.upsertSubject({ ...subjectWrite(1, 2), eps: 2, epStatus: 2, plannerMode: 'seasonal' });
    await repository.replaceSubjectEpisodes(1, [1, 2].map(id => ({ ...episodeRow(id, 1, '2020-01-01'), collectionType: 2 })));
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const client = clientFor({ 1: [], 3: [], 4: [] }, catalogFor('2026-07-19'), {
      markEpisodesUnwatched: vi.fn().mockImplementationOnce(async () => {
        await gate;
        if (action === 'second undo') throw new BangumiApiError('denied', 403);
      }).mockResolvedValue(undefined)
    });
    const service = progressService(client, '2026-07-19T04:00:00Z');
    await service.markEpisodeUnwatched(1);
    if (action === 'snooze') await service.snoozeEpisodeUntilTomorrow(1);
    else await service.markEpisodeUnwatched(2);
    release();
    await vi.waitFor(async () => expect(await repository.countPendingOperations()).toBe(0));
    expect(client.setSubjectCollectionType).toHaveBeenCalledExactlyOnceWith(1, 3);
    expect(await repository.getSubject(1)).toMatchObject({ collectionType: 3, epStatus: 1, completedAt: null });
    if (action === 'snooze') expect((await repository.getEpisode(1))?.snoozedUntil).toBe('2026-07-20');
    else expect((await repository.listEpisodes(1)).map(row => row.collectionType)).toEqual([2, 0]);
  });

  it('does not replay an obsolete completion after the confirmed episode was undone', async () => {
    await repository.upsertSubject({ ...subjectWrite(1, 3), eps: 1 });
    await repository.replaceSubjectEpisodes(1, [episodeRow(1, 1, '2020-01-01')]);
    const client = clientFor({ 1: [], 3: [], 4: [] }, catalogFor('2026-07-19'), {
      setSubjectCollectionType: vi.fn().mockRejectedValueOnce(new BangumiApiError('denied', 403)).mockResolvedValue(undefined)
    });
    const service = progressService(client);
    await service.markEpisodeWatched(1);
    await vi.waitFor(async () => expect(await repository.listFailedOperations()).toHaveLength(1));
    await service.markEpisodeUnwatched(1);
    await vi.waitFor(async () => expect(await repository.countPendingOperations()).toBe(0));
    await service.retryOperation((await repository.listFailedOperations())[0].id);
    await vi.waitFor(async () => expect(await repository.countPendingOperations()).toBe(0));
    expect(client.setSubjectCollectionType).toHaveBeenCalledOnce();
    expect(await repository.getSubject(1)).toMatchObject({ collectionType: 3, epStatus: 0, completedAt: null });
    expect((await repository.getEpisode(1))?.collectionType).toBe(0);
  });

  it('restores the snooze and original progress when a batch is refused before confirmation', async () => {
    await repository.upsertSubject(subjectWrite(1, 3));
    const rows = [
      { ...episodeRow(1, 1, '2026-07-01'), snoozedUntil: '2026-07-20', collectionType: 1 },
      episodeRow(2, 1, '2026-07-08')
    ];
    await repository.replaceSubjectEpisodes(1, rows);
    const client = clientFor({ 1: [], 3: [], 4: [] }, catalogFor('2026-07-19'), {
      markEpisodesWatched: vi.fn().mockRejectedValue(new BangumiApiError('denied', 403))
    });
    const service = progressService(client);
    await service.markSubjectEpisodesWatchedThrough(1, 2);
    await vi.waitFor(async () => expect(await repository.listFailedOperations()).toHaveLength(1));
    expect(await repository.listEpisodes(1)).toEqual(rows);
    expect(await repository.getSubject(1)).toMatchObject({ epStatus: 0, lastWatchedAt: null });
  });

  it('recomputes a weekday correction from the current source and restores it without moving the premiere', async () => {
    const catalog = catalogFor('2026-07-19');
    const client = clientFor({ 1: [], 3: [collection(101, 3, 12, '2026-07-01')], 4: [] }, catalog);
    const sync = (mode: 'full' | 'incremental') =>
      syncAnimeCollections({ username: 'sai', repository, client, today: '2026-07-19', mode });
    await sync('full');
    await repository.saveBroadcastOverride({ subjectId: 101, airWeekday: 4, airTime: '00:30' });
    expect((await sync('incremental')).changedSubjectIds).toEqual([101]);
    expect(await repository.getEpisode(1010)).toMatchObject({ airdate: '2026-07-02', airTime: '00:30' });

    catalog.schedules.set(101, { airDate: '2026-07-02', airTime: '01:00', dayOffset: 1 });
    await sync('full');
    expect(await repository.getEpisode(1010)).toMatchObject({ airdate: '2026-07-02', airTime: '00:30' });
    expect(await repository.getSubject(101)).toMatchObject({ airDate: '2026-07-01' });
    await repository.deleteBroadcastOverride(101);
    await sync('incremental');
    expect(await repository.getEpisode(1010)).toMatchObject({ airdate: '2026-07-02', airTime: '01:00' });
  });

  it.each(['21:30', ''])('refreshes only the corrected show after saving and removing a time override (source time: %s)', async airTime => {
    const catalog = catalogFor('2026-07-19');
    if (airTime) catalog.schedules.set(101, { airDate: '2026-07-01', airTime, dayOffset: 0 });
    const client = clientFor({ 1: [], 3: [collection(101, 3), collection(102, 3)], 4: [] }, catalog);
    const service = createDashboardService({
      auth: { createAuthorizationUrl: vi.fn(), handleCallback: vi.fn(), getAccessToken: vi.fn(),
        getAuthStatus: vi.fn().mockResolvedValue({ username: 'sai' }) },
      client, repository, clock: () => new Date('2026-07-19T04:00:00Z')
    });
    await service.syncNow('full');
    await service.saveBroadcastOverride({ subjectId: 101, airDate: '2026-07-02', airTime: '00:30', dateShiftDays: 1 });
    expect((await service.syncNow()).changedSubjectIds).toEqual([101]);
    expect(await repository.getEpisode(1010)).toMatchObject({ airdate: '2026-07-02', airTime: '00:30' });
    await service.deleteBroadcastOverride(101);
    expect((await service.syncNow()).changedSubjectIds).toEqual([101]);
    expect(await repository.getEpisode(1010)).toMatchObject({ airdate: '2026-07-01', airTime });
    expect((await service.syncNow()).changedSubjectIds).toEqual([]);
    expect(client.getSubjectEpisodes).toHaveBeenCalledTimes(4);
  });

  it('reconciles a dismissed offline edit on the next incremental check even with an unchanged remote summary', async () => {
    const client = clientFor({ 1: [], 3: [collection(1, 3)], 4: [] }, catalogFor('2026-07-19'));
    const service = createDashboardService({
      auth: { createAuthorizationUrl: vi.fn(), handleCallback: vi.fn(), getAccessToken: vi.fn(),
        getAuthStatus: vi.fn().mockResolvedValue({ username: 'sai' }) },
      client, repository
    });
    await service.syncNow('full');
    await repository.markEpisodeWatched(10);
    const id = await repository.enqueueOperation({
      kind: 'episodes_watched', resourceKey: 'subject:1', payload: JSON.stringify({ subjectId: 1, episodeIds: [10] }),
      rollback: '{}', retryUntil: '2026-01-01T00:00:00.000Z'
    });
    await repository.failOperation(id, 'paused', '2026-01-01T00:00:00.000Z', 'paused');
    await service.syncNow();
    expect((await repository.getEpisode(10))?.collectionType).toBe(2);
    await service.dismissFailedOperation(id);
    await service.syncNow();
    expect((await repository.getEpisode(10))?.collectionType).toBe(0);
    expect(client.markEpisodesWatched).not.toHaveBeenCalled();
  });

  it('preserves an offline edit past its deadline until the user resolves it', async () => {
    await repository.upsertSubject(subjectWrite(1, 3));
    await repository.replaceSubjectEpisodes(1, [{ ...episodeRow(11, 1, '2020-01-01'), collectionType: 2 }]);
    const id = await repository.enqueueOperation({
      kind: 'episodes_watched', resourceKey: 'subject:1',
      payload: JSON.stringify({ subjectId: 1, episodeIds: [11] }),
      rollback: JSON.stringify({ episodes: [{ id: 11, collectionType: 0 }] }),
      retryUntil: '2026-01-01T00:00:00.000Z'
    });
    await repository.markOperationAttempt(id, '2025-12-31T23:59:00.000Z');
    await repository.rescheduleOperation(id, 'Bangumi API request timed out (ETIMEDOUT)', '2025-12-31T23:59:15.000Z');
    const client = clientFor({ 1: [], 3: [], 4: [] }, catalogFor('2026-07-19'));
    const service = progressService(client);
    service.resumePendingOperations();
    await vi.waitFor(async () => expect((await service.getSyncDiagnostics()).failedOperations).toHaveLength(1));
    expect((await repository.getEpisode(11))?.collectionType).toBe(2);
    expect(repository.pendingSubjectIds()).toEqual([1]);
    expect(client.markEpisodesWatched).not.toHaveBeenCalled();
    await service.retryOperation(id);
    await vi.waitFor(async () => expect(await repository.countPendingOperations()).toBe(0));
    expect(client.markEpisodesWatched).toHaveBeenCalledOnce();
    expect(repository.pendingSubjectIds()).toEqual([]);
  });

  it('does not submit an offline edit under a different account after restart', async () => {
    await repository.setSetting('username', 'current');
    await repository.upsertSubject({ ...subjectWrite(1, 3), epStatus: 1 });
    await repository.replaceSubjectEpisodes(1, [{ ...episodeRow(11, 1, '2020-01-01'), collectionType: 2 }]);
    const id = await repository.enqueueOperation({
      kind: 'episodes_watched', resourceKey: 'subject:1',
      rollback: JSON.stringify({ episodes: [{ id: 11, collectionType: 0 }] }),
      payload: JSON.stringify({ subjectId: 1, episodeIds: [11], owner: 'prior' }),
      retryUntil: new Date(Date.now() + 86_400_000).toISOString()
    });
    const client = clientFor({ 1: [], 3: [], 4: [] }, catalogFor('2026-07-19'));
    const service = progressService(client);
    service.resumePendingOperations();
    await vi.waitFor(async () => expect(await repository.countPendingOperations()).toBe(0));
    expect(client.markEpisodesWatched).not.toHaveBeenCalled();
    expect((await repository.getOperation(id))?.state).toBe('failed');
    expect((await repository.getEpisode(11))?.collectionType).toBe(2);
  });

  it('undoes a completed release in one batch without resetting previously watched episodes', async () => {
    await repository.upsertSubject({ ...subjectWrite(1, 3), eps: 3, plannerMode: 'seasonal' });
    await repository.replaceSubjectEpisodes(1, [1, 2, 3].map(ep => ({
      ...episodeRow(ep, 1, '2026-07-19'), collectionType: ep === 2 ? 2 : 0
    })));
    const client = clientFor({ 1: [], 3: [], 4: [] }, catalogFor('2026-07-19'));
    const service = progressService(client);
    const changed = await service.markSubjectEpisodesWatchedThrough(1, 3);
    expect(changed).toEqual([1, 3]);
    expect(await repository.getSubject(1)).toMatchObject({ collectionType: 2, epStatus: 3 });
    await service.markSubjectEpisodesUnwatched(1, changed);
    await vi.waitFor(async () => expect(await repository.countPendingOperations()).toBe(0));
    expect(client.markEpisodesUnwatched).toHaveBeenCalledExactlyOnceWith(1, [1, 3]);
    expect(client.setSubjectCollectionType).toHaveBeenLastCalledWith(1, 3);
    expect(await repository.getSubject(1)).toMatchObject({ collectionType: 3, plannerMode: 'seasonal', epStatus: 1, completedAt: null });
    expect((await repository.listEpisodes(1)).map(row => row.collectionType)).toEqual([0, 2, 0]);
  });

  it('keeps a newer undo visible when the older write completes', async () => {
    await repository.upsertSubject(subjectWrite(1, 3));
    await repository.replaceSubjectEpisodes(1, [episodeRow(11, 1, '2020-01-01')]);
    let finish!: () => void;
    let undo!: () => void;
    const markEpisodesUnwatched = vi.fn(() => new Promise<void>(resolve => { undo = resolve; }));
    const service = createDashboardService({
      auth: { createAuthorizationUrl: vi.fn(), handleCallback: vi.fn(), getAccessToken: vi.fn(), getAuthStatus: vi.fn() },
      client: clientFor({ 1: [], 3: [], 4: [] }, catalogFor('2026-07-19'), {
        markEpisodesWatched: () => new Promise<void>(resolve => { finish = resolve; }), markEpisodesUnwatched
      }), repository
    });
    await service.markEpisodeWatched(11);
    await service.markEpisodeUnwatched(11);
    finish();
    await vi.waitFor(() => expect(markEpisodesUnwatched).toHaveBeenCalled());
    try { expect((await repository.getEpisode(11))?.collectionType).toBe(0); }
    finally {
      undo();
      await vi.waitFor(async () => expect(await repository.countPendingOperations()).toBe(0));
    }
  });

  it('updates SQLite before a queued Bangumi episode write finishes', async () => {
    await repository.upsertSubject({ ...subjectWrite(1, 3), plannerMode: 'backlog' });
    await repository.replaceSubjectEpisodes(1, [episodeRow(11, 1, '2020-01-01')]);
    let releaseRemote!: () => void;
    const remoteGate = new Promise<void>((resolve) => { releaseRemote = resolve; });
    const markEpisodesWatched = vi.fn(() => remoteGate);
    const service = createDashboardService({
      auth: {
        createAuthorizationUrl: vi.fn(),
        handleCallback: vi.fn(),
        getAccessToken: vi.fn(),
        getAuthStatus: vi.fn()
      },
      client: clientFor({ 1: [], 3: [], 4: [] }, catalogFor('2026-07-19'), { markEpisodesWatched }),
      repository,
      clock: () => new Date('2026-07-19T04:00:00.000Z')
    });

    await service.markEpisodeWatched(11);

    await expect(repository.getEpisode(11)).resolves.toMatchObject({ collectionType: 2 });
    await expect(repository.countPendingOperations()).resolves.toBe(1);
    await vi.waitFor(() => expect(markEpisodesWatched).toHaveBeenCalledWith(1, [11]));
    releaseRemote();
    await vi.waitFor(async () => expect(await repository.countPendingOperations()).toBe(0));
  });

  it.each(['backlog', 'seasonal'] as const)(
    'keeps a %s title active when marking through episode 3 and another title supplies later watched numbers',
    async (plannerMode) => {
      await repository.upsertSubject({ ...subjectWrite(1, 3), eps: 13, plannerMode });
      await repository.upsertSubject({ ...subjectWrite(2, 3), eps: 13, plannerMode: 'backlog' });
      await repository.replaceSubjectEpisodes(1, Array.from({ length: 13 }, (_, index) => ({
        ...episodeRow(100 + index + 1, 1, '2020-01-01'),
        sort: index + 1,
        ep: index + 1,
        collectionType: index === 0 ? 2 : 0
      })));
      await repository.replaceSubjectEpisodes(2, Array.from({ length: 10 }, (_, index) => ({
        ...episodeRow(200 + index + 4, 2, '2020-01-01'),
        sort: index + 4,
        ep: index + 4,
        collectionType: 2
      })));
      let releaseRemote!: () => void;
      const remoteGate = new Promise<void>((resolve) => { releaseRemote = resolve; });
      const markEpisodesWatched = vi.fn(() => remoteGate);
      const setSubjectCollectionType = vi.fn(async () => undefined);
      const service = createDashboardService({
        auth: {
          createAuthorizationUrl: vi.fn(),
          handleCallback: vi.fn(),
          getAccessToken: vi.fn(),
          getAuthStatus: vi.fn()
        },
        client: clientFor({ 1: [], 3: [], 4: [] }, catalogFor('2026-07-19'), {
          markEpisodesWatched,
          setSubjectCollectionType
        }),
        repository,
        clock: () => new Date('2026-07-19T04:00:00.000Z')
      });

      await service.markSubjectEpisodesWatchedThrough(1, 103);
      try {
        await expect(repository.getEpisode(102)).resolves.toMatchObject({ collectionType: 2 });
        await expect(repository.getEpisode(103)).resolves.toMatchObject({ collectionType: 2 });
        await expect(repository.getEpisode(104)).resolves.toMatchObject({ collectionType: 0 });
        await expect(repository.getSubject(1)).resolves.toMatchObject({ collectionType: 3, plannerMode });
      } finally {
        releaseRemote();
        await vi.waitFor(async () => expect(await repository.countPendingOperations()).toBe(0));
      }
      expect(markEpisodesWatched).toHaveBeenCalledWith(1, [102, 103]);
      expect(setSubjectCollectionType).not.toHaveBeenCalled();
    }
  );
});

function clientFor(
  collections: Record<1 | 3 | 4, ReturnType<typeof collection>[]>,
  catalog: BroadcastCatalog,
  overrides: Partial<BangumiClient> = {}
): BangumiClient {
  return {
    getMe: vi.fn(),
    getCalendar: vi.fn(async () => []),
    getAnimeCollections: vi.fn(async (_username: string, type: 1 | 3 | 4) => ({ total: collections[type].length, data: collections[type] })),
    getSubjectEpisodes: vi.fn(async (subjectId) => ({ total: 1, data: [episodeCollection(subjectId * 10, subjectId, 1)] })),
    getBroadcastCatalog: vi.fn(async () => catalog),
    markEpisodesWatched: vi.fn(),
    markEpisodesUnwatched: vi.fn(),
    setSubjectCollectionType: vi.fn(),
    addSubjectToWatching: vi.fn(),
    addSubjectToWishlist: vi.fn(),
    searchAnimeSubjects: vi.fn(async () => []),
    ...overrides
  };
}

function catalogFor(today: string): BroadcastCatalog {
  const current = seasonCatalog('2026Q3', [
    seasonEntry(101, '2026Q3', 'new', '2026-07-04'),
    seasonEntry(102, '2026Q3', 'continuing', '2026-07-06')
  ]);
  const previous = seasonCatalog('2026Q2', [
    seasonEntry(103, '2026Q2', 'new', '2026-04-02'),
    seasonEntry(203, '2026Q2', 'new', '2026-04-03')
  ]);
  return { schedules: new Map(), seasonWindow: buildSeasonWindow(today, current, previous) };
}

function emptyCatalog(today: string): BroadcastCatalog {
  return {
    schedules: new Map(),
    seasonWindow: {
      currentSeasonKey: '2026Q3',
      previousSeasonKey: '2026Q2',
      anchorDate: today,
      overlapThrough: today,
      authoritative: true,
      activeSubjectIds: new Set(),
      entries: new Map()
    }
  };
}

function partialCatalog(today: string): BroadcastCatalog {
  const catalog = catalogFor(today);
  return {
    ...catalog,
    seasonWindow: { ...catalog.seasonWindow, authoritative: false }
  };
}

function seasonCatalog(seasonKey: string, entries: SeasonEntry[]): SeasonCatalog {
  return { seasonKey, entries: new Map(entries.map((entry) => [entry.subjectId, entry])) };
}

function seasonEntry(subjectId: number, seasonKey: string, seasonKind: 'new' | 'continuing', normalPremiereDate: string): SeasonEntry {
  return { subjectId, seasonKey, seasonKind, normalPremiereDate, airTime: '20:00', dayOffset: 0 };
}

function collection(id: number, type: 1 | 3 | 4, eps = 12, date?: string) {
  return {
    subject_id: id,
    type,
    ep_status: 0,
    subject: { id, name: `Subject ${id}`, name_cn: `番剧 ${id}`, date, eps, images: {} }
  };
}

function mainEpisodes(subjectId: number, count: number) {
  return Array.from({ length: count }, (_, index) => episodeCollection(subjectId * 100 + index, subjectId, index + 1));
}

function episodeCollection(id: number, subjectId: number, ep: number, type = 0) {
  return {
    type: 0,
    updated_at: 0,
    episode: { id, subject_id: subjectId, type, sort: ep, ep, name: `Episode ${ep}`, name_cn: '', airdate: '2026-07-01' }
  };
}

function subjectWrite(id: number, collectionType: 1 | 2 | 3 | 4) {
  return {
    id,
    name: `Subject ${id}`,
    nameCn: `番剧 ${id}`,
    eps: 12,
    epStatus: 0,
    image: null,
    url: `https://bgm.tv/subject/${id}`,
    collectionType,
    plannerMode: collectionType === 3 ? 'backlog' as const : null,
    seasonKey: null,
    seasonKind: null,
    airYear: null,
    totalEpisodesKnown: true,
    completedAt: null
  };
}

function episodeRow(id: number, subjectId: number, airdate: string) {
  return {
    id,
    subjectId,
    subjectName: `Subject ${subjectId}`,
    subjectNameCn: `番剧 ${subjectId}`,
    subjectUrl: `https://bgm.tv/subject/${subjectId}`,
    episodeType: 0,
    sort: id,
    ep: id,
    name: `Episode ${id}`,
    nameCn: '',
    airdate,
    airTime: '',
    collectionType: 0,
    dismissedAt: null,
    snoozedUntil: null
  };
}

function task(episodeId: number, plannedDate: string, slot: number) {
  return { episodeId, subjectId: 2, plannedDate, slot, locked: false };
}
