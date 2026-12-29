import type {
  BangumiClient,
  BangumiCollectionType,
  BangumiEpisodeCollection,
  BangumiSubjectCollection,
  BroadcastCatalog,
  BroadcastOverride,
  BroadcastSchedule,
  EpisodeRow,
  SeasonWindow,
  SubjectRow,
  SyncRepository,
  SyncProgress,
  SyncMode,
  SyncResult
} from './types.js';
import { BangumiApiError } from './bangumi-client.js';
import { getSafeSyncErrorMessage } from './sync-errors.js';
import { isTemporaryOutage } from './operation-queue.js';
import { progressEpisodesFor, RESET_BROADCAST_FINGERPRINT, watchedEpisodeCount } from './db.js';
import { isValidDateString } from './reminders.js';
import { episodeProgress } from '../shared/format.js';
import { nearestWeekdayShift, shiftAirDate, todayInShanghai, weekdayFromDate } from '../shared/date.js';
import { earliestPremiereDate, firstDateOfSeason, nextSeasonKey, previousSeasonKey, seasonKeyForDate } from './season-window.js';
import { BROADCAST_CATALOG_SETTING, readBroadcastCatalogSnapshot, serializeBroadcastCatalog } from './broadcast-catalog-cache.js';
import { bangumiPremiere, premiereDate } from './premiere.js';
import { readConfirmedPremieres } from './season-matches.js';

type SyncedSubject = Pick<SubjectRow, 'id' | 'name' | 'nameCn' | 'eps' | 'epStatus' | 'image' | 'url'>;
type SyncedEpisode = EpisodeRow & { remoteWatchTime: string | null };
type EpisodeSchedule = BroadcastSchedule & { airWeekday?: number };
type AutoWatchQueueItem = { subjectId: number; seasonKey: string };
const AUTO_WATCH_QUEUE_SETTING = 'auto_watch_queue';
const BROADCAST_REFRESH_SETTING = 'broadcast_catalog_refresh_needed';
// ponytail: one local account, replace with a repository transaction if multi-account writes are added.
let autoWatchQueueMutation: Promise<void> = Promise.resolve();

function invalidPage() {
  return new BangumiApiError('Bangumi returned inconsistent collection data', 502, undefined, 'invalid-response');
}

export async function queueAutoWatchSubject(
  repository: Pick<SyncRepository, 'getSetting' | 'setSetting'>,
  item: AutoWatchQueueItem
): Promise<void> {
  return serializeAutoWatchQueue(async () => {
    const queue = await readAutoWatchQueue(repository);
    await repository.setSetting(AUTO_WATCH_QUEUE_SETTING, JSON.stringify([
      ...queue.filter((entry) => entry.subjectId !== item.subjectId),
      item
    ]));
  });
}

