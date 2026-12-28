import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRepository, type Repository } from '../../src/server/db.js';
import type { EpisodeRow } from '../../src/server/types.js';

describe('repository', () => {
  let tempDir: string;
  let repository: Repository;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'bwp-db-'));
    repository = createRepository(join(tempDir, 'test.sqlite'));
  });

  afterEach(() => {
    repository.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('updates the subject watched progress when marking an episode watched locally', async () => {
    await repository.upsertSubject({
      id: 1,
      name: 'Test Anime',
      nameCn: '测试番剧',
      eps: 12,
      epStatus: 1,
      image: null,
      url: 'https://bgm.tv/subject/1'
    });
    await repository.replaceSubjectEpisodes(1, [
      episode({ id: 10, sort: 1, ep: 1, collectionType: 2 }),
      episode({ id: 11, sort: 2, ep: 2, collectionType: 0 }),
      episode({ id: 12, sort: 3, ep: 3, collectionType: 0 })
    ]);

    await repository.markEpisodeWatched(11);

    const subjects = await repository.listSubjects();
    expect(subjects[0]).toMatchObject({
      epStatus: 2,
      nextEpisode: expect.objectContaining({ id: 12, sort: 3 })
    });
  });

  it('rolls back a failed batch and never changes an episode belonging to another subject', async () => {
    await repository.upsertSubject({ ...baseSubject(), epStatus: 0 });
    await repository.upsertSubject({ ...baseSubject(), id: 2, epStatus: 0 });
    await repository.replaceSubjectEpisodes(1, [
      episode({ id: 11, snoozedUntil: '2026-07-20' }), episode({ id: 12, ep: 3 })
    ]);
    await repository.replaceSubjectEpisodes(2, [episode({ id: 21, subjectId: 2 })]);
    await expect(repository.setEpisodeProgress(1, [
      { id: 11, collectionType: 2 }, { id: 12, collectionType: Number.NaN }
    ])).rejects.toThrow();
    expect(await repository.getEpisode(11)).toMatchObject({ collectionType: 0, snoozedUntil: '2026-07-20' });
    expect((await repository.getSubject(1))?.epStatus).toBe(0);
    await repository.setEpisodeProgress(1, [11, 12, 21].map(id => ({ id, collectionType: 2 })));
    expect((await repository.getSubject(1))?.epStatus).toBe(2);
    expect((await repository.getEpisode(21))?.collectionType).toBe(0);
    expect((await repository.getSubject(2))?.epStatus).toBe(0);
  });

  it('counts a single watched later episode instead of treating its number as completed progress', async () => {
    await repository.upsertSubject({ id: 1, name: 'Test', nameCn: '', eps: 12, epStatus: 0, image: null, url: '' });
    await repository.replaceSubjectEpisodes(1, [
      episode({ id: 11, sort: 1, ep: 1, collectionType: 0 }),
      episode({ id: 12, sort: 10, ep: 10, collectionType: 0 }),
      episode({ id: 13, sort: 11, ep: 11, collectionType: 0 })
    ]);

    await repository.markEpisodeWatched(12);
    expect((await repository.getSubject(1))?.epStatus).toBe(1);
    await repository.markEpisodeWatched(12);
    expect((await repository.getSubject(1))?.epStatus).toBe(1);
    await repository.markEpisodeWatched(13);
    expect((await repository.getSubject(1))?.epStatus).toBe(2);
    await repository.markEpisodeUnwatched(12);
    expect((await repository.getSubject(1))?.epStatus).toBe(1);
    expect((await repository.getEpisode(11))?.collectionType).toBe(0);
  });

  it('recomputes subject progress and pending episodes when marking an episode unwatched locally', async () => {
    await repository.upsertSubject({
      id: 1,
      name: 'Test Anime',
      nameCn: '测试番剧',
      eps: 12,
      epStatus: 3,
      image: null,
      url: 'https://bgm.tv/subject/1'
    });
    await repository.replaceSubjectEpisodes(1, [
      episode({ id: 10, sort: 1, ep: 1, collectionType: 2 }),
      episode({ id: 11, sort: 2, ep: 2, collectionType: 2 }),
      episode({ id: 12, sort: 3, ep: 3, collectionType: 0 })
    ]);

    await repository.markEpisodeUnwatched(11);

    const subjects = await repository.listSubjects();
    expect(subjects[0]).toMatchObject({
      epStatus: 1,
      nextEpisode: expect.objectContaining({ id: 11 }),
      mainEpisodes: [
        expect.objectContaining({ id: 10, collectionType: 2 }),
        expect.objectContaining({ id: 11, collectionType: 0 }),
        expect.objectContaining({ id: 12, collectionType: 0 })
      ],
      unwatchedMainEpisodeCount: 2
    });
  });

  it('counts all unwatched main episodes for each subject', async () => {
    await repository.upsertSubject({
      id: 1,
      name: 'Test Anime',
      nameCn: '测试番剧',
      eps: 12,
      epStatus: 1,
      image: null,
      url: 'https://bgm.tv/subject/1'
    });
    await repository.replaceSubjectEpisodes(1, [
      episode({ id: 11, sort: 2, ep: 2, collectionType: 0 }),
      episode({ id: 12, sort: 3, ep: 3, collectionType: 0 }),
      episode({ id: 13, sort: 4, ep: 4, collectionType: 2 }),
      episode({ id: 14, sort: 1, ep: null, episodeType: 1, collectionType: 0 })
    ]);

    const subjects = await repository.listSubjects();

    expect(subjects[0]).toMatchObject({
      unwatchedMainEpisodeCount: 2,
      nextEpisode: expect.objectContaining({ id: 11 }),
      mainEpisodes: [
        expect.objectContaining({ id: 11, sort: 2 }),
        expect.objectContaining({ id: 12, sort: 3 }),
        expect.objectContaining({ id: 13, sort: 4 })
      ],
      unwatchedMainEpisodes: [
        expect.objectContaining({ id: 11, sort: 2 }),
        expect.objectContaining({ id: 12, sort: 3 })
      ]
    });
  });

  it.each([
    ['missing later date', '2020-01-01', ''],
    ['earlier later date', '2020-01-08', '2020-01-01'],
    ['reversed broadcast times', '2020-01-01', '2020-01-01']
  ])('selects the next unwatched episode by progress despite %s', async (_case, firstAirdate, secondAirdate) => {
    await repository.upsertSubject({
      id: 1, name: 'Old Anime', nameCn: '旧番', eps: 3, epStatus: 0,
      image: null, url: '', collectionType: 3, plannerMode: 'backlog'
    });
    await repository.replaceSubjectEpisodes(1, [
      episode({ id: 12, sort: 2, ep: 2, airdate: secondAirdate, airTime: '01:00' }),
      episode({ id: 11, sort: 1, ep: 1, airdate: firstAirdate, airTime: '23:00' }),
      episode({ id: 13, sort: 3, ep: 3, airdate: '2020-01-15', airTime: '' })
    ]);

    expect((await repository.listSubjectsByMode('backlog', [3]))[0].nextEpisode?.id).toBe(11);
    await repository.markEpisodeWatched(11);
    expect((await repository.listSubjectsByMode('backlog', [3]))[0].nextEpisode?.id).toBe(12);
  });

  it('continues with a recognized final numbered special after all main episodes are watched', async () => {
    await repository.upsertSubject({ id: 1, name: 'Anime', nameCn: '', eps: 3, epStatus: 2, image: null, url: '' });
    await repository.replaceSubjectEpisodes(1, [
      episode({ id: 11, sort: 1, ep: 1, collectionType: 2 }),
      episode({ id: 12, sort: 2, ep: 2, collectionType: 2 }),
      episode({ id: 21, episodeType: 1, sort: 1, ep: 0, collectionType: 0 }),
      episode({ id: 23, episodeType: 1, sort: 3, ep: 0, collectionType: 0 })
    ]);

    expect((await repository.listSubjects())[0].nextEpisode?.id).toBe(23);
    await repository.markEpisodeWatched(23);
    expect((await repository.listSubjects())[0].nextEpisode).toBeNull();
  });

  it('uses a trailing numbered SP as the final progress episode without including ordinary SPs', async () => {
    await repository.upsertSubject({
      id: 1,
      name: 'Sound! Euphonium',
      nameCn: '吹响吧！上低音号',
      eps: 14,
      epStatus: 0,
      image: null,
      url: 'https://bgm.tv/subject/1'
    });
    await repository.replaceSubjectEpisodes(1, [
      ...Array.from({ length: 13 }, (_, index) => episode({
        id: 100 + index,
        sort: index + 1,
        ep: index + 1
      })),
      ...Array.from({ length: 7 }, (_, index) => episode({
        id: 200 + index,
        episodeType: 1,
        sort: index + 1,
        ep: 0
      })),
      episode({ id: 214, episodeType: 1, sort: 14, ep: 0 })
    ]);

    const [subject] = await repository.listSubjects();

    expect(subject.mainEpisodes).toHaveLength(13);
    expect(subject).toMatchObject({
      unwatchedProgressEpisodeCount: 14,
      progressEpisodes: [
        ...Array.from({ length: 13 }, (_, index) => expect.objectContaining({ id: 100 + index })),
        expect.objectContaining({ id: 214, episodeType: 1, sort: 14 })
      ]
    });
  });

  it('does not use SPs to fill multiple missing main episode slots', async () => {
    await repository.upsertSubject({
      id: 1,
      name: 'Incomplete Anime',
      nameCn: '尚未同步完整的番剧',
      eps: 14,
      epStatus: 0,
      image: null,
      url: 'https://bgm.tv/subject/1'
    });
    await repository.replaceSubjectEpisodes(1, [
      ...Array.from({ length: 12 }, (_, index) => episode({
        id: 100 + index,
        sort: index + 1,
        ep: index + 1
      })),
      episode({ id: 213, episodeType: 1, sort: 13, ep: 0 }),
      episode({ id: 214, episodeType: 1, sort: 14, ep: 0 })
    ]);

    const [subject] = await repository.listSubjects();

    expect(subject.progressEpisodes).toHaveLength(12);
  });

  it('orders subjects by the nearest next episode broadcast time', async () => {
    await repository.upsertSubject({
      id: 1,
      name: 'A Late Anime',
      nameCn: 'A 晚播',
      eps: 12,
      epStatus: 1,
      image: null,
      url: 'https://bgm.tv/subject/1'
    });
    await repository.upsertSubject({
      id: 2,
      name: 'Z Early Anime',
      nameCn: 'Z 早播',
      eps: 12,
      epStatus: 1,
      image: null,
      url: 'https://bgm.tv/subject/2'
    });
    await repository.replaceSubjectEpisodes(1, [episode({ id: 11, subjectId: 1, subjectName: 'A Late Anime', subjectNameCn: 'A 晚播', airTime: '23:30' })]);
    await repository.replaceSubjectEpisodes(2, [episode({ id: 21, subjectId: 2, subjectName: 'Z Early Anime', subjectNameCn: 'Z 早播', airTime: '21:00' })]);

    const subjects = await repository.listSubjects();

    expect(subjects.map((subject) => subject.id)).toEqual([2, 1]);
  });

  it('migrates old subjects without losing progress', async () => {
    const dbPath = join(tempDir, 'old.sqlite');
    const db = new Database(dbPath);
    db.exec(`
      create table subjects (
        id integer primary key,
        name text not null,
        name_cn text not null,
        eps integer not null,
        ep_status integer not null,
        image text,
        url text not null,
        updated_at text not null
      );
      insert into subjects values (1, 'Test Anime', '测试番剧', 12, 3, null, 'https://bgm.tv/subject/1', '2026-07-19T00:00:00Z');
      create table episodes (
        id integer primary key,
        subject_id integer not null,
        subject_name text not null,
        subject_name_cn text not null,
        subject_url text not null,
        episode_type integer not null,
        sort real not null,
        ep real,
        name text not null,
        name_cn text not null,
        airdate text not null,
        air_time text not null default '',
        collection_type integer not null,
        dismissed_at text,
        foreign key(subject_id) references subjects(id) on delete cascade
      );
      insert into episodes values (11, 1, 'Test Anime', '测试番剧', 'https://bgm.tv/subject/1', 0, 1, 1, 'episode', '第 1 集', '2026-07-08', '', 0, null);
    `);
    db.close();

    const migrated = createRepository(dbPath);

    expect(await migrated.getSubject(1)).toMatchObject({
      id: 1,
      epStatus: 3,
      collectionType: 3,
      plannerMode: 'seasonal',
      seasonKey: null,
      seasonKind: null,
      airYear: null,
      totalEpisodesKnown: false,
      completedAt: null
    });
    await expect(migrated.getEpisode(11)).resolves.toMatchObject({ id: 11, snoozedUntil: null });
    migrated.close();
  });

  it('keeps the special finale in progress only, even when loading multiple collection states', async () => {
    for (const id of [1, 2, 3]) {
      await repository.upsertSubject({ ...baseSubject(), id, eps: 3, plannerMode: id === 3 ? 'seasonal' : 'backlog',
        collectionType: id === 2 ? 4 : 3 });
    }
    await repository.replaceSubjectEpisodes(1, [
      episode({ id: 13, sort: 3, ep: 0, episodeType: 1 }),
      episode({ id: 12, sort: 2, ep: 2, airdate: '2026-07-01' }),
      episode({ id: 11, sort: 1, ep: 1, collectionType: 2 })
    ]);
    await repository.replaceSubjectEpisodes(3, [episode({ id: 31, subjectId: 3 })]);

    const [active, held] = await repository.listSubjectsByMode('backlog', [3, 4]);
    expect(active).toMatchObject({
      id: 1, nextEpisode: { id: 12 }, mainEpisodes: [{ id: 11 }, { id: 12 }],
      progressEpisodes: [{ id: 11 }, { id: 12 }, { id: 13 }],
      unwatchedMainEpisodes: [{ id: 12 }], unwatchedMainEpisodeCount: 1, unwatchedProgressEpisodeCount: 2
    });
    expect(held).toMatchObject({ id: 2, nextEpisode: null, progressEpisodes: [], unwatchedMainEpisodeCount: 0 });
    expect(await repository.listSubjectsByMode('seasonal', [4])).toEqual([]);
  });

  it('matches original and Chinese wishlist titles literally, within the selected year', async () => {
    const wish = { ...baseSubject(), collectionType: 1 as const, plannerMode: null };
    await repository.upsertSubject({ ...wish, id: 1, name: 'A_100% Love', nameCn: '百分百', airYear: 2025 });
    await repository.upsertSubject({ ...wish, id: 2, name: 'AB1000 Love', nameCn: '另一部', airYear: 2026 });
    await repository.upsertSubject({ ...baseSubject(), id: 3, name: 'A_100% Love', airYear: 2025 });
    const ids = async (query: string, year: number | null = null) =>
      (await repository.listWishlist(query, year)).items.map(item => item.id);
    expect(await ids('love', 2025)).toEqual([1]);
    expect(await ids('百分')).toEqual([1]);
    expect(await ids('A_')).toEqual([1]);
    expect(await ids('%')).toEqual([1]);
    expect(await ids('百分', 2026)).toEqual([]);
  });

  it('separates seasonal, backlog, held, wishlist, and completed subjects', async () => {
    for (const subject of [
      { id: 1, name: 'Seasonal', nameCn: 'Seasonal' },
      { id: 2, name: 'Backlog', nameCn: 'Backlog' },
      { id: 3, name: 'Held', nameCn: 'Held' },
      { id: 4, name: 'Wishlist', nameCn: 'Wishlist', collectionType: 1 as const, plannerMode: null },
      { id: 5, name: 'Completed', nameCn: 'Completed' }
    ]) {
      await repository.upsertSubject({ ...baseSubject(), ...subject });
    }
    await repository.setSubjectState(2, { collectionType: 3, plannerMode: 'backlog', completedAt: null });
    await repository.setSubjectState(3, { collectionType: 4, plannerMode: null, completedAt: null });
    await repository.setSubjectState(5, { collectionType: 2, plannerMode: null, completedAt: '2026-07-19T00:00:00+08:00' });

    await expect(repository.listSubjectsByMode('seasonal', [3])).resolves.toEqual([
      expect.objectContaining({ id: 1, plannerMode: 'seasonal' })
    ]);
    await expect(repository.listSubjectsByMode('backlog', [3])).resolves.toEqual([
      expect.objectContaining({ id: 2, plannerMode: 'backlog' })
    ]);
    await expect(repository.listSubjectsByCollection([4])).resolves.toEqual([expect.objectContaining({ id: 3 })]);
    await expect(repository.listSubjectsByCollection([2])).resolves.toEqual([expect.objectContaining({ id: 5 })]);
    await expect(repository.listWishlist('', null)).resolves.toMatchObject({
      items: [expect.objectContaining({ id: 4, plannerMode: null })],
      years: []
    });
  });

  it('replaces only unlocked tasks in the requested range', async () => {
    await repository.upsertSubject(baseSubject());
    await repository.upsertSubject({ ...baseSubject(), id: 2, name: 'Second Anime', nameCn: '第二部番剧' });
    await repository.replaceSubjectEpisodes(1, [episode({ id: 11, airdate: '2026-07-19' })]);
    await repository.replaceSubjectEpisodes(2, [episode({ id: 21, subjectId: 2, subjectName: 'Second Anime', subjectNameCn: '第二部番剧', airdate: '2026-07-20' })]);
    await repository.replaceBacklogTasks({
      fromDate: '2026-07-19',
      throughDate: '2026-07-19',
      preserveLocked: false,
      tasks: [task({ episodeId: 11, plannedDate: '2026-07-19', locked: true })]
    });
    await repository.replaceBacklogTasks({
      fromDate: '2026-07-20',
      throughDate: '2026-07-25',
      preserveLocked: true,
      tasks: [task({ episodeId: 21, subjectId: 2, plannedDate: '2026-07-20', slot: 0, locked: false })]
    });

    expect(await repository.listBacklogTasks('2026-07-19', '2026-07-25')).toEqual([
      expect.objectContaining({ episodeId: 11, plannedDate: '2026-07-19', locked: true }),
      expect.objectContaining({ episodeId: 21, plannedDate: '2026-07-20', locked: false })
    ]);
  });

  it('does not reinsert a preserved locked task included in replacement input', async () => {
    await repository.upsertSubject(baseSubject());
    await repository.replaceSubjectEpisodes(1, [episode({ id: 11, airdate: '2026-07-20' })]);
    await repository.replaceBacklogTasks({
      fromDate: '2026-07-20',
      throughDate: '2026-07-20',
      preserveLocked: false,
      tasks: [task({ episodeId: 11, plannedDate: '2026-07-20', locked: true })]
    });

    await repository.replaceBacklogTasks({
      fromDate: '2026-07-20',
      throughDate: '2026-07-20',
      preserveLocked: true,
      tasks: [task({ episodeId: 11, plannedDate: '2026-07-20', locked: true })]
    });

    await expect(repository.listBacklogTasks('2026-07-20', '2026-07-20')).resolves.toEqual([
      expect.objectContaining({ episodeId: 11, plannedDate: '2026-07-20', locked: true })
    ]);
  });

  it('preserves planner state when replacing stable episode ids', async () => {
    await repository.upsertSubject(baseSubject());
    await repository.replaceSubjectEpisodes(1, [episode({ id: 11 })]);
    await repository.replaceBacklogTasks({
      fromDate: '2026-07-20',
      throughDate: '2026-07-20',
      preserveLocked: false,
      tasks: [task({ episodeId: 11, plannedDate: '2026-07-20' })]
    });
    await repository.excludeEpisodeOnDate('2026-07-20', 11);

    await repository.replaceSubjectEpisodes(1, [episode({ id: 11, name: 'updated episode' })]);

    await expect(repository.listBacklogTasks('2026-07-20', '2026-07-20')).resolves.toEqual([
      expect.objectContaining({ episodeId: 11, episode: expect.objectContaining({ name: 'updated episode' }) })
    ]);
    await expect(repository.listBacklogExclusions('2026-07-20', '2026-07-20')).resolves.toEqual([
      { plannedDate: '2026-07-20', episodeId: 11 }
    ]);
  });

  it('stores an episode snooze date and preserves it across synchronization', async () => {
    await repository.upsertSubject(baseSubject());
    await repository.replaceSubjectEpisodes(1, [episode({ id: 11 })]);

    await repository.snoozeEpisodeUntil(11, '2026-07-20');
    await expect(repository.getEpisode(11)).resolves.toMatchObject({ snoozedUntil: '2026-07-20' });

    await repository.replaceSubjectEpisodes(1, [episode({ id: 11, name: 'updated episode' })]);
    await expect(repository.getEpisode(11)).resolves.toMatchObject({
      name: 'updated episode',
      snoozedUntil: '2026-07-20'
    });
  });

  it('clears an episode snooze when synchronization changes its watched state', async () => {
    await repository.upsertSubject(baseSubject());
    await repository.replaceSubjectEpisodes(1, [episode({ id: 11, collectionType: 0 })]);
    await repository.snoozeEpisodeUntil(11, '2026-07-20');

    await repository.replaceSubjectEpisodes(1, [episode({ id: 11, collectionType: 2 })]);

    await expect(repository.getEpisode(11)).resolves.toMatchObject({
      collectionType: 2,
      snoozedUntil: null
    });
  });

  it('stores planner overrides by Shanghai date', async () => {
    await repository.upsertSubject(baseSubject());
    await repository.replaceSubjectEpisodes(1, [episode({ id: 21 })]);
    await repository.skipBacklogDate('2026-07-19');
    await repository.excludeEpisodeOnDate('2026-07-20', 21);

    await expect(repository.listSkippedBacklogDates('2026-07-19', '2026-07-25')).resolves.toEqual(['2026-07-19']);
    await expect(repository.listBacklogExclusions('2026-07-19', '2026-07-25')).resolves.toEqual([
      { plannedDate: '2026-07-20', episodeId: 21 }
    ]);
  });

  it('persists and removes local broadcast corrections', async () => {
    await repository.saveBroadcastOverride({
      subjectId: 501,
      airDate: '2026-07-19',
      airTime: '01:30',
      dateShiftDays: 1
    });

    await expect(repository.listBroadcastOverrides()).resolves.toEqual([
      expect.objectContaining({
        subjectId: 501,
        airDate: '2026-07-19',
        airTime: '01:30',
        dateShiftDays: 1,
        updatedAt: expect.any(String)
      })
    ]);

    await repository.deleteBroadcastOverride(501);
    await expect(repository.listBroadcastOverrides()).resolves.toEqual([]);
  });

  it('keeps legacy date corrections until replaced and round-trips weekday corrections after restart', async () => {
    const path = join(tempDir, 'old-schedules.sqlite');
    const db = new Database(path);
    db.exec(`
      create table broadcast_overrides (
        subject_id integer primary key, air_date text not null, air_time text not null,
        date_shift_days integer not null default 0, updated_at text not null
      );
      insert into broadcast_overrides values (501, '2026-07-19', '01:30', -7, '2026-07-01');
    `);
    db.close();

    const legacy = { subjectId: 501, airDate: '2026-07-19', airTime: '01:30', dateShiftDays: -7 };
    const weekly = { subjectId: 501, airWeekday: 1, airTime: '00:30' };
    const migrated = createRepository(path);
    try {
      expect(await migrated.listBroadcastOverrides()).toEqual([{ ...legacy, updatedAt: '2026-07-01' }]);
      await migrated.saveBroadcastOverride(weekly);
    } finally { migrated.close(); }

    const reopened = createRepository(path);
    try {
      expect(await reopened.listBroadcastOverrides()).toEqual([{ ...weekly, updatedAt: expect.any(String) }]);
      await reopened.saveBroadcastOverride(legacy);
      expect(await reopened.listBroadcastOverrides()).toEqual([{ ...legacy, updatedAt: expect.any(String) }]);
    } finally { reopened.close(); }
  });

  it('persists collection fingerprints used by incremental synchronization', async () => {
    await repository.upsertCollectionSnapshot({
      subjectId: 501,
      collectionType: 3,
      remoteUpdatedAt: '1720000000',
      fingerprint: 'first'
    });
    await repository.upsertCollectionSnapshot({
      subjectId: 501,
      collectionType: 4,
      remoteUpdatedAt: '1720000001',
      fingerprint: 'second'
    });

    await expect(repository.listCollectionSnapshots()).resolves.toEqual([
      expect.objectContaining({
        subjectId: 501,
        collectionType: 4,
        remoteUpdatedAt: '1720000001',
        fingerprint: 'second',
        syncedAt: expect.any(String)
      })
    ]);

    await repository.deleteCollectionSnapshot(501);
    await expect(repository.listCollectionSnapshots()).resolves.toEqual([]);
  });

  it('deletes cached episodes when a removed collection subject is deleted', async () => {
    await repository.upsertSubject({ ...baseSubject(), id: 501 });
    await repository.replaceSubjectEpisodes(501, [episode({ id: 5011, subjectId: 501 })]);

    await repository.deleteSubject(501);

    await expect(repository.getSubject(501)).resolves.toBeNull();
    await expect(repository.getEpisode(5011)).resolves.toBeNull();
  });

  it('recovers an interrupted durable operation after reopening SQLite', async () => {
    const dbPath = join(tempDir, 'operations.sqlite');
    repository.close();
    repository = createRepository(dbPath);
    const id = await repository.enqueueOperation({
      resourceKey: 'subject:501',
      kind: 'set_collection',
      payload: JSON.stringify({ subjectId: 501, type: 4 }),
      rollback: '{}',
      retryUntil: '2026-07-19T04:01:00.000Z'
    });
    await repository.markOperationAttempt(id, '2026-07-19T04:00:00.000Z');
    repository.close();

    repository = createRepository(dbPath);

    await expect(repository.getNextOperation()).resolves.toMatchObject({
      id,
      state: 'queued',
      attempts: 1,
      resourceKey: 'subject:501'
    });
    await expect(repository.countPendingOperations()).resolves.toBe(1);
    await repository.completeOperation(id);
    await expect(repository.countPendingOperations()).resolves.toBe(0);
  });

  it('keeps dismissed failures out of the queue and failure list after restart', async () => {
    const dbPath = join(tempDir, 'dismissed-operations.sqlite');
    repository.close();
    repository = createRepository(dbPath);
    const id = await repository.enqueueOperation({
      resourceKey: 'subject:501', kind: 'set_collection', payload: '{}', rollback: '{}',
      retryUntil: '2026-07-19T04:01:00.000Z'
    });
    await repository.failOperation(id, 'offline', '2026-07-19T04:01:00.000Z');
    await repository.dismissFailedOperation(id, '2026-07-19T04:02:00.000Z');
    repository.close();

    repository = createRepository(dbPath);
    await expect(repository.getOperation(id)).resolves.toMatchObject({ state: 'dismissed', lastError: 'offline' });
    await expect(repository.listFailedOperations()).resolves.toEqual([]);
    await expect(repository.getNextOperation()).resolves.toBeNull();
    await expect(repository.countPendingOperations()).resolves.toBe(0);
    await repository.retryOperation(id, '2026-07-19T04:03:00.000Z', '2026-07-19T04:02:00.000Z');
    await expect(repository.getOperation(id)).resolves.toMatchObject({ state: 'dismissed' });
  });

  it('renders a typical cached library within 300 ms', async () => {
    for (let subjectId = 1; subjectId <= 100; subjectId += 1) {
      await repository.upsertSubject({
        ...baseSubject(),
        id: subjectId,
        name: `Anime ${subjectId}`,
        nameCn: `动画 ${subjectId}`
      });
      await repository.replaceSubjectEpisodes(subjectId, Array.from({ length: 24 }, (_, index) => episode({
        id: subjectId * 100 + index,
        subjectId,
        subjectName: `Anime ${subjectId}`,
        subjectNameCn: `动画 ${subjectId}`,
        sort: index + 1,
        ep: index + 1
      })));
    }

    const startedAt = performance.now();
    const [episodes, subjects] = await Promise.all([
      repository.listEpisodes(),
      repository.listSubjectsByMode('seasonal', [3])
    ]);
    const durationMs = performance.now() - startedAt;

    expect(episodes).toHaveLength(2_400);
    expect(subjects).toHaveLength(100);
    expect(durationMs).toBeLessThan(300);
  });
});

function episode(overrides: Partial<EpisodeRow>): EpisodeRow {
  return { ...baseEpisode(), ...overrides };
}

function baseEpisode() {
  return {
    id: 11,
    subjectId: 1,
    subjectName: 'Test Anime',
    subjectNameCn: '测试番剧',
    subjectUrl: 'https://bgm.tv/subject/1',
    episodeType: 0,
    sort: 2,
    ep: 2,
    name: 'episode',
    nameCn: '第 2 集',
    airdate: '2026-07-08',
    airTime: '',
    collectionType: 0,
    dismissedAt: null,
    snoozedUntil: null
  };
}

function baseSubject() {
  return {
    id: 1,
    name: 'Test Anime',
    nameCn: '测试番剧',
    eps: 12,
    epStatus: 1,
    image: null,
    url: 'https://bgm.tv/subject/1'
  };
}

function task(overrides: Partial<{ episodeId: number; subjectId: number; plannedDate: string; slot: number; locked: boolean }> = {}) {
  return {
    episodeId: 11,
    subjectId: 1,
    plannedDate: '2026-07-20',
    slot: 0,
    locked: false,
    ...overrides
  };
}
