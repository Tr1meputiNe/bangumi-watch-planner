import { describe, expect, it, vi } from 'vitest';
import { BangumiApiError } from '../../src/server/bangumi-client.js';
import { getSafeSyncErrorMessage } from '../../src/server/sync-errors.js';
import { createRepository, type Repository } from '../../src/server/db.js';
import { applyBroadcastOverrides, collectionFingerprint, parseAutoWatchQueue, queueAutoWatchSubject, rebuildBacklogPlan, syncAnimeCollections } from '../../src/server/sync.js';
import type { BangumiClient, BroadcastCatalog, EpisodeRow, SubjectWrite, SyncProgress, SyncRepository } from '../../src/server/types.js';

describe('syncAnimeCollections', () => {
  it('accepts an empty list with the default response limit of zero', async () => {
    const client = bangumiClient({ getAnimeCollections: async () => ({ total: 0, limit: 0, data: [] }) });
    await expect(syncAnimeCollections({ username: 'sai', client, repository: syncRepository() }))
      .resolves.toMatchObject({ subjectsSynced: 0, episodesSynced: 0 });
  });

  it('skips protected titles and discards stale episode reads if a write arrives mid-sync', async () => {
    const protectedSubjectIds = new Set([1]);
    const repository = syncRepository();
    const progress: SyncProgress[] = [];
    const client = bangumiClient({
      getAnimeCollections: async (_, type) => type === 3
        ? { total: 3, data: [collection(1, 3), collection(2, 3), collection(3, 3)] }
        : { total: 0, data: [] },
      getSubjectEpisodes: vi.fn(async (id: number) => {
        if (id === 2) protectedSubjectIds.add(2);
        return { total: 1, data: [episodeCollection(id * 10, id, 1, '2026-07-01')] };
      })
    });
    const result = await syncAnimeCollections({
      username: 'sai', mode: 'full', client, repository, protectedSubjectIds, onProgress: p => progress.push(p)
    });
    expect(client.getSubjectEpisodes).toHaveBeenCalledTimes(2);
    expect(repository.upsertSubject).toHaveBeenCalledOnce();
    expect(repository.replaceSubjectEpisodes).toHaveBeenCalledOnce();
    expect(repository.upsertCollectionSnapshot).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ subjectsSynced: 1, episodesSynced: 1, changedSubjectIds: [3] });
    expect(progress.at(-1)).toEqual({ processedSubjects: 1, totalSubjects: 1 });
  });

  it('does not delete a title when a write arrives during remote reconciliation', async () => {
    const protectedSubjectIds = new Set<number>();
    const repository = syncRepository({
      listCollectionSnapshots: async () => [
        { subjectId: 1, collectionType: 3, remoteUpdatedAt: null, fingerprint: '', syncedAt: '' }
      ]
    });
    const client = bangumiClient({ getSubjectCollection: async id => { protectedSubjectIds.add(id); return null; } });
    const result = await syncAnimeCollections({ username: 'sai', mode: 'full', client, repository, protectedSubjectIds });
    expect(repository.deleteSubject).not.toHaveBeenCalled();
    expect(repository.deleteCollectionSnapshot).not.toHaveBeenCalled();
    expect(result.changedSubjectIds).toEqual([]);
  });

  it('defers automatic starts for protected wishes without losing queued work', async () => {
    const queue = JSON.stringify([{ subjectId: 501, seasonKey: '2026Q3' }]);
    const repository = syncRepository({ getSetting: async key => key === 'auto_watch_queue' ? queue : null });
    const client = bangumiClient({
      getAnimeCollections: async (_, type) => type === 1 ? { total: 1, data: [collection(501, 1)] } : { total: 0, data: [] },
      getBroadcastCatalog: async () => broadcastCatalog(new Map(), '2026Q3', 501)
    });
    await syncAnimeCollections({ username: 'sai', client, repository, protectedSubjectIds: new Set([501]) });
    expect(client.setSubjectCollectionType).not.toHaveBeenCalled();
    expect(repository.upsertSubject).not.toHaveBeenCalled();
    expect(repository.setSetting).toHaveBeenCalledWith('auto_watch_queue', queue);
  });

  it.each(['full', 'incremental'] as const)('syncs watching progress during a season-source outage in %s mode', async (mode) => {
    const repo = createRepository(':memory:');
    try {
      await repo.upsertSubject({ id: 1, name: 'Existing', nameCn: '已有追番', eps: 12, epStatus: 0, image: null, url: 'https://bgm.tv/subject/1', collectionType: 3, plannerMode: 'seasonal', seasonKey: '2026Q3', seasonKind: 'continuing' });
      await repo.replaceSubjectEpisodes(1, [{ ...episodeCollection(11, 1, 1, '2026-07-02').episode, nameCn: '', subjectId: 1, subjectName: 'Existing', subjectNameCn: '已有追番', subjectUrl: '', episodeType: 0, collectionType: 0, airdate: '2026-07-02', airTime: '01:30', dismissedAt: null, snoozedUntil: null }]);
      const getBroadcastCatalog = vi.fn(async () => { throw new Error('metadata unavailable'); });
      const getSubjectEpisodes = vi.fn(async () => ({ total: 2, data: [
        { ...episodeCollection(11, 1, 1, '2026-07-01'), type: 2 }, episodeCollection(12, 1, 2, '2026-07-08')
      ] }));
      await repo.setSetting('auto_watch_queue', JSON.stringify([{ subjectId: 2, seasonKey: '2026Q3' }]));
      const setSubjectCollectionType = vi.fn();
      const client = bangumiClient({ getBroadcastCatalog, getSubjectEpisodes, setSubjectCollectionType,
        getAnimeCollections: async (_username, type) => ({ total: type === 4 ? 0 : 1, data: type === 3 ? [collection(1, 3)] : type === 1 ? [collection(2, 1)] : [] }) });
      const result = await syncAnimeCollections({ username: 'sai', today: '2026-07-19', mode, client, repository: repo });
      expect(result).toMatchObject({ subjectsSynced: 2, episodesSynced: 2 });
      expect(await repo.getSubject(1)).toMatchObject({ plannerMode: 'seasonal', seasonKey: '2026Q3', seasonKind: 'continuing', epStatus: 1 });
      expect(await repo.listSubjectProgressEpisodes(1)).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 11, collectionType: 2, airdate: '2026-07-02', airTime: '01:30' }),
        expect.objectContaining({ id: 12, airdate: '2026-07-09', airTime: '01:30' })
      ]));
      expect(await repo.getSetting('last_error')).toBe('');
      expect(await repo.getSetting('auto_watch_queue')).toContain('2');
      expect(setSubjectCollectionType).not.toHaveBeenCalled();
      expect(getBroadcastCatalog).toHaveBeenCalledOnce();
    } finally { repo.close(); }
  });

  it('persists a valid catalog and reuses it after restart without blanking schedules', async () => {
    const repo = createRepository(':memory:');
    const getBroadcastCatalog = vi.fn(async () => broadcastCatalog(new Map([[1, { airDate: '2026-07-02', airTime: '01:30', dayOffset: 1 }]]), '2026Q3', 1));
    const client = bangumiClient({ getBroadcastCatalog,
      getAnimeCollections: async (_username, type) => ({ total: type === 3 ? 1 : 0, data: type === 3 ? [collection(1, 3)] : [] }),
      getSubjectEpisodes: async () => ({ total: 1, data: [episodeCollection(11, 1, 1, '2026-07-01')] }) });
    try {
      await syncAnimeCollections({ username: 'sai', today: '2026-07-19', client, repository: repo });
      getBroadcastCatalog.mockRejectedValue(new Error('offline'));
      await syncAnimeCollections({ username: 'sai', today: '2026-07-19', client: { ...client }, repository: repo });
      expect(await repo.getSubject(1)).toMatchObject({ plannerMode: 'seasonal', seasonKey: '2026Q3' });
      expect(await repo.listSubjectProgressEpisodes(1)).toEqual([expect.objectContaining({ id: 11, airTime: '01:30', airdate: '2026-07-02' })]);
    } finally { repo.close(); }
  });

  it('preserves classifications absent from an older snapshot and honors new local overrides during an outage', async () => {
    const repo = createRepository(':memory:');
    let offline = false;
    const client = bangumiClient({
      getBroadcastCatalog: async () => {
        if (offline) throw new Error('metadata outage');
        return broadcastCatalog(new Map(), '2026Q3', 999);
      },
      getAnimeCollections: async (_username, type) => ({ total: type === 3 ? 1 : 0, data: type === 3 ? [collection(1, 3)] : [] }),
      getSubjectEpisodes: async () => ({ total: 1, data: [episodeCollection(11, 1, 1, '2026-07-01')] }) });
    try {
      await syncAnimeCollections({ username: 'sai', today: '2026-07-19', client, repository: repo });
      const existing = (await repo.getSubject(1))!;
      await repo.upsertSubject({ ...existing, plannerMode: 'seasonal', seasonKey: '2026Q3', seasonKind: 'continuing' });
      await repo.saveBroadcastOverride({ subjectId: 1, airDate: '2026-07-03', airTime: '23:30', dateShiftDays: 2 });
      await repo.setSetting('last_sync_at', '2026-01-01T00:00:00Z');
      offline = true;
      await syncAnimeCollections({ username: 'sai', today: '2026-07-19', client, repository: repo });
      expect(await repo.getSubject(1)).toMatchObject({ plannerMode: 'seasonal', seasonKey: '2026Q3', seasonKind: 'continuing' });
      expect(await repo.listSubjectProgressEpisodes(1)).toEqual([expect.objectContaining({ airdate: '2026-07-03', airTime: '23:30' })]);
      await repo.setSetting('broadcast_catalog_snapshot_v1', '');
      await repo.setSetting('last_sync_at', '2026-01-01T00:00:00Z');
      await repo.saveBroadcastOverride({ subjectId: 1, airDate: '2026-06-29', airTime: '01:00', dateShiftDays: -2 });
      await syncAnimeCollections({ username: 'sai', today: '2026-07-19', client, repository: repo });
      expect(await repo.listSubjectProgressEpisodes(1)).toEqual([expect.objectContaining({ airdate: '2026-06-29', airTime: '01:00' })]);
      await repo.deleteBroadcastOverride(1);
      await syncAnimeCollections({ username: 'sai', today: '2026-07-19', mode: 'incremental', client, repository: repo });
      expect(await repo.getEpisode(11)).toMatchObject({ airdate: '2026-07-01', airTime: '' });
    } finally { repo.close(); }
  });

  it('rechecks metadata after an outage and recalibrates unchanged collection summaries on recovery', async () => {
    const repo = createRepository(':memory:');
    let restored = false;
    const getBroadcastCatalog = vi.fn(async () => {
      if (!restored) return { ...broadcastCatalog(), seasonWindow: { ...broadcastCatalog().seasonWindow, authoritative: false, entries: new Map() } };
      return broadcastCatalog(new Map([[1, { airDate: '2026-07-01', airTime: '22:00', dayOffset: 0 }]]), '2026Q3', 1);
    });
    const getSubjectEpisodes = vi.fn(async () => ({ total: 1, data: [episodeCollection(11, 1, 1, '2026-07-01')] }));
    const client = bangumiClient({ getBroadcastCatalog, getSubjectEpisodes,
      getAnimeCollections: async (_username, type) => ({ total: type === 3 ? 1 : 0, data: type === 3 ? [collection(1, 3, { date: '2024-01-01' })] : [] }) });
    try {
      await syncAnimeCollections({ username: 'sai', today: '2026-07-19', mode: 'incremental', client, repository: repo });
      expect(await repo.getSubject(1)).toMatchObject({ plannerMode: 'backlog' });
      restored = true;
      await syncAnimeCollections({ username: 'sai', today: '2026-07-19', mode: 'incremental', client, repository: repo });
      expect(getBroadcastCatalog).toHaveBeenCalledTimes(2);
      expect(getSubjectEpisodes).toHaveBeenCalledTimes(2);
      expect(await repo.getSubject(1)).toMatchObject({ plannerMode: 'seasonal', seasonKey: '2026Q3' });
      expect(await repo.listSubjectProgressEpisodes(1)).toEqual([expect.objectContaining({ airTime: '22:00' })]);
    } finally { repo.close(); }
  });

  it('retries a failed metadata recalibration even when the remote summary has not changed', async () => {
    const repo = createRepository(':memory:');
    let restored = false;
    let failRecovery = false;
    const getSubjectEpisodes = vi.fn(async (subjectId: number) => {
      if (failRecovery && subjectId === 1) throw new BangumiApiError('temporary outage', 503);
      return { total: 1, data: [episodeCollection(subjectId * 10, subjectId, 1, '2026-07-01')] };
    });
    const client = bangumiClient({ getSubjectEpisodes,
      getBroadcastCatalog: async () => {
        if (!restored) throw new Error('metadata offline');
        return broadcastCatalog(new Map(), '2026Q3', 1);
      },
      getAnimeCollections: async (_username, type) => ({ total: type === 3 ? 2 : 0, data: type === 3 ? [collection(1, 3), collection(2, 3)] : [] }) });
    try {
      await syncAnimeCollections({ username: 'sai', today: '2026-07-19', mode: 'incremental', client, repository: repo });
      restored = true;
      failRecovery = true;
      const partial = await syncAnimeCollections({ username: 'sai', today: '2026-07-19', mode: 'incremental', client, repository: repo });
      expect(partial.subjectsFailed).toBe(1);
      expect(await repo.getSubject(1)).toMatchObject({ plannerMode: 'backlog' });
      failRecovery = false;
      await syncAnimeCollections({ username: 'sai', today: '2026-07-19', mode: 'incremental', client, repository: repo });
      expect(await repo.getSubject(1)).toMatchObject({ plannerMode: 'seasonal' });
      expect(getSubjectEpisodes.mock.calls.filter(([id]) => id === 1)).toHaveLength(3);
      expect(getSubjectEpisodes.mock.calls.filter(([id]) => id === 2)).toHaveLength(2);
    } finally { repo.close(); }
  });
  it('uses the same validated auto-watch queue for display and synchronization', () => {
    for (const raw of [null, '', '{', '{}', 'null']) {
      expect(parseAutoWatchQueue(raw)).toEqual([]);
    }
    const valid = { subjectId: 123, seasonKey: '2026Q4' };
    expect(parseAutoWatchQueue(JSON.stringify([
      valid, null, { subjectId: '123', seasonKey: '2026Q4' },
      { subjectId: 456, seasonKey: '2026Q5' }, { subjectId: 789 }
    ]))).toEqual([valid]);
  });

  it('does not fetch public schedules or episodes when collection summaries are unchanged', async () => {
    const remote = { ...collection(1, 3), updated_at: 1720000000 };
    const getBroadcastCatalog = vi.fn(async () => broadcastCatalog());
    const getSubjectEpisodes = vi.fn(async () => ({ total: 0, data: [] }));
    const upsertCollectionSnapshot = vi.fn(async () => undefined);

    const result = await syncAnimeCollections({
      username: 'sai',
      today: '2026-07-19',
      mode: 'incremental',
      client: bangumiClient({
        getAnimeCollections: vi.fn(async (_username, type) => ({
          total: type === 3 ? 1 : 0,
          data: type === 3 ? [remote] : []
        })),
        getBroadcastCatalog,
        getSubjectEpisodes
      }),
      repository: syncRepository({
        listCollectionSnapshots: vi.fn<SyncRepository['listCollectionSnapshots']>(async () => [{
          subjectId: 1,
          collectionType: 3,
          remoteUpdatedAt: '1720000000',
          fingerprint: collectionFingerprint(3, remote),
          syncedAt: '2026-07-19T00:00:00.000Z'
        }]),
        upsertCollectionSnapshot
      })
    });

    expect(getBroadcastCatalog).not.toHaveBeenCalled();
    expect(getSubjectEpisodes).not.toHaveBeenCalled();
    expect(upsertCollectionSnapshot).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      mode: 'incremental',
      subjectsSynced: 0,
      episodesSynced: 0,
      changedSubjectIds: []
    });
  });

  it('fetches episodes only for the collection summary that changed', async () => {
    const stable = { ...collection(1, 3), updated_at: 1720000000 };
    const changed = { ...collection(2, 3), updated_at: 1720000001, ep_status: 2 };
    const getSubjectEpisodes = vi.fn(async (subjectId) => ({
      total: 1,
      data: [episodeCollection(subjectId * 10, subjectId, 1, '2026-07-01')]
    }));

    const result = await syncAnimeCollections({
      username: 'sai',
      today: '2026-07-19',
      mode: 'incremental',
      client: bangumiClient({
        getAnimeCollections: vi.fn(async (_username, type) => ({
          total: type === 3 ? 2 : 0,
          data: type === 3 ? [stable, changed] : []
        })),
        getSubjectEpisodes
      }),
      repository: syncRepository({
        listCollectionSnapshots: vi.fn<SyncRepository['listCollectionSnapshots']>(async () => [
          {
            subjectId: 1,
            collectionType: 3,
            remoteUpdatedAt: '1720000000',
            fingerprint: collectionFingerprint(3, stable),
            syncedAt: '2026-07-19T00:00:00.000Z'
          },
          {
            subjectId: 2,
            collectionType: 3,
            remoteUpdatedAt: '1720000000',
            fingerprint: 'old',
            syncedAt: '2026-07-19T00:00:00.000Z'
          }
        ]),
        upsertCollectionSnapshot: vi.fn(async () => undefined)
      })
    });

    expect(getSubjectEpisodes.mock.calls.map(([subjectId]) => subjectId)).toEqual([2]);
    expect(result).toMatchObject({
      mode: 'incremental',
      subjectsSynced: 1,
      episodesSynced: 1,
      changedSubjectIds: [2]
    });
  });

  it('applies a local whole-series date and time correction', () => {
    const corrected = applyBroadcastOverrides(
      new Map([[501, { airDate: '2026-07-25', airTime: '00:30', dayOffset: 0, source: 'Yuc Wiki' }]]),
      [{ subjectId: 501, airDate: '2026-07-11', airTime: '01:00', dateShiftDays: -7, updatedAt: '2026-07-30' }]
    );

    expect(corrected.get(501)).toEqual({
      airDate: '2026-07-18',
      airTime: '01:00',
      dayOffset: -7,
      source: '本地修正'
    });
  });

  it('bounds simultaneous page reads and keeps offsets in order for a long wishlist', async () => {
    let active = 0;
    let peak = 0;
    const offsets: number[] = [];
    const getAnimeCollections: BangumiClient['getAnimeCollections'] = async (_, type, limit, offset) => {
      if (type !== 1) return { total: 0, data: [] };
      peak = Math.max(peak, ++active);
      offsets.push(offset);
      await Promise.resolve();
      active--;
      return { total: 101, data: Array.from({ length: Math.min(limit, 101 - offset) }, (_item, i) => collection(offset + i + 1, 1)) };
    };
    const saved: number[] = [];
    await syncAnimeCollections({
      username: 'sai', pageSize: 15, client: bangumiClient({ getAnimeCollections }),
      repository: syncRepository({ upsertSubject: async (subject) => { saved.push(subject.id); } })
    });
    expect(peak).toBeLessThanOrEqual(3);
    expect(offsets).toEqual([0, 15, 30, 45, 60, 75, 90]);
    expect(saved).toEqual(Array.from({ length: 101 }, (_, i) => i + 1));
  });

  it('paginates wishlist, watching, and held independently without fetching wishlist episodes', async () => {
    const getAnimeCollections = vi.fn(async (_username: string, type: 1 | 3 | 4, _limit: number, offset: number) => {
      if (type === 1) {
        return { total: 1, data: [collection(1, 1, { date: '2024-10-03' })] };
      }
      if (type === 3 && offset === 0) {
        return { total: 2, data: [collection(3, 3)] };
      }
      if (type === 3) {
        return { total: 2, data: [collection(4, 3, { date: 'not-a-date' })] };
      }
      return { total: 1, data: [collection(5, 4)] };
    });
    const getSubjectEpisodes = vi.fn<BangumiClient['getSubjectEpisodes']>(async () => ({ total: 0, data: [] }));
    const setSubjectCollectionType = vi.fn();
    const savedSubjects: SubjectWrite[] = [];
    const replacedSubjectIds: number[] = [];
    const repository = syncRepository({
      upsertSubject: vi.fn(async (subject) => { savedSubjects.push(subject); }),
      replaceSubjectEpisodes: vi.fn(async (subjectId) => { replacedSubjectIds.push(subjectId); })
    });

    const result = await syncAnimeCollections({
      username: 'sai',
      today: '2026-07-19',
      pageSize: 1,
      client: bangumiClient({ getAnimeCollections, getSubjectEpisodes, setSubjectCollectionType }),
      repository
    });

    expect(getAnimeCollections.mock.calls).toEqual([
      ['sai', 1, 1, 0],
      ['sai', 3, 1, 0],
      ['sai', 4, 1, 0],
      ['sai', 3, 1, 1]
    ]);
    expect(getSubjectEpisodes).not.toHaveBeenCalledWith(1, expect.anything(), expect.anything());
    expect(getSubjectEpisodes.mock.calls.map(([subjectId]) => subjectId)).toEqual([3, 4, 5]);
    expect(replacedSubjectIds).toEqual([3, 4, 5]);
    expect(savedSubjects.map(({ id, airYear }) => ({ id, airYear }))).toEqual([
      { id: 1, airYear: 2024 },
      { id: 3, airYear: null },
      { id: 4, airYear: null },
      { id: 5, airYear: null }
    ]);
    expect(setSubjectCollectionType).not.toHaveBeenCalled();
    expect(result).toEqual({ subjectsSynced: 4, episodesSynced: 0 });
  });

  it.each([
    [1, 0, ['2026-07-05', '2026-07-19', '2026-07-28', ''], ['2026-07-06', '2026-07-20', '2026-07-29', '']],
    [7, 0, ['2026-07-06', '2026-07-13'], ['2026-07-05', '2026-07-12']],
    [1, 1, ['2026-07-05', '2026-07-12'], ['2026-07-06', '2026-07-13']],
    [1, 0, ['2026-07-06', '2026-07-13'], ['2026-07-06', '2026-07-13']],
    [1, 0, ['2026-07-02', '2026-07-12', '2026-07-19'], ['2026-07-03', '2026-07-13', '2026-07-20']]
  ] as const)('aligns regular episodes to weekday %i after source shift %i, retaining gaps (%j)', async (airWeekday, dayOffset, dates, expected) => {
    const saved: EpisodeRow[] = [];
    const schedules = dayOffset ? new Map([[1, { airDate: '2026-07-06', airTime: '00:00', dayOffset }]]) : new Map();
    const client = bangumiClient({
      getBroadcastCatalog: async () => broadcastCatalog(schedules),
      getAnimeCollections: async (_, type) => ({ total: type === 3 ? 1 : 0, data: type === 3 ? [collection(1, 3)] : [] }),
      getSubjectEpisodes: async () => ({ total: dates.length, data: dates.map((date, i) => episodeCollection(11 + i, 1, i + 1, date)) })
    });
    await syncAnimeCollections({
      username: 'sai', today: '2026-07-19', client,
      repository: syncRepository({
        listBroadcastOverrides: async () => [{ subjectId: 1, airWeekday, airTime: '00:30', updatedAt: '2026-07-01' }],
        replaceSubjectEpisodes: async (_, episodes) => { saved.push(...episodes); }
      })
    });
    expect(saved.map(ep => ep.airdate)).toEqual(expected);
    expect(saved.every(ep => ep.airTime === '00:30')).toBe(true);
  });

  it('keeps late-night and one-week broadcast date corrections', async () => {
    const savedEpisodes: EpisodeRow[] = [];
    const schedules = new Map([
      [1, { airDate: '2026-07-02', airTime: '01:30', dayOffset: 1 }],
      [2, { airDate: '2026-06-27', airTime: '20:30', dayOffset: 0 }]
    ]);
    const client = bangumiClient({
      getBroadcastCatalog: vi.fn(async () => broadcastCatalog(schedules)),
      getAnimeCollections: vi.fn(async (_username, type) => ({
        total: type === 3 ? 2 : 0,
        data: type === 3 ? [collection(1, 3), collection(2, 3)] : []
      })),
      getSubjectEpisodes: vi.fn(async (subjectId) => ({
        total: 2,
        data: subjectId === 1
          ? [episodeCollection(11, 1, 1, '2026-07-01'), episodeCollection(12, 1, 2, '2026-07-08')]
          : [episodeCollection(21, 2, 1, '2026-07-04'), episodeCollection(22, 2, 2, '2026-07-11')]
      }))
    });

    await syncAnimeCollections({
      username: 'sai',
      today: '2026-07-19',
      client,
      repository: syncRepository({
        replaceSubjectEpisodes: vi.fn(async (_subjectId, episodes) => { savedEpisodes.push(...episodes); })
      })
    });

    expect(savedEpisodes.map(({ id, airdate, airTime }) => ({ id, airdate, airTime }))).toEqual([
      { id: 11, airdate: '2026-07-02', airTime: '01:30' },
      { id: 12, airdate: '2026-07-09', airTime: '01:30' },
      { id: 21, airdate: '2026-06-27', airTime: '20:30' },
      { id: 22, airdate: '2026-07-04', airTime: '20:30' }
    ]);
  });

  it.each([
    ['an incomplete list', []],
    ['conflicting subject IDs', [{ ...collection(2, 3), subject_id: 1 }]]
  ] as const)('does not reconcile or start titles from %s', async (_case, entries) => {
    const repository = syncRepository({
      listCollectionSnapshots: async () => [
        { subjectId: 1, collectionType: 3, remoteUpdatedAt: null, fingerprint: '', syncedAt: '' }
      ]
    });
    const client = bangumiClient({
      getAnimeCollections: async (_, type) => ({ total: type === 3 ? 1 : 0, data: type === 3 ? [...entries] : [] }),
      getSubjectCollection: vi.fn(async () => null)
    });
    await expect(syncAnimeCollections({ username: 'sai', client, repository })).rejects.toMatchObject({ kind: 'invalid-response' });
    expect(client.getSubjectCollection).not.toHaveBeenCalled();
    expect(repository.deleteSubject).not.toHaveBeenCalled();
    expect(repository.deleteCollectionSnapshot).not.toHaveBeenCalled();
  });

  it.each(['truncated', 'duplicate', 'wrong subject', 'missing total', 'incomplete episode'] as const)('preserves cached episodes on invalid data (%s)', async failure => {
    const repository = syncRepository();
    const episode = episodeCollection(11, 1, 1, '2026-07-01');
    const client = bangumiClient({
      getAnimeCollections: async (_, type) => type === 3 ? { total: 1, data: [collection(1, 3)] } : { total: 0, data: [] },
      getSubjectEpisodes: async (_, _limit, offset) => {
        if (failure === 'truncated') return { total: 2, data: offset ? [] : [episode] };
        if (failure === 'duplicate') return { total: 2, data: [episode, episode] };
        if (failure === 'missing total') return { data: [] };
        if (failure === 'incomplete episode') {
          Reflect.deleteProperty(episode.episode, 'name');
          return { total: 1, data: [episode] };
        }
        return { total: 1, data: [episodeCollection(21, 2, 1, '2026-07-01')] };
      }
    });
    await expect(syncAnimeCollections({ username: 'sai', client, repository })).rejects.toMatchObject({ kind: 'invalid-response' });
    expect(repository.upsertSubject).not.toHaveBeenCalled();
    expect(repository.replaceSubjectEpisodes).not.toHaveBeenCalled();
    expect(repository.upsertCollectionSnapshot).not.toHaveBeenCalled();
  });

  it('continues from the returned episode count when the server caps page size', async () => {
    const getSubjectEpisodes = vi.fn(async (_id, _limit, offset) => ({
      total: 3, data: [episodeCollection(offset + 1, 1, offset + 1, '2026-07-01')]
    }));
    const client = bangumiClient({
      getAnimeCollections: async (_, type) => type === 3 ? { total: 1, data: [collection(1, 3)] } : { total: 0, data: [] },
      getSubjectEpisodes
    });
    const result = await syncAnimeCollections({ username: 'sai', client, repository: syncRepository() });
    expect(getSubjectEpisodes.mock.calls.map(([, , offset]) => offset)).toEqual([0, 1, 2]);
    expect(result.episodesSynced).toBe(3);
  });

  it('paginates every episode collection', async () => {
    const getSubjectEpisodes = vi
      .fn()
      .mockResolvedValueOnce({ total: 1001, data: Array.from({ length: 1000 }, (_, i) => episodeCollection(i + 1, 1, i + 1, '2026-07-01')) })
      .mockResolvedValueOnce({ total: 1001, data: [episodeCollection(1001, 1, 1001, '2026-07-02')] });

    const result = await syncAnimeCollections({
      username: 'sai',
      today: '2026-07-19',
      client: bangumiClient({
        getAnimeCollections: vi.fn(async (_username, type) => ({
          total: type === 3 ? 1 : 0,
          data: type === 3 ? [collection(1, 3)] : []
        })),
        getSubjectEpisodes
      }),
      repository: syncRepository()
    });

    expect(getSubjectEpisodes.mock.calls).toEqual([[1, 1000, 0], [1, 1000, 1000]]);
    expect(result.episodesSynced).toBe(1001);
  });

  it('reports subject progress and limits episode fetches to three at a time', async () => {
    let activeRequests = 0;
    let maxActiveRequests = 0;
    const progress: SyncProgress[] = [];
    const getSubjectEpisodes = vi.fn(async () => {
      activeRequests += 1;
      maxActiveRequests = Math.max(maxActiveRequests, activeRequests);
      await new Promise((resolve) => setTimeout(resolve, 10));
      activeRequests -= 1;
      return { total: 0, data: [] };
    });

    await syncAnimeCollections({
      username: 'sai',
      today: '2026-07-19',
      client: bangumiClient({
        getAnimeCollections: vi.fn(async (_username, type) => ({
          total: type === 3 ? 7 : 0,
          data: type === 3 ? Array.from({ length: 7 }, (_, index) => collection(index + 1, 3)) : []
        })),
        getSubjectEpisodes
      }),
      repository: syncRepository(),
      onProgress: (update) => progress.push(update)
    });

    expect(maxActiveRequests).toBe(3);
    expect(progress).toEqual(Array.from({ length: 8 }, (_, processedSubjects) => ({
      processedSubjects,
      totalSubjects: 7
    })));
  });

  it('keeps cached data for one failed subject and completes the rest of the sync', async () => {
    const progress: SyncProgress[] = [];
    const replacedSubjectIds: number[] = [];
    const setSetting = vi.fn(async () => undefined);
    const result = await syncAnimeCollections({
      username: 'sai',
      today: '2026-07-19',
      client: bangumiClient({
        getAnimeCollections: vi.fn(async (_username, type) => ({
          total: type === 3 ? 3 : 0,
          data: type === 3 ? [collection(1, 3), collection(2, 3), collection(3, 3)] : []
        })),
        getSubjectEpisodes: vi.fn(async (subjectId) => {
          if (subjectId === 2) throw new BangumiApiError('private upstream body', 429);
          return { total: 0, data: [] };
        })
      }),
      repository: syncRepository({
        setSetting,
        replaceSubjectEpisodes: vi.fn(async (subjectId) => { replacedSubjectIds.push(subjectId); })
      }),
      onProgress: (update) => progress.push(update)
    });

    expect(result).toEqual({
      subjectsSynced: 2, episodesSynced: 0, subjectsFailed: 1, retryPending: true,
      failures: [{ subjectId: 2, subjectName: '番剧 2', error: 'Bangumi 请求过于频繁，请稍后重试' }]
    });
    expect(setSetting).toHaveBeenCalledWith('last_error', '1 部同步失败，保留旧缓存：番剧 2：Bangumi 请求过于频繁，请稍后重试');
    expect(JSON.stringify(result)).not.toContain('private upstream body');
    expect(replacedSubjectIds.sort()).toEqual([1, 3]);
    expect(progress.at(-1)).toEqual({ processedSubjects: 3, totalSubjects: 3 });
  });

  it('does not publish a changed id when that subject failed to refresh', async () => {
    const remote = [collection(1, 3), collection(2, 3)];
    const result = await syncAnimeCollections({
      username: 'sai',
      today: '2026-07-19',
      mode: 'incremental',
      client: bangumiClient({
        getAnimeCollections: vi.fn(async (_username, type) => ({ total: type === 3 ? 2 : 0, data: type === 3 ? remote : [] })),
        getSubjectEpisodes: vi.fn(async (subjectId) => {
          if (subjectId === 2) throw new BangumiApiError('temporary');
          return { total: 0, data: [] };
        })
      }),
      repository: syncRepository({
        listCollectionSnapshots: vi.fn(async () => []),
        upsertCollectionSnapshot: vi.fn(async () => undefined)
      })
    });

    expect(result.changedSubjectIds).toEqual([1]);
  });

  it('reports a temporary outage even when another episode request was already refused', async () => {
    const outage = new BangumiApiError('connection reset', 502, undefined, 'network');
    const client = bangumiClient({
      getAnimeCollections: async (_, type) => type === 3
        ? { total: 2, data: [collection(1, 3), collection(2, 3)] } : { total: 0, data: [] },
      getSubjectEpisodes: vi.fn().mockRejectedValueOnce(new BangumiApiError('denied', 403)).mockRejectedValueOnce(outage)
    });
    await expect(syncAnimeCollections({ username: 'sai', client, repository: syncRepository() })).rejects.toBe(outage);
  });

  it.each([401, 429, 504])('preserves the actual HTTP %s cause when every episode collection request fails', async (status) => {
    const failure = new BangumiApiError('private upstream body', status);
    await expect(syncAnimeCollections({
      username: 'sai',
      today: '2026-07-19',
      client: bangumiClient({
        getAnimeCollections: vi.fn(async (_username, type) => ({
          total: type === 3 ? 2 : 0,
          data: type === 3 ? [collection(1, 3), collection(2, 3)] : []
        })),
        getSubjectEpisodes: vi.fn(async () => { throw failure; })
      }),
      repository: syncRepository()
    })).rejects.toBe(failure);
  });

  it('moves a queued next-quarter wishlist subject to watching when the quarter starts', async () => {
    const setSubjectCollectionType = vi.fn(async () => undefined);
    const savedSubjects: SubjectWrite[] = [];
    const setSetting = vi.fn(async () => undefined);
    const result = await syncAnimeCollections({
      username: 'sai',
      today: '2026-10-01',
      client: bangumiClient({
        getAnimeCollections: vi.fn(async (_username, type) => ({
          total: type === 1 ? 1 : 0,
          data: type === 1 ? [collection(501, 1, { date: '2026-10-01' })] : []
        })),
        getSubjectEpisodes: vi.fn(async () => ({ total: 0, data: [] })),
        setSubjectCollectionType,
        getBroadcastCatalog: vi.fn(async () => broadcastCatalog(new Map(), '2026Q4', 501))
      }),
      repository: syncRepository({
        getSetting: vi.fn(async (key) => key === 'auto_watch_queue'
          ? JSON.stringify([{ subjectId: 501, seasonKey: '2026Q4' }])
          : null),
        setSetting,
        upsertSubject: vi.fn(async (subject) => { savedSubjects.push(subject); })
      })
    });

    expect(setSubjectCollectionType).toHaveBeenCalledWith(501, 3);
    expect(savedSubjects).toEqual([expect.objectContaining({ id: 501, collectionType: 3, plannerMode: 'seasonal' })]);
    expect(setSetting).toHaveBeenCalledWith('auto_watch_queue', '[]');
    expect(result.subjectsSynced).toBe(1);
  });

  it('keeps a title queued while another title is being activated', async () => {
    let queue = JSON.stringify([{ subjectId: 501, seasonKey: '2026Q4' }]);
    let releaseActivation!: () => void;
    let activationStarted!: () => void;
    const activationGate = new Promise<void>((resolve) => { releaseActivation = resolve; });
    const activationSignal = new Promise<void>((resolve) => { activationStarted = resolve; });
    const repository = syncRepository({
      getSetting: vi.fn(async (key) => key === 'auto_watch_queue' ? queue : null),
      setSetting: vi.fn(async (key, value) => { if (key === 'auto_watch_queue') queue = value; })
    });
    const syncing = syncAnimeCollections({
      username: 'sai',
      today: '2026-10-01',
      client: bangumiClient({
        getAnimeCollections: vi.fn(async (_username, type) => ({
          total: type === 1 ? 1 : 0,
          data: type === 1 ? [collection(501, 1, { date: '2026-10-01' })] : []
        })),
        getSubjectEpisodes: vi.fn(async () => ({ total: 0, data: [] })),
        setSubjectCollectionType: vi.fn(async () => {
          activationStarted();
          await activationGate;
        }),
        getBroadcastCatalog: vi.fn(async () => broadcastCatalog(new Map(), '2026Q4', 501))
      }),
      repository
    });
    await activationSignal;

    const queueing = queueAutoWatchSubject(repository, { subjectId: 502, seasonKey: '2026Q4' });
    releaseActivation();
    await Promise.all([syncing, queueing]);

    expect(JSON.parse(queue)).toEqual([{ subjectId: 502, seasonKey: '2026Q4' }]);
  });
});