export async function syncAnimeCollections({
  username,
  client,
  repository,
  today = todayInShanghai(),
  pageSize = 50,
  protectedSubjectIds,
  onProgress,
  mode
}: {
  username: string;
  client: BangumiClient;
  repository: SyncRepository;
  today?: string;
  pageSize?: number;
  protectedSubjectIds?: ReadonlySet<number>;
  onProgress?: (progress: SyncProgress) => void;
  mode?: SyncMode;
}): Promise<SyncResult> {
  const startedAt = Date.now();
  const syncMode = mode ?? 'full';
  const incremental = syncMode === 'incremental';
  let subjectsSynced = 0;
  let episodesSynced = 0;
  let subjectsFailed = 0;
  let firstSubjectError: BangumiApiError | undefined;
  let retryableSubjectError: BangumiApiError | undefined;
  const failures: NonNullable<SyncResult['failures']> = [];
  let broadcastCatalog: BroadcastCatalog | null = null;
  let broadcastOverrides: BroadcastOverride[] = [];
  const groups = await Promise.all(([1, 3, 4] as const).map(async (collectionType) => {
    const first = await client.getAnimeCollections(username, collectionType, pageSize, 0);
    if (!Number.isSafeInteger(first?.total) || first.total < 0 || !Array.isArray(first.data)) throw invalidPage();
    const limit = first.total === 0 ? pageSize : first.limit ?? pageSize;
    if (!Number.isSafeInteger(limit) || limit < 1 || (!first.data.length && first.total)) throw invalidPage();
    return { collectionType, pages: [first], limit };
  }));
  // Share the same limit across all lists and retain page order on slow connections.
  const remaining = groups.flatMap(({ collectionType, pages, limit }) => Array.from(
    { length: Math.ceil(pages[0].total / limit) - 1 },
    (_, index) => ({ collectionType, pages, limit, page: index + 1 })
  ));
  await runWithConcurrency(remaining, 3, async ({ collectionType, pages, limit, page }) => {
    pages[page] = await client.getAnimeCollections(username, collectionType, limit, page * limit);
  });
  // Missing pages must not be mistaken for removed titles during reconciliation.
  for (const { pages } of groups) {
    if (pages.some(page => !Array.isArray(page?.data) || page.total !== pages[0].total)
      || pages.reduce((count, page) => count + page.data.length, 0) !== pages[0].total) throw invalidPage();
  }
  const collections: Array<{ collectionType: BangumiCollectionType; collection: BangumiSubjectCollection }> =
    groups.flatMap(({ collectionType, pages }) => pages.flatMap(({ data }) =>
      data.map((collection) => ({ collectionType, collection }))));

  const remoteIds = new Set<number>();
  for (const { collection } of collections) {
    const id = subjectIdOf(collection);
    if (remoteIds.has(id)) throw invalidPage();
    remoteIds.add(id);
  }
  const snapshots = new Map(
    (await repository.listCollectionSnapshots()).map((snapshot) => [snapshot.subjectId, snapshot])
  );
  const removedSubjectIds: number[] = [];
  const reconciled: typeof collections = [];
  if (client.getSubjectCollection) {
    const knownActiveIds = new Set(
      [...snapshots.values()]
        .filter((snapshot) => [1, 3, 4].includes(snapshot.collectionType))
        .map((snapshot) => snapshot.subjectId)
    );
    if (syncMode === 'full') {
      for (const subject of await repository.listSubjectsByCollection([1, 3, 4])) knownActiveIds.add(subject.id);
    }
    for (const subjectId of knownActiveIds) {
      if (remoteIds.has(subjectId) || protectedSubjectIds?.has(subjectId)) continue;
      const detail = await client.getSubjectCollection(subjectId);
      if (protectedSubjectIds?.has(subjectId)) continue;
      if (detail !== null) {
        if (subjectIdOf(detail) !== subjectId) throw invalidPage();
        reconciled.push({ collectionType: detail.type as BangumiCollectionType, collection: detail });
      } else {
        await repository.deleteSubject(subjectId);
        await repository.deleteCollectionSnapshot(subjectId);
        removedSubjectIds.push(subjectId);
      }
    }
  }
  collections.push(...reconciled);

  // The reservation check and local display must use the same Bangumi date.
  // A schedule-only fallback below never triggers an early collection write.
  for (const entry of collections) {
    const subject = entry.collection.subject;
    const date = bangumiPremiere(subject);
    if (date !== (subject.date ?? '')) entry.collection = { ...entry.collection, subject: { ...subject, date } };
  }

  const preliminaryChanges = incremental
    ? collections.filter((entry) => snapshotChanged(snapshots.get(subjectIdOf(entry.collection)), entry))
    : collections;
  const queued = await queuedSeasons(repository);
  const hasWishlist = collections.some(({ collectionType }) => collectionType === 1);
  const metadataNeedsRefresh = await repository.getSetting(BROADCAST_REFRESH_SETTING) === 'true';
  let freshMetadata = false;
  if (!incremental || preliminaryChanges.length > 0 || queued.size || hasWishlist || metadataNeedsRefresh) {
    const [metadata, overrides] = await Promise.all([
      getBroadcastCatalog(client, repository, today),
      repository.listBroadcastOverrides()
    ]);
    broadcastCatalog = metadata.catalog;
    freshMetadata = metadata.fresh;
    broadcastOverrides = overrides;
    if (!freshMetadata) await repository.setSetting(BROADCAST_REFRESH_SETTING, 'true');
  }
  if (broadcastCatalog && freshMetadata) {
    await startSeasonalSubjects(collections, broadcastCatalog.seasonWindow, client, repository, today, protectedSubjectIds);
  }

  // A confirmed schedule can acquire a date without a change to the collection.
  // Include that fallback in the saved fingerprint so the next refresh sees it.
  for (const entry of collections) {
    if (entry.collectionType !== 1) continue;
    const subject = entry.collection.subject;
    const date = subject.date ?? '';
    const schedule = premiereDate(broadcastCatalog?.schedules.get(subjectIdOf(entry.collection))?.airDate);
    if (schedule.length > date.length && schedule.startsWith(date)) {
      entry.collection = { ...entry.collection, subject: { ...subject, date: schedule } };
    }
  }

  const refreshAll = !incremental || (metadataNeedsRefresh && freshMetadata);
  const changedCollections = collections.filter((entry) => {
    const id = subjectIdOf(entry.collection);
    return !protectedSubjectIds?.has(id) && (refreshAll || snapshotChanged(snapshots.get(id), entry));
  });
  const changedSubjectIds = new Set(removedSubjectIds);
  const broadcastSchedules = applyBroadcastOverrides(broadcastCatalog?.schedules ?? new Map(), broadcastOverrides);
  // A manual match can classify a title the user already started. It must
  // never enqueue an automatic change to a Bangumi collection.
  const current = seasonKeyForDate(new Date(today + 'T12:00:00+08:00'));
  const confirmed = changedCollections.some(entry => entry.collectionType === 3)
    ? await readConfirmedPremieres(repository, [current, nextSeasonKey(current)]) : null;

  let processedSubjects = 0;
  let totalSubjects = changedCollections.length + removedSubjectIds.length;
  let episodeSubjectsSynced = 0;
  onProgress?.({ processedSubjects, totalSubjects });
  processedSubjects += removedSubjectIds.length;
  if (removedSubjectIds.length > 0) onProgress?.({ processedSubjects, totalSubjects });

  // Local writes can start and finish while an older remote response is in flight.
  function deferProtected(id: number): boolean {
    if (!protectedSubjectIds?.has(id)) return false;
    totalSubjects -= 1;
    onProgress?.({ processedSubjects, totalSubjects });
    return true;
  }

  async function syncCollection({
    collectionType,
    collection
  }: (typeof changedCollections)[number]): Promise<void> {
    const subject = mapSubject(collection);
    const existing = await repository.getSubject(subject.id);
    if (deferProtected(subject.id)) return;
    const classificationWindow = freshMetadata || !existing?.plannerMode ? broadcastCatalog?.seasonWindow : undefined;
    const match = collectionType === 3 ? confirmed?.get(subject.id) : undefined;
    const airDate = collection.subject.date || match?.date || null;
    const classification = classifySubject(collectionType, collection, classificationWindow, existing, today, queued.get(subject.id));
    const airYear = airDate ? Number(airDate.slice(0, 4)) : null;

    if (collectionType === 1 || collectionType === 2 || collectionType === 5) {
      await repository.upsertSubject({
        ...subject,
        ...classification,
        airDate,
        airYear,
        totalEpisodesKnown: subject.eps > 0,
        completedAt: collectionType === 2 ? existing?.completedAt ?? new Date().toISOString() : null
      });
      if (deferProtected(subject.id)) return;
    } else {
      const previousEpisodes = existing ? await repository.listSubjectProgressEpisodes(subject.id) : [];
      const previousTypes = new Map(previousEpisodes.map((episode) => [episode.id, episode.collectionType]));
      // Reuse old times only during a source outage. A removed local correction is not a source.
      const reuseTimes = !freshMetadata && snapshots.get(subject.id)?.fingerprint !== RESET_BROADCAST_FINGERPRINT;
      const episodes = await getAllSubjectEpisodes(client, subject, broadcastSchedules, reuseTimes ? previousEpisodes : []);
      if (deferProtected(subject.id)) return;
      const eps = validatedEpisodeTotal(subject, episodes, previousEpisodes);
      const remoteWatchTime = episodes
        .filter((episode) => episode.collectionType === 2
          && (!existing?.lastWatchedAt || previousTypes.get(episode.id) !== 2))
        .map((episode) => episode.remoteWatchTime)
        .filter((time): time is string => time !== null)
        .sort()
        .at(-1);
      const confirmedSeason = match && airDate && isValidDateString(airDate) && airDate <= today
        && (match.seasonKey === current ? airDate >= earliestPremiereDate(current) : isEarlyPremiere(match.seasonKey, airDate, today));
      if (classification.plannerMode === 'backlog' && confirmedSeason) {
        classification.plannerMode = 'seasonal';
        classification.seasonKey = match.seasonKey;
        classification.seasonKind = 'new';
      }
      const resolvedClassification = classification.plannerMode === 'backlog'
        && (freshMetadata || !existing?.plannerMode)
        && (isStillUpdating(episodes, today) || (airDate && isValidDateString(airDate) && airDate >= today))
        ? { ...classification, plannerMode: 'seasonal' as const }
        : classification;
      await repository.upsertSubject({
        ...subject,
        ...resolvedClassification,
        eps,
        epStatus: watchedEpisodeCount({ id: subject.id, eps }, episodes),
        airDate,
        airYear,
        totalEpisodesKnown: subject.eps > 0,
        completedAt: null
      });
      if (deferProtected(subject.id)) return;
      await repository.replaceSubjectEpisodes(subject.id, episodes);
      if (deferProtected(subject.id)) return;
      if (remoteWatchTime) {
        await repository.recordSubjectWatchedAt(subject.id, remoteWatchTime);
        if (deferProtected(subject.id)) return;
      }
      episodesSynced += episodes.length;
      episodeSubjectsSynced += 1;
    }

    await repository.upsertCollectionSnapshot({
      subjectId: subject.id,
      collectionType,
      remoteUpdatedAt: remoteUpdatedAt(collection),
      fingerprint: collectionFingerprint(collectionType, collection)
    });
    changedSubjectIds.add(subject.id);

    subjectsSynced += 1;
    processedSubjects += 1;
    onProgress?.({ processedSubjects, totalSubjects });
  }

  for (const entry of changedCollections.filter(({ collectionType }) => collectionType === 1 || collectionType === 2 || collectionType === 5)) {
    await syncCollection(entry);
  }
  const episodeCollections = changedCollections.filter(({ collectionType }) => collectionType === 3 || collectionType === 4);
  await runWithConcurrency(
    episodeCollections,
    3,
    async (entry) => {
      try {
        await syncCollection(entry);
      } catch (error) {
        if (!(error instanceof BangumiApiError)) throw error;
        if (deferProtected(subjectIdOf(entry.collection))) return;
        await repository.invalidateCollectionSnapshot(subjectIdOf(entry.collection));
        firstSubjectError ??= error;
        if (isTemporaryOutage(error)) retryableSubjectError ??= error;
        failures.push({
          subjectId: subjectIdOf(entry.collection),
          subjectName: entry.collection.subject.name_cn || entry.collection.subject.name || `番剧 #${subjectIdOf(entry.collection)}`,
          error: getSafeSyncErrorMessage(error)
        });
        subjectsFailed += 1;
        processedSubjects += 1;
        onProgress?.({ processedSubjects, totalSubjects });
      }
    }
  );
  if (firstSubjectError && episodeSubjectsSynced === 0) {
    throw retryableSubjectError ?? firstSubjectError;
  }

  if (freshMetadata) await repository.setSetting(BROADCAST_REFRESH_SETTING, 'false');
  await repository.setSetting('last_sync_at', new Date().toISOString());
  failures.sort((a, b) => a.subjectId - b.subjectId);
  const failureSummary = failures.slice(0, 3).map((failure) => `${failure.subjectName}：${failure.error}`).join('；');
  await repository.setSetting('last_error', failures.length
    ? `${failures.length} 部同步失败，保留旧缓存：${failureSummary}${failures.length > 3 ? '；…' : ''}`
    : '');
  const result: SyncResult = {
    subjectsSynced,
    episodesSynced,
    ...(retryableSubjectError ? { retryPending: true } : {}),
    ...(subjectsFailed ? { subjectsFailed, failures } : {})
  };
  if (mode) {
    result.mode = syncMode;
    result.changedSubjectIds = [...changedSubjectIds].sort((a, b) => a - b);
    result.durationMs = Date.now() - startedAt;
    await saveSyncDiagnostic(repository, syncMode, result);
  }
  return result;
}

async function startSeasonalSubjects(
  collections: Array<{ collectionType: BangumiCollectionType; collection: BangumiSubjectCollection }>,
  seasonWindow: SeasonWindow,
  client: BangumiClient,
  repository: Pick<SyncRepository, 'getSetting' | 'setSetting'>,
  today: string,
  protectedSubjectIds?: ReadonlySet<number>
): Promise<void> {
  return serializeAutoWatchQueue(async () => {
    const queue = await readAutoWatchQueue(repository);
    const { currentSeasonKey } = seasonWindow;
    const queuedIds = new Set(queue.map((item) => item.subjectId));
    for (const { collectionType, collection } of collections) {
      const subjectId = subjectIdOf(collection);
      if (collectionType === 1 && !queuedIds.has(subjectId)
        && seasonWindow.entries.get(subjectId)?.seasonKey === currentSeasonKey) {
        queue.push({ subjectId, seasonKey: currentSeasonKey });
        queuedIds.add(subjectId);
      }
    }
    if (queue.length === 0) return;
    const collectionsById = new Map(collections.map((entry) => [entry.collection.subject.id ?? entry.collection.subject_id, entry]));
    const remaining: AutoWatchQueueItem[] = [];

    for (const item of queue) {
      const entry = collectionsById.get(item.subjectId);
      if (protectedSubjectIds?.has(item.subjectId)) {
        remaining.push(item);
        continue;
      }
      if (entry && entry.collectionType !== 1) continue;
      if (item.seasonKey > currentSeasonKey && !isEarlyPremiere(item.seasonKey, entry?.collection.subject.date, today)) {
        remaining.push(item);
        continue;
      }
      if (!entry || item.seasonKey < currentSeasonKey) continue;
      try {
        await client.setSubjectCollectionType(item.subjectId, 3);
        entry.collectionType = 3;
        entry.collection.type = 3;
      } catch (error) {
        if (!(error instanceof BangumiApiError)) throw error;
        remaining.push(item);
      }
    }
    await repository.setSetting(AUTO_WATCH_QUEUE_SETTING, JSON.stringify(remaining));
  });
}