describe('parseAutoWatchQueue', () => {
  it('keeps valid entries and ignores malformed saved entries', () => {
    expect(parseAutoWatchQueue(JSON.stringify([
      { subjectId: 501, seasonKey: '2026Q4' },
      { subjectId: '502', seasonKey: '2026Q4' },
      { subjectId: 503, seasonKey: ['2026Q4'] }
    ]))).toEqual([{ subjectId: 501, seasonKey: '2026Q4' }]);
    expect(parseAutoWatchQueue('{broken')).toEqual([]);
  });
});

describe('rebuildBacklogPlan', () => {
  it('keeps retired planner calls inert without writing tasks or a rotation cursor', async () => {
    const setSetting = vi.fn();
    const repository = syncRepository({
      replaceBacklogTasks: vi.fn(async () => { throw new Error('replace failed'); }),
      setSetting
    });

    await expect(rebuildBacklogPlan({ repository: repository as Repository, today: '2026-07-19', includeToday: false }))
      .resolves.toBeUndefined();

    expect(repository.replaceBacklogTasks).not.toHaveBeenCalled();
    expect(setSetting).not.toHaveBeenCalledWith('backlog_rotation_cursor', expect.anything());
  });
});

function bangumiClient(overrides: Partial<BangumiClient> = {}): BangumiClient {
  return {
    getMe: vi.fn(),
    getCalendar: vi.fn(async () => []),
    getAnimeCollections: vi.fn(async () => ({ total: 0, data: [] })),
    getSubjectEpisodes: vi.fn(async () => ({ total: 0, data: [] })),
    getBroadcastCatalog: vi.fn(async () => broadcastCatalog()),
    markEpisodesWatched: vi.fn(),
    markEpisodesUnwatched: vi.fn(),
    setSubjectCollectionType: vi.fn(),
    addSubjectToWatching: vi.fn(),
    addSubjectToWishlist: vi.fn(),
    searchAnimeSubjects: vi.fn(async () => []),
    ...overrides
  };
}