function serializeAutoWatchQueue(action: () => Promise<void>): Promise<void> {
  const run = autoWatchQueueMutation.then(action, action);
  autoWatchQueueMutation = run.catch(() => undefined);
  return run;
}

async function readAutoWatchQueue(
  repository: Pick<SyncRepository, 'getSetting'>
): Promise<AutoWatchQueueItem[]> {
  try {
    return parseAutoWatchQueue(await repository.getSetting(AUTO_WATCH_QUEUE_SETTING));
  } catch {
    return [];
  }
}

export async function queuedSeasons(repository: Pick<SyncRepository, 'getSetting'>): Promise<Map<number, string>> {
  return new Map((await readAutoWatchQueue(repository)).map(({ subjectId, seasonKey }) => [subjectId, seasonKey]));
}

// Only a reservation for the immediately following quarter can start ahead of its catalog.
export function isEarlyPremiere(season: string | null | undefined, date: string | null | undefined, today: string): boolean {
  if (!season || !date || !isValidDateString(date) || date > today) return false;
  return date >= firstDateOfSeason(previousSeasonKey(season)) && today < firstDateOfSeason(season);
}

export function parseAutoWatchQueue(value: string | null): AutoWatchQueueItem[] {
  try {
    const parsed = JSON.parse(value ?? '[]') as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is AutoWatchQueueItem => {
      if (!item || typeof item !== 'object') return false;
      const { subjectId, seasonKey } = item as Partial<AutoWatchQueueItem>;
      return Number.isInteger(subjectId) && typeof seasonKey === 'string' && /^\d{4}Q[1-4]$/.test(seasonKey);
    });
  } catch {
    return [];
  }
}

/** Kept for older integrations; free backlog no longer produces scheduled tasks. */
export async function rebuildBacklogPlan(_input: {
  repository: SyncRepository;
  today: string;
  includeToday: boolean;
}): Promise<void> {
  void _input;
}

async function getBroadcastCatalog(client: BangumiClient, repository: SyncRepository, today: string): Promise<{ catalog: BroadcastCatalog | null; fresh: boolean }> {
  let catalog: BroadcastCatalog | null = null;
  try { catalog = await client.getBroadcastCatalog?.() ?? null; } catch {
    // Optional broadcast metadata must never block Bangumi collection and episode progress.
  }
  if (catalog?.seasonWindow.authoritative && catalog.seasonWindow.entries.size > 0) {
    await repository.setSetting(BROADCAST_CATALOG_SETTING, serializeBroadcastCatalog(catalog));
    return { catalog, fresh: true };
  }
  return { catalog: readBroadcastCatalogSnapshot(await repository.getSetting(BROADCAST_CATALOG_SETTING), today), fresh: false };
}

export function applyBroadcastOverrides(
  schedules: BroadcastCatalog['schedules'],
  overrides: BroadcastOverride[]
): Map<number, EpisodeSchedule> {
  const corrected = new Map<number, EpisodeSchedule>(schedules);
  for (const override of overrides) {
    const schedule = corrected.get(override.subjectId) ?? { airDate: '', airTime: '', dayOffset: 0 };
    if ('airWeekday' in override) {
      corrected.set(override.subjectId, {
        ...schedule, airWeekday: override.airWeekday, airTime: override.airTime, source: '本地修正'
      });
      continue;
    }
    corrected.set(override.subjectId, {
      airDate: schedule.airDate ? shiftAirDate(schedule.airDate, override.dateShiftDays) : override.airDate,
      airTime: override.airTime || schedule.airTime,
      dayOffset: schedule.dayOffset + override.dateShiftDays,
      source: '本地修正'
    });
  }
  return corrected;
}