function syncRepository(overrides: Partial<SyncRepository> = {}): SyncRepository {
  return {
    listCollectionSnapshots: vi.fn(async () => []),
    upsertCollectionSnapshot: vi.fn(async () => undefined),
    invalidateCollectionSnapshot: vi.fn(async () => undefined),
    deleteCollectionSnapshot: vi.fn(async () => undefined),
    listSubjectsByCollection: vi.fn(async () => []),
    getSubject: vi.fn(async () => null),
    deleteSubject: vi.fn(async () => undefined),
    upsertSubject: vi.fn(),
    listSubjectProgressEpisodes: vi.fn(async () => []),
    setSubjectLastWatchedAt: vi.fn(async () => undefined),
    recordSubjectWatchedAt: vi.fn(async () => undefined),
    replaceSubjectEpisodes: vi.fn(),
    getSetting: vi.fn(async () => null),
    setSetting: vi.fn(),
    listSubjectsByMode: vi.fn(async () => []),
    listBacklogTasks: vi.fn(async () => []),
    replaceBacklogTasks: vi.fn(),
    lockBacklogDate: vi.fn(),
    listSkippedBacklogDates: vi.fn(async () => []),
    listBacklogExclusions: vi.fn(async () => []),
    prunePlannerState: vi.fn(),
    listBroadcastOverrides: vi.fn(async () => []),
    ...overrides
  };
}

function collection(id: number, type: 1 | 3 | 4, subject: { date?: string; eps?: number } = {}) {
  return {
    subject_id: id,
    type,
    ep_status: 0,
    subject: { id, name: `Subject ${id}`, name_cn: `番剧 ${id}`, eps: 12, images: {}, ...subject }
  };
}

function episodeCollection(id: number, subjectId: number, ep: number, airdate: string, episodeType = 0) {
  return {
    type: 0,
    updated_at: 0,
    episode: { id, subject_id: subjectId, type: episodeType, sort: ep, ep, name: `Episode ${ep}`, name_cn: '', airdate }
  };
}

function broadcastCatalog(schedules = new Map(), seasonKey = '2026Q3', subjectId = 999): BroadcastCatalog {
  return {
    schedules,
    seasonWindow: {
      currentSeasonKey: seasonKey,
      previousSeasonKey: seasonKey === '2026Q4' ? '2026Q3' : '2026Q2',
      anchorDate: '2026-07-01',
      overlapThrough: '2026-07-14',
      authoritative: true,
      activeSubjectIds: new Set([subjectId]),
      entries: new Map([[subjectId, {
        subjectId,
        seasonKey,
        seasonKind: 'new',
        normalPremiereDate: '2026-07-01',
        airTime: '20:00',
        dayOffset: 0
      }]])
    }
  };
}