async function getAllSubjectEpisodes(
  client: BangumiClient,
  subject: SyncedSubject,
  broadcastTimes: Map<number, EpisodeSchedule>,
  previousEpisodes: EpisodeRow[]
): Promise<SyncedEpisode[]> {
  const limit = 1000;
  let offset = 0;
  let total = Number.POSITIVE_INFINITY;
  const remoteEpisodes: BangumiEpisodeCollection[] = [];
  const ids = new Set<number>();
  let schedule = broadcastTimes.get(subject.id);

  while (offset < total) {
    const page = await client.getSubjectEpisodes(subject.id, limit, offset);
    if (!Array.isArray(page?.data) || page.total === undefined) throw invalidPage();
    if (!offset) total = page.total;
    if (!Number.isSafeInteger(total) || total < 0 || page.total !== total
      || (page.offset !== undefined && page.offset !== offset) || offset + page.data.length > total
      || (!page.data.length && offset < total)) throw invalidPage();
    for (const row of page.data) {
      const ep = row?.episode;
      if (!Number.isSafeInteger(ep?.id) || ep.id <= 0 || ids.has(ep.id)
        || typeof ep.name !== 'string' || !Number.isFinite(ep.sort)
        || !Number.isInteger(ep.type) || !Number.isInteger(row.type)
        || (ep.subject_id !== undefined && ep.subject_id !== subject.id)) throw invalidPage();
      ids.add(ep.id);
      remoteEpisodes.push(row);
    }
    offset += page.data.length;
  }

  if (!schedule && previousEpisodes.length) {
    const previous = new Map(previousEpisodes.map((episode) => [episode.id, episode]));
    const reference = remoteEpisodes.find(({ episode }) => isValidDateString(episode.airdate ?? '')
      && isValidDateString(previous.get(episode.id)?.airdate ?? ''));
    const prior = reference ? previous.get(reference.episode.id) : undefined;
    const dayOffset = prior && reference
      ? Math.round((Date.parse(prior.airdate) - Date.parse(reference.episode.airdate ?? '')) / 86_400_000)
      : 0;
    schedule = { airDate: '', airTime: previousEpisodes.find((episode) => episode.airTime)?.airTime || '', dayOffset };
  }
  const episodes = remoteEpisodes.map((episode) => mapEpisode(subject, episode, schedule));

  const firstEpisode = episodes.find((episode) => episode.episodeType === 0 && episode.ep === 1);
  let shift = 0;
  if (schedule?.airDate && firstEpisode && Date.parse(firstEpisode.airdate) - Date.parse(schedule.airDate) === 7 * 24 * 60 * 60 * 1000) {
    shift = -7;
  }
  if (schedule?.airWeekday) {
    // Derive one shift from regular episodes after timezone conversion. A delayed
    // episode or an early premiere must not change the gaps between episodes.
    const counts = new Map<number, number>();
    for (const episode of episodes) {
      if (episode.episodeType !== 0) continue;
      const weekday = weekdayFromDate(episode.airdate);
      if (weekday) counts.set(weekday, (counts.get(weekday) ?? 0) + 1);
    }
    const regular = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (regular) shift += nearestWeekdayShift(regular, schedule.airWeekday);
  }
  return shift ? episodes.map(episode => ({ ...episode, airdate: shiftAirDate(episode.airdate, shift) })) : episodes;
}