describe('safe sync errors', () => {
  it('does not mistake an HTTP response with a cause for a network outage', () => {
    expect(getSafeSyncErrorMessage(new BangumiApiError('private upstream body', 503, new Error('private cause'))))
      .toBe('Bangumi 服务暂时不可用（HTTP 503），请稍后重试');
  });

  it('distinguishes invalid payloads, token renewal and socket failures', () => {
    expect(getSafeSyncErrorMessage(new BangumiApiError('private', 502, new SyntaxError('private'), 'invalid-response')))
      .toBe('Bangumi 返回的数据异常，请稍后重试');
    expect(getSafeSyncErrorMessage(new BangumiApiError('private', 503, new Error('private'), 'authentication')))
      .toBe('Bangumi 登录续期暂时失败，请稍后重试');
    expect(getSafeSyncErrorMessage(new BangumiApiError('private', 502, undefined, 'network', 'ECONNRESET')))
      .toBe('Bangumi 连接被中断（ECONNRESET），请稍后重试');
  });
  it.each<[number, string]>([
    [401, 'Bangumi 授权已失效，请重新连接'],
    [403, 'Bangumi 拒绝了请求，请检查授权权限'],
    [404, 'Bangumi 请求的资源不存在（HTTP 404）'],
    [429, 'Bangumi 请求过于频繁，请稍后重试'],
    [500, 'Bangumi 服务暂时不可用（HTTP 500），请稍后重试'],
    [504, 'Bangumi 请求超时，请稍后重试']
  ])('explains HTTP %s without exposing response data', (status, message) => {
    expect(getSafeSyncErrorMessage(new BangumiApiError('secret-token', status))).toBe(message);
  });

  it('distinguishes network failures and local credential failures', () => {
    expect(getSafeSyncErrorMessage(new BangumiApiError('Bangumi API request failed', 502, new TypeError('fetch failed')))).toBe('无法连接 Bangumi，请检查网络后重试');
    expect(getSafeSyncErrorMessage(Object.assign(new Error('个人令牌已失效，请重新连接 Bangumi'), { statusCode: 401, expose: true }))).toBe('Bangumi 授权已失效，请重新连接');
    expect(getSafeSyncErrorMessage(new Error('secret-token'))).toBe('Bangumi 同步失败，请稍后再试');
  });
});