function classifySubject(
  collectionType: BangumiCollectionType,
  collection: BangumiSubjectCollection,
  seasonWindow: SeasonWindow | undefined,
  existing: SubjectRow | null,
  today: string,
  queuedSeason?: string
): Pick<SubjectRow, 'collectionType' | 'plannerMode' | 'seasonKey' | 'seasonKind'> {
  const subjectId = subjectIdOf(collection);
  const premiereDate = collection.subject.date;
  const season = seasonWindow?.entries.get(subjectId);
  if (collectionType === 1) {
    return { collectionType, plannerMode: null, seasonKey: season?.seasonKey ?? (!seasonWindow ? existing?.seasonKey : null) ?? null, seasonKind: season?.seasonKind ?? (!seasonWindow ? existing?.seasonKind : null) ?? null };
  }
  if (collectionType === 2 || collectionType === 5) {
    return {
      collectionType,
      plannerMode: existing?.plannerMode ?? null,
      seasonKey: existing?.seasonKey ?? season?.seasonKey ?? null,
      seasonKind: existing?.seasonKind ?? season?.seasonKind ?? null
    };
  }
  const reserved = queuedSeason ?? existing?.seasonKey;
  if (reserved && isEarlyPremiere(reserved, premiereDate, today)) {
    return { collectionType, plannerMode: 'seasonal', seasonKey: reserved, seasonKind: 'new' };
  }
  if (!seasonWindow) {
    if (existing?.plannerMode) return { collectionType, plannerMode: existing.plannerMode, seasonKey: existing.seasonKey, seasonKind: existing.seasonKind };
    const quarter = Math.floor((Number(today.slice(5, 7)) - 1) / 3) * 3 + 1;
    const seasonStart = `${today.slice(0, 4)}-${String(quarter).padStart(2, '0')}-01`;
    const seasonal = premiereDate && isValidDateString(premiereDate) && premiereDate >= seasonStart;
    return { collectionType, plannerMode: seasonal ? 'seasonal' : 'backlog',
      seasonKey: seasonal ? seasonKeyForDate(new Date(`${premiereDate}T12:00:00+08:00`)) : null,
      seasonKind: seasonal ? 'new' : null };
  }
  return {
    collectionType,
    plannerMode: seasonWindow.activeSubjectIds.has(subjectId) ? 'seasonal' : 'backlog',
    seasonKey: season?.seasonKey ?? null,
    seasonKind: season?.seasonKind ?? null
  };
}

export function collectionFingerprint(
  collectionType: BangumiCollectionType,
  collection: BangumiSubjectCollection
): string {
  const subject = collection.subject;
  return JSON.stringify([
    collectionType,
    collection.type,
    collection.ep_status,
    collection.updated_at ?? null,
    subject.id ?? collection.subject_id,
    subject.name,
    subject.name_cn ?? '',
    subject.date ?? '',
    subject.eps ?? 0,
    subject.images?.common ?? subject.images?.medium ?? subject.images?.small ?? ''
  ]);
}

function snapshotChanged(
  snapshot: { fingerprint: string } | undefined,
  entry: { collectionType: BangumiCollectionType; collection: BangumiSubjectCollection }
): boolean {
  return !snapshot || snapshot.fingerprint !== collectionFingerprint(entry.collectionType, entry.collection);
}

function subjectIdOf(collection: BangumiSubjectCollection): number {
  const id = collection?.subject?.id ?? collection?.subject_id;
  if (!collection?.subject || !Number.isSafeInteger(id) || id <= 0
    || (collection.subject_id !== undefined && collection.subject_id !== id)) throw invalidPage();
  return id;
}

function remoteUpdatedAt(collection: BangumiSubjectCollection): string | null {
  return collection.updated_at === undefined ? null : String(collection.updated_at);
}

async function saveSyncDiagnostic(repository: SyncRepository, mode: SyncMode, result: SyncResult): Promise<void> {
  const key = `sync_diagnostic_${mode}`;
  await repository.setSetting(key, JSON.stringify({
    completedAt: new Date().toISOString(),
    durationMs: result.durationMs ?? 0,
    changedSubjects: result.changedSubjectIds?.length ?? result.subjectsSynced,
    failedSubjects: result.subjectsFailed ?? 0
  }));
}

function isStillUpdating(episodes: EpisodeRow[], today: string): boolean {
  return episodes.some((episode) => (
    episode.episodeType === 0
    && isValidDateString(episode.airdate)
    && episode.airdate >= today
  ));
}

function mapSubject(collection: BangumiSubjectCollection): SyncedSubject {
  const subject = collection.subject;
  const id = subject.id ?? collection.subject_id;
  return {
    id,
    name: subject.name,
    nameCn: subject.name_cn ?? '',
    eps: subject.eps ?? 0,
    epStatus: collection.ep_status,
    image: subject.images?.common ?? subject.images?.medium ?? subject.images?.small ?? null,
    url: `https://bgm.tv/subject/${id}`
  };
}

function mapEpisode(
  subject: SyncedSubject,
  collection: BangumiEpisodeCollection,
  schedule?: BroadcastSchedule
): SyncedEpisode {
  const episode = collection.episode;
  return {
    id: episode.id,
    subjectId: subject.id,
    subjectName: subject.name,
    subjectNameCn: subject.nameCn,
    subjectUrl: subject.url,
    episodeType: episode.type,
    sort: episode.sort,
    ep: episode.ep ?? null,
    name: episode.name,
    nameCn: episode.name_cn ?? '',
    airdate: shiftAirDate(episode.airdate || '', schedule?.dayOffset ?? 0),
    airTime: schedule?.airTime ?? '',
    collectionType: collection.type,
    remoteWatchTime: collection.type === 2 ? episodeWatchTime(collection.updated_at) : null,
    dismissedAt: null,
    snoozedUntil: null
  };
}

function validatedEpisodeTotal(subject: SyncedSubject, episodes: EpisodeRow[], previous: EpisodeRow[]) {
  const mainCount = episodes.filter(ep => ep.episodeType === 0).length;
  const eps = Math.max(subject.eps, subject.epStatus, mainCount, highestMainEpisodeNumber(episodes));
  if (!mainCount && (previous.length || subject.epStatus > 0)) throw invalidPage();
  if (mainCount >= previous.length) return eps;

  // Count a recognized special finale, but don't let unrelated extras mask missing episodes.
  const progress = progressEpisodesFor({ id: subject.id, eps }, episodes);
  if (progress.length >= previous.length) return eps;
  if (progress.length < subject.epStatus) throw invalidPage();

  // A shorter declared season is only complete if every slot from 1 to its new end is present.
  if (progress.length === subject.eps && progress.every((ep, index) => episodeProgress(ep) === index + 1)) return eps;
  const ids = new Set(progress.map(ep => ep.id));
  if (previous.some(ep => (ep.snoozedUntil || ep.dismissedAt) && !ids.has(ep.id))) throw invalidPage();
  return eps;
}

function highestMainEpisodeNumber(episodes: EpisodeRow[]): number {
  return episodes.reduce((highest, episode) => {
    if (episode.episodeType !== 0) return highest;
    const progress = Number(episode.ep ?? episode.sort);
    return Number.isFinite(progress) && progress > 0 ? Math.max(highest, Math.ceil(progress)) : highest;
  }, 0);
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<void>
): Promise<void> {
  let nextIndex = 0;
  let failed = false;
  let firstError: unknown;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      try {
        await task(items[index]);
      } catch (error) {
        failed = true;
        firstError = error;
      }
    }
  });

  await Promise.all(workers);
  if (failed) throw firstError;
}

function episodeWatchTime(timestamp: number | undefined): string | null {
  // Bangumi chapter collection timestamps use 0 for unknown. Subject collection
  // timestamps also change on ratings/comments and cannot establish watch order.
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) return null;
  const time = new Date(timestamp * 1000);
  return Number.isFinite(time.getTime()) ? time.toISOString() : null;
}
