import { buildReminderCandidates, buildReminderSchedule } from './reminders.js';
import { isValidDate, nearestWeekdayShift, shiftAirDate, todayInShanghai, weekdayFromDate, weekdayOnOrAfter } from '../shared/date.js';
import { episodeProgress } from '../shared/format.js';
import { firstDateOfSeason, nextSeasonKey, previousSeasonKey, seasonKeyForDate } from './season-window.js';
import { bestPremiere, premiereCheckAt, premiereDate, premiereTime } from './premiere.js';
import { BROADCAST_CATALOG_SETTING, readBroadcastCatalogSnapshot } from './broadcast-catalog-cache.js';
import { isEarlyPremiere, queuedSeasons, queueAutoWatchSubject, rebuildBacklogPlan, syncAnimeCollections } from './sync.js';
import { normalizeTitle } from './broadcast-schedule.js';
import { createSeasonMatches, readConfirmedPremieres } from './season-matches.js';
import { BangumiApiError } from './bangumi-client.js';
import { getSafeSyncErrorMessage } from './sync-errors.js';
import { getNetworkFailure, getNetworkFailureMessage } from './network-errors.js';
import { createOperationQueue, isTemporaryOutage } from './operation-queue.js';
import type {
  BacklogData,
  BangumiClient,
  BroadcastOverride,
  CalendarDay,
  DashboardData,
  DashboardEvent,
  DashboardSubject,
  DashboardSubjectSummary,
  DashboardService,
  EpisodeRow,
  OAuthManager,
  PendingOperation,
  PendingOperationKind,
  SeasonOffset,
  SeasonPreview,
  SubjectRow,
  SyncDiagnostics,
  SyncMode,
  SyncProgress,
  SyncResult,
  SyncStatus,
  UpcomingSeasonItem
} from './types.js';
import { watchedEpisodeCount, type EpisodeProgressUpdate, type Repository } from './db.js';

const RECENT_BACKLOG_LIMIT = 6;

function recentBacklog(active: DashboardSubject[]) {
  return active
    .filter((subject) => subject.lastWatchedAt && Number.isFinite(Date.parse(subject.lastWatchedAt)))
    .sort((a, b) => Date.parse(b.lastWatchedAt!) - Date.parse(a.lastWatchedAt!) || a.id - b.id)
    .slice(0, RECENT_BACKLOG_LIMIT);
}

type OperationPayload = {
  owner?: string | null;
  subjectId: number;
  type?: 2 | 3 | 4 | 5;
  seasonKey?: string;
  episodeIds?: number[];
  episodesWritten?: boolean;
  completesSubject?: boolean;
  reopensSubject?: boolean;
  watchedAt?: string;
};

type DashboardDeps = {
  auth: OAuthManager;
  client: BangumiClient;
  repository: Repository | (Omit<Repository, 'enqueueOperation'> & { enqueueOperation?: never });
  clock?: () => Date;
  syncCollections?: typeof syncAnimeCollections;
  rebuildPlan?: typeof rebuildBacklogPlan;
};

type DashboardRuntime = DashboardService & { resumePendingOperations(): void };

export function createDashboardService({
  auth,
  client,
  repository,
  clock = () => new Date(),
  syncCollections = syncAnimeCollections
}: DashboardDeps): DashboardRuntime {
  const readHistory = createCollectionHistory(client);
  const seasonMatches = createSeasonMatches(repository, client, clock);
  const getHistory = () => auth.getAuthStatus()
    .then(({ authenticated, username }) => authenticated && username ? readHistory(username) : null)
    .catch(() => null);
  let syncInFlight: Promise<SyncResult> | null = null;
  // Keep edits protected until this read finishes, even if their writes settle first.
  let protectedSubjectIds: Set<number> | undefined;
  let syncInFlightMode: SyncMode | null = null;
  let queuedFullSync: Promise<SyncResult> | null = null;
  const subscribers = new Set<(event: DashboardEvent) => void>();
  let onlineSyncTimer: ReturnType<typeof setInterval> | null = null;
  let nextReminderAt = Infinity;
  let nextPremiereAt = Infinity;
  let collectionActionQueue: Promise<void> = Promise.resolve();
  let pendingCollectionActions = 0;
  let collectionActionError: string | null = null;
  let syncStatus: SyncStatus = {
    state: 'idle',
    startedAt: null,
    completedAt: null,
    error: null,
    processedSubjects: 0,
    totalSubjects: 0,
    result: null
  };
  let operationQueue: ReturnType<typeof createOperationQueue> | null = null;

  async function executeSync(mode: SyncMode, onProgress?: (progress: SyncProgress) => void): Promise<SyncResult> {
    try {
      await auth.maintainSession?.();
    } catch {
      // A temporary proactive renewal failure must not block a still-valid session.
      // Remote requests below retain the normal token renewal and error handling.
    }
    try {
      const status = await auth.getAuthStatus();
      if (!status.username) {
        throw Object.assign(new Error('尚未连接 Bangumi，请打开连接设置重新连接'), { statusCode: 401 });
      }
      const result = await syncCollections({
        username: status.username,
        protectedSubjectIds,
        client,
        repository,
        today: todayInShanghai(clock()),
        onProgress,
        mode
      });
      if (result.retryPending) {
        await repository.setSetting('sync_retry_pending', 'true');
      } else if (await repository.getSetting('sync_retry_pending') === 'true') {
        await repository.setSetting('sync_retry_pending', 'false');
        operationQueue?.notifyOnline();
      }
      return result;
    } catch (error) {
      const message = getSafeSyncErrorMessage(error);
      await repository.setSetting('sync_retry_pending', String(isTemporaryOutage(error)));
      await repository.setSetting('last_error', message);
      throw Object.assign(new Error(message), { statusCode: 502, expose: true, cause: error });
    }
  }

  function publish(event: DashboardEvent): void {
    for (const subscriber of subscribers) subscriber(event);
  }

  function runOnlineSync(): void {
    // Broadcasts and snoozes can become due even when Bangumi is offline or unchanged.
    if (subscribers.size && clock().getTime() >= nextReminderAt) {
      nextReminderAt = Infinity;
      publish({ type: 'data', subjectIds: [], scopes: ['dashboard'] });
    }
    if (subscribers.size && clock().getTime() >= nextPremiereAt) {
      nextPremiereAt = Infinity;
      publish({ type: 'data', subjectIds: [], scopes: ['wishlist', 'search'] });
    }
    void service.syncNow('incremental').catch(() => undefined);
  }

  function runningStatus(totalSubjects = 0): SyncStatus {
    return {
      state: 'running',
      startedAt: clock().toISOString(),
      completedAt: null,
      error: null,
      processedSubjects: 0,
      totalSubjects,
      result: null
    };
  }

  function startCollectionAction(action: () => Promise<void>): SyncStatus {
    if (pendingCollectionActions === 0) {
      collectionActionError = null;
      syncStatus = runningStatus();
    }
    pendingCollectionActions += 1;

    const run = collectionActionQueue.then(async () => {
      await action();
      if (syncInFlight) await syncInFlight.catch(() => undefined);
      await service.syncNow();
    });
    collectionActionQueue = run.catch(() => undefined);
    void run
      .catch((error) => {
        collectionActionError = getSafeCollectionActionError(error);
      })
      .finally(() => {
        pendingCollectionActions -= 1;
        if (pendingCollectionActions === 0 && collectionActionError) {
          syncStatus = {
            ...syncStatus,
            state: 'error',
            completedAt: clock().toISOString(),
            error: collectionActionError,
            result: null
          };
        }
      });

    return service.getSyncStatus();
  }

  async function requireSubject(subjectId: number): Promise<SubjectRow> {
    const subject = await repository.getSubject(subjectId);
    if (!subject) {
      throw Object.assign(new Error(`Subject ${subjectId} was not found`), { statusCode: 404 });
    }
    return subject;
  }

  function seasonKeys() {
    const current = seasonKeyForDate(clock());
    const next = nextSeasonKey(current);
    return [previousSeasonKey(current), current, next, nextSeasonKey(next)];
  }

  // Reuse recent, ID-checked dates without making network requests when
  // filtering the wishlist or rechecking the start button.
  const searches = new Map<number, { date: string; expires: number }>();
  const seenSeasons = new Map<string, { expires: number; cards: Map<number, SeasonPreview> }>();
  let savedSchedule: { raw: string; today: string; catalog: ReturnType<typeof readBroadcastCatalogSnapshot> } | undefined;

  async function recentSchedule(today: string) {
    const raw = await repository.getSetting(BROADCAST_CATALOG_SETTING);
    if (!raw) return null;
    if (savedSchedule?.raw !== raw || savedSchedule.today !== today) {
      savedSchedule = { raw, today, catalog: readBroadcastCatalogSnapshot(raw, today) };
    }
    return savedSchedule.catalog;
  }

  async function premiereContext() {
    const now = clock();
    const today = todayInShanghai(now);
    const seasons = seasonKeys().slice(1);
    const [queued, confirmed, catalog] = await Promise.all([
      queuedSeasons(repository), readConfirmedPremieres(repository, seasons), recentSchedule(today)
    ]);
    for (const [id, item] of searches) if (item.expires <= now.getTime()) searches.delete(id);
    for (const [key, item] of seenSeasons) if (item.expires <= now.getTime()) seenSeasons.delete(key);
    function resolve(id: number, subject: SubjectRow | null, searchDate?: string) {
      if (searchDate !== undefined) {
        const date = premiereDate(searchDate);
        if (date) searches.set(id, { date, expires: now.getTime() + 60 * 60_000 });
      }
      const match = confirmed.get(id);
      const card = seasons.map(key => seenSeasons.get(key)?.cards.get(id)).find(Boolean);
      const reservation = queued.get(id);
      const season = reservation || match?.seasonKey || card?.seasonKey || subject?.seasonKey;
      const schedule = catalog?.schedules.get(id);
      const airDate = bestPremiere(today, searches.get(id)?.date, subject?.airDate, card?.normalPremiereDate, match?.date, schedule?.airDate)
        || premiereDate(subject?.airYear?.toString());
      const airTime = isValidDate(airDate)
        ? premiereTime(airDate, card?.normalPremiereDate === airDate ? card.airTime : '', schedule) : '';
      const due = premiereCheckAt(airDate, airTime);
      const early = isEarlyPremiere(season, airDate, today);
      const futureSeason = season && season > seasons[0] && !early;
      const isUpcoming = Boolean((airDate && due > now.getTime()) || futureSeason);
      if (isUpcoming) {
        if (due > now.getTime()) nextPremiereAt = Math.min(nextPremiereAt, due);
        if (futureSeason) nextPremiereAt = Math.min(nextPremiereAt, premiereCheckAt(firstDateOfSeason(season), ''));
      }
      const isCurrentSeason = Boolean(subject?.seasonKey || early || catalog?.seasonWindow.activeSubjectIds.has(id)
        || (season === seasons[0] && isValidDate(airDate)));
      const premiereUnknown = !isUpcoming && !isCurrentSeason && !subject?.epStatus
        && (!airDate || (airDate.length < 10 && today.startsWith(airDate)));
      const premiereSeason = !airDate && season ? season : undefined;
      const airYear = Number((airDate || premiereSeason || '').slice(0, 4)) || null;
      return { airDate, airYear, airTime, premiereSeason, isUpcoming, isCurrentSeason, premiereUnknown };
    }
    return { resolve, hasExtraDates: Boolean(catalog || searches.size || confirmed.size || seenSeasons.size) };
  }

  async function readUpcomingSeason(offset: SeasonOffset) {
    const seasonKey = seasonKeys()[offset + 1];
    const catalog = await client.getUpcomingSeasonCatalog?.(seasonKey);
    if (!catalog?.available) return { catalog, page: { seasonKey, available: false, items: [] } };
    const { entries, previews } = await seasonMatches.apply(catalog);
    const history = entries.size || previews.length ? await getHistory() : null;
    const pending = new Set(repository.pendingSubjectIds?.());
    const today = todayInShanghai(clock());
    const [queued, saved] = await Promise.all([queuedSeasons(repository), recentSchedule(today)]);
    let matching = catalog.matching;
    const matched = await Promise.all([...entries.values()].map(async ({ subjectId, ...entry }) => {
      const subject = await repository.getSubject(subjectId);
      const schedule = saved?.schedules.get(subjectId);
      const source = catalog.sourceCards?.get(subjectId) ?? entry;
      let date = premiereDate(source.normalPremiereDate);
      if (!isValidDate(date) && entry.manualMatch) {
        const detail = await seasonMatches.fillDate(subjectId, catalog.stale);
        if (detail.pending) matching = true;
        date = detail.date || date;
      }
      if (!isValidDate(source.normalPremiereDate)) {
        const search = searches.get(subjectId);
        date = bestPremiere(today, date, search && search.expires > clock().getTime() ? search.date : '',
          subject?.airDate, entry.normalPremiereDate, schedule?.airDate);
      }
      const archived = pending.has(subjectId) ? undefined : history?.byId.get(subjectId);
      const collectionType = archived ?? subject?.collectionType ?? null;
      const autoWatch = queued.get(subjectId) === seasonKey && (collectionType === null || collectionType === 1);
      const action = !subject && !autoWatch && (!history || pending.has(subjectId))
        ? { action: null, label: pending.has(subjectId) ? '等待同步' : '收藏状态暂不可用' }
        : upcomingAction(collectionType, autoWatch, offset === 1);
      return {
        ...entry,
        normalPremiereDate: date,
        airTime: premiereTime(date, entry.airTime, schedule),
        airWeekday: weekdayFromDate(date) ?? entry.airWeekday,
        id: subjectId,
        url: `https://bgm.tv/subject/${subjectId}`,
        collectionType,
        action: action.action,
        actionLabel: action.label,
        autoWatch
      };
    }));
    if (!catalog.stale) {
      seenSeasons.set(seasonKey, { expires: clock().getTime() + 60 * 60_000, cards: new Map(matched.map(item => [item.id, item])) });
    }
    const items: UpcomingSeasonItem[] = matched;
    for (const entry of previews) {
      // An exact archive match can display a status, never enable a collection write.
      const id = history && matchArchivedPreview(entry, history.byPremiere);
      const archived = id && !pending.has(id) && !entries.has(id) ? history?.byId.get(id) : null;
      if (id && archived) {
        items.push({
          ...entry, id, collectionType: archived, autoWatch: false, action: null,
          actionLabel: upcomingAction(archived, false, false).label, url: `https://bgm.tv/subject/${id}`
        });
        continue;
      }
      items.push({
        ...entry, id: null, collectionType: null, autoWatch: false, action: null, actionLabel: '在 Bangumi 搜索',
        url: `https://bgm.tv/subject_search/${encodeURIComponent(entry.name || entry.nameCn)}?cat=2`
      });
    }
    items.sort((a, b) =>
      (a.airWeekday ?? 8) - (b.airWeekday ?? 8)
      || (a.airTime || '99:99').localeCompare(b.airTime || '99:99')
      || a.normalPremiereDate.localeCompare(b.normalPremiereDate)
    );
    const page = { seasonKey, available: true, items, matching, stale: catalog.stale, sourceUrl: catalog.sourceUrl };
    return { catalog, page };
  }

  async function requireUpcomingWishlistCandidate(subjectId: number) {
    const seasonKey = seasonKeys()[2];
    const catalog = await client.getUpcomingSeasonCatalog?.(seasonKey);
    const entry = catalog?.available && (await seasonMatches.apply(catalog)).entries.get(subjectId);
    if (!entry) {
      throw Object.assign(new Error('该动画不在 Yuc 下季度新番列表或尚未由 Bangumi 确认'), { statusCode: 404 });
    }
    const subject = await repository.getSubject(subjectId);
    if (entry.manualMatch) {
      const history = await getHistory();
      if ((!history && !subject) || history?.byId.has(subjectId)) {
        throw Object.assign(new Error('请刷新后核对这部动画的收藏状态。'), { statusCode: 409 });
      }
    }
    if (subject && subject.collectionType !== 1) {
      throw Object.assign(new Error('该动画已经有其他收藏状态'), { statusCode: 400 });
    }
    return { subject, seasonKey };
  }

  async function completeIfEligible(subjectId: number, now: Date): Promise<void> {
    const [subject, episodes] = await Promise.all([
      repository.getSubject(subjectId),
      repository.listEpisodes(subjectId)
    ]);
    if (!subject || subject.collectionType === 2) return;
    if (!canAutoComplete(subject, episodes)) return;

    await client.setSubjectCollectionType(subjectId, 2);
    await repository.setSubjectState(subjectId, {
      collectionType: 2,
      plannerMode: subject.plannerMode,
      completedAt: now.toISOString()
    });
  }

  async function queuedPayload(payload: OperationPayload) {
    const owner = await repository.getSetting('username');
    protectedSubjectIds?.add(payload.subjectId);
    return JSON.stringify({ ...payload, owner });
  }

  function writeProgress(subjectId: number, ids: number[], collectionType: 0 | 2) {
    return repository.setEpisodeProgress(subjectId, ids.map(id => ({ id, collectionType })));
  }

  async function requireEpisode(episodeId: number) {
    const episode = await repository.getEpisode(episodeId);
    if (!episode) throw Object.assign(new Error(`Episode ${episodeId} was not found`), { statusCode: 404 });
    return episode;
  }

  async function markEpisodesWatched(subjectId: number, episodeIds: number[], now: Date): Promise<void> {
    const watchedIds = new Set(episodeIds);
    if (operationQueue) {
      const [subject, episodes] = await Promise.all([
        repository.getSubject(subjectId),
        repository.listEpisodes(subjectId)
      ]);
      const changedEpisodes = episodes.filter((episode) => watchedIds.has(episode.id));
      const completesSubject = Boolean(subject && canAutoComplete(
        subject,
        episodes.map((episode) => watchedIds.has(episode.id) ? { ...episode, collectionType: 2 } : episode)
      ));
      await operationQueue.enqueue({
        resourceKey: `subject:${subjectId}`,
        kind: 'episodes_watched',
        payload: await queuedPayload({ subjectId, episodeIds, completesSubject, watchedAt: now.toISOString() }),
        rollback: JSON.stringify({
          subject: subject ? subjectState(subject) : null,
          episodes: changedEpisodes.map(({ id, collectionType, snoozedUntil }) => ({ id, collectionType, snoozedUntil }))
        })
      }, async () => {
        await writeProgress(subjectId, episodeIds, 2);
        await repository.recordSubjectWatchedAt(subjectId, now.toISOString());
        if (completesSubject && subject) {
          await repository.setSubjectState(subjectId, {
            collectionType: 2,
            plannerMode: subject.plannerMode,
            completedAt: now.toISOString()
          });
        }
      });
      publish({ type: 'data', subjectIds: [subjectId], scopes: ['dashboard', 'backlog'] });
      return;
    }
    await client.markEpisodesWatched(subjectId, episodeIds);
    await writeProgress(subjectId, episodeIds, 2);
    await repository.recordSubjectWatchedAt(subjectId, now.toISOString());
    await completeIfEligible(subjectId, now);
  }

  async function markEpisodesUnwatched(subjectId: number, episodes: EpisodeRow[]): Promise<void> {
    if (!episodes.length) return;
    const subject = await repository.getSubject(subjectId);
    const episodeIds = episodes.map(episode => episode.id);
    const reopensSubject = subject?.collectionType === 2;
    const applyLocal = async () => {
      await writeProgress(subjectId, episodeIds, 0);
      if (reopensSubject && subject) {
        if (!operationQueue) await client.setSubjectCollectionType(subjectId, 3);
        await repository.setSubjectState(subjectId, { collectionType: 3, plannerMode: subject.plannerMode, completedAt: null });
      }
    };
    if (operationQueue) {
      await operationQueue.enqueue({
        resourceKey: `subject:${subjectId}`,
        kind: 'episodes_unwatched',
        payload: await queuedPayload({ subjectId, episodeIds, reopensSubject }),
        rollback: JSON.stringify({
          subject: subject ? subjectState(subject) : null,
          episodes: episodes.map(({ id, collectionType, snoozedUntil }) => ({ id, collectionType, snoozedUntil }))
        })
      }, applyLocal);
      publish({ type: 'data', subjectIds: [subjectId], scopes: ['dashboard', 'backlog'] });
      return;
    }
    await client.markEpisodesUnwatched(subjectId, episodeIds);
    await applyLocal();
  }

  async function enqueueCollectionOperation(
    subject: SubjectRow | null,
    kind: PendingOperationKind,
    payload: OperationPayload,
    applyLocal?: () => Promise<void>
  ): Promise<SyncStatus> {
    if (!operationQueue) throw new Error('Durable operation queue is unavailable');
    const { subjectId } = payload;
    const body = await queuedPayload(payload);
    if (!subject && repository.pendingSubjectIds().includes(subjectId)) {
      throw Object.assign(new Error('这部动画正在等待同步，请勿重复添加。'), { statusCode: 409 });
    }
    syncStatus = runningStatus(1);
    await operationQueue.enqueue({
      resourceKey: `subject:${subjectId}`,
      kind,
      payload: body,
      rollback: JSON.stringify({ subject: subject ? subjectState(subject) : null })
    }, applyLocal);
    publish({ type: 'data', subjectIds: [subjectId], scopes: ['dashboard', 'backlog', 'held', 'wishlist', 'search'] });
    return service.getSyncStatus();
  }

  async function updateCollection(subject: SubjectRow, type: 2 | 3 | 4 | 5): Promise<void> {
    const state = {
      collectionType: type,
      plannerMode: subject.plannerMode,
      completedAt: type === 2 ? clock().toISOString() : null
    };
    const applyLocal = () => repository.setSubjectState(subject.id, state);
    if (operationQueue) {
      await enqueueCollectionOperation(subject, 'set_collection', { subjectId: subject.id, type }, applyLocal);
    } else {
      await client.setSubjectCollectionType(subject.id, type);
      await applyLocal();
    }
  }

  async function isCurrentOwner(payload: OperationPayload) {
    return !payload.owner || payload.owner === await repository.getSetting('username');
  }

  function accountChanged() {
    return new BangumiApiError('账号已切换，请切回原账号后重试', 409);
  }

  async function executeOperation(operation: PendingOperation): Promise<void> {
    const payload = JSON.parse(operation.payload) as OperationPayload;
    if (!await isCurrentOwner(payload)) throw accountChanged();
    if (!Number.isSafeInteger(payload.subjectId) || payload.subjectId <= 0) throw new Error('Invalid queued subject id');
    if (operation.kind === 'add_watching') return client.addSubjectToWatching(payload.subjectId);
    if (operation.kind === 'add_wishlist') {
      await client.addSubjectToWishlist(payload.subjectId);
      if (payload.seasonKey && await isCurrentOwner(payload)) {
        await queueAutoWatchSubject(repository, { subjectId: payload.subjectId, seasonKey: payload.seasonKey });
      }
      return;
    }
    if (operation.kind === 'set_collection' && payload.type) return client.setSubjectCollectionType(payload.subjectId, payload.type);
    if (!Array.isArray(payload.episodeIds) || payload.episodeIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
      throw new Error('Invalid queued episode ids');
    }
    const watched = operation.kind === 'episodes_watched';
    if (!watched && operation.kind !== 'episodes_unwatched') throw new Error(`Unsupported queued operation ${operation.kind}`);
    if (!payload.episodesWritten) {
      if (watched) await client.markEpisodesWatched(payload.subjectId, payload.episodeIds);
      else await client.markEpisodesUnwatched(payload.subjectId, payload.episodeIds);
      if (!await isCurrentOwner(payload)) {
        await repository.checkpointOperation(operation.id, JSON.stringify({ ...payload, episodesWritten: true }));
        throw accountChanged();
      }
    }
    // Only the last queued edit can use the local progress without seeing later optimistic changes.
    if (!repository.pendingSubjectIds(operation.id).includes(payload.subjectId)) {
      if (!payload.episodesWritten) {
        await writeProgress(payload.subjectId, payload.episodeIds, watched ? 2 : 0);
        if (watched) await repository.recordSubjectWatchedAt(payload.subjectId, payload.watchedAt ?? operation.createdAt);
      }
      const subject = await repository.getSubject(payload.subjectId);
      if (watched) {
        const complete = subject?.totalEpisodesKnown && subject.eps > 0 && subject.epStatus === subject.eps;
        if (!complete && payload.completesSubject && subject?.collectionType === 2 && subject.completedAt === payload.watchedAt) {
          const { subject: previous } = JSON.parse(operation.rollback);
          if (previous) await repository.setSubjectState(payload.subjectId, previous);
        }
        payload.completesSubject = Boolean(complete && (subject.collectionType === 3 || (subject.collectionType === 2 && payload.completesSubject)));
      } else if (payload.reopensSubject || subject?.collectionType === 2) {
        const ids = new Set(payload.episodeIds);
        payload.reopensSubject = (subject?.collectionType === 2 || subject?.collectionType === 3)
          && (await repository.listEpisodes(payload.subjectId)).some(ep => ids.has(ep.id) && ep.collectionType !== 2);
      }
    }
    // A refusal of the next step must not undo the acknowledged episode write.
    operation.payload = JSON.stringify({ ...payload, episodesWritten: true });
    if (!(watched ? payload.completesSubject : payload.reopensSubject)) return;
    if (!payload.episodesWritten) await repository.checkpointOperation(operation.id, operation.payload);
    if (!await isCurrentOwner(payload)) throw accountChanged();
    await client.setSubjectCollectionType(payload.subjectId, watched ? 2 : 3);
  }

  async function startMode(subject: SubjectRow): Promise<'seasonal' | 'backlog'> {
    const { resolve } = await premiereContext();
    return resolve(subject.id, subject).isCurrentSeason ? 'seasonal' : 'backlog';
  }

  async function applySuccessfulOperation(operation: PendingOperation): Promise<void> {
    const payload = JSON.parse(operation.payload) as OperationPayload;
    const type = operation.kind === 'set_collection' ? payload.type
      : payload.completesSubject ? 2 : payload.reopensSubject ? 3 : null;
    if (!type || repository.pendingSubjectIds().includes(payload.subjectId) || !await isCurrentOwner(payload)) return;
    const subject = await repository.getSubject(payload.subjectId);
    if (!subject) return;
    await repository.setSubjectState(subject.id, {
      collectionType: type,
      plannerMode: type === 3 && !subject.plannerMode ? await startMode(subject) : subject.plannerMode,
      completedAt: type === 2 ? subject.completedAt ?? clock().toISOString() : null
    });
  }

  async function rollbackOperation(operation: PendingOperation, error: string): Promise<void> {
    if (operation.state === 'paused') {
      const subjectIds = operationSubjectIds(operation);
      if (operation.lastError) publish({ type: 'error', subjectIds, error: getSafeCollectionActionError(new Error(operation.lastError)) });
      publish({ type: 'data', subjectIds, scopes: ['dashboard', 'backlog', 'held', 'wishlist'] });
      return;
    }
    const rollback = JSON.parse(operation.rollback) as {
      subject?: ReturnType<typeof subjectState> | null;
      episodes?: EpisodeProgressUpdate[];
    };
    const payload = JSON.parse(operation.payload) as OperationPayload;
    const sameAccount = await isCurrentOwner(payload);
    if (sameAccount && !payload.episodesWritten && rollback.episodes?.length) {
      await repository.setEpisodeProgress(payload.subjectId, rollback.episodes);
    }
    if (sameAccount && rollback.subject) {
      if (operation.kind === 'set_collection' || payload.completesSubject || payload.reopensSubject) {
        await repository.setSubjectState(rollback.subject.id, rollback.subject);
      }
      if (!payload.episodesWritten && payload.watchedAt) {
        await repository.setSubjectLastWatchedAt(rollback.subject.id, rollback.subject.lastWatchedAt ?? null, payload.watchedAt);
      }
    }
    const message = getSafeCollectionActionError(new Error(error));
    await repository.setSetting('last_error', `${message} 可在设置中重新校准。`);
    syncStatus = {
      ...syncStatus,
      retryPending: false,
      state: 'error',
      completedAt: clock().toISOString(),
      error: message,
      result: null
    };
    publish({ type: 'error', subjectIds: operationSubjectIds(operation), syncStatus, error: message });
    publish({ type: 'data', subjectIds: operationSubjectIds(operation), scopes: ['dashboard', 'backlog', 'held', 'wishlist', 'search'] });
  }

  async function getFailedOperation(id: number): Promise<PendingOperation> {
    const operation = await repository.getOperation(id);
    if (!operation || (operation.state !== 'failed' && operation.state !== 'paused')) {
      throw Object.assign(new Error(`Failed operation ${id} was not found`), { statusCode: 404 });
    }
    return operation;
  }

  async function clearResolvedOperationError(operation: PendingOperation): Promise<void> {
    if ((await repository.listFailedOperations()).length > 0) return;
    const message = getSafeCollectionActionError(new Error(operation.lastError ?? ''));
    if (await repository.getSetting('last_error') === `${message} 可在设置中重新校准。`) {
      await repository.setSetting('last_error', '');
    }
    if (syncStatus.state === 'error' && syncStatus.error === message) {
      syncStatus = { ...syncStatus, state: 'idle', error: null };
    }
    publish({ type: 'data', subjectIds: [], scopes: ['dashboard'] });
  }

  const service: DashboardRuntime = {
    resumePendingOperations() {
      operationQueue?.start();
    },

    async getDashboard(): Promise<DashboardData> {
      const [seasonal, lastSyncAt, lastError, syncDiagnostics] = await Promise.all([
        repository.listSubjectsByMode('seasonal', [3]),
        repository.getSetting('last_sync_at'),
        repository.getSetting('last_error'),
        service.getSyncDiagnostics()
      ]);
      // An inferred total is enough to hide a title locally until more episodes arrive.
      const subjects = seasonal.filter((subject) =>
        subject.unwatchedProgressEpisodeCount > 0 || !hasWatchedAllEpisodes(subject, subject.progressEpisodes)
      );
      const schedule = buildReminderSchedule(subjects.flatMap(subject => subject.unwatchedMainEpisodes), clock());
      nextReminderAt = Math.min(nextReminderAt, schedule.nextReminderAt);
      return {
        pendingEpisodes: schedule.pendingEpisodes,
        subjects: subjects.map(compactSubject),
        lastSyncAt,
        lastError: lastError ? getSafeCollectionActionError(new Error(lastError)) : null,
        syncDiagnostics
      };
    },

    async getSubjectEpisodes(subjectId) {
      await requireSubject(subjectId);
      return repository.listSubjectProgressEpisodes(subjectId);
    },

    async getTodayBacklog(keep) {
      const subjects = await repository.listTodayBacklog(keep, RECENT_BACKLOG_LIMIT);
      const active = subjects.filter(subject => subject.collectionType === 3);
      const recent = recentBacklog(active);
      const card = (subject: DashboardSubject) => ({ ...compactSubject(subject), progressEpisodes: subject.progressEpisodes });
      return {
        recent: recent.map(card),
        active: active.filter(subject => !recent.includes(subject)).map(card),
        completed: subjects.filter(subject => subject.collectionType === 2).map(card)
      };
    },

    async getBacklog(): Promise<BacklogData> {
      const subjects = await repository.listSubjectsByMode('backlog', [3, 4, 2]);
      const active = subjects.filter((subject) => subject.collectionType === 3);
      const held = subjects.filter((subject) => subject.collectionType === 4);
      const completed = subjects.filter((subject) => subject.collectionType === 2);
      return {
        today: todayInShanghai(clock()),
        todayTasks: [],
        futureDays: [],
        estimatedCompletionDate: null,
        recent: recentBacklog(active),
        active,
        held,
        completed
      };
    },

    async getHeldSubjects() {
      const subjects = await repository.listSubjectsByCollection([4]);
      return subjects.sort((a, b) => Number(b.plannerMode === 'seasonal') - Number(a.plannerMode === 'seasonal'));
    },

    async getWishlist(query, year) {
      const { resolve, hasExtraDates } = await premiereContext();
      // A newly confirmed date can move an item out of the SQL 'unknown' bucket.
      const data = await repository.listWishlist(query.trim(), hasExtraDates ? null : year);
      const items = data.items.map(subject => ({ ...subject, ...resolve(subject.id, subject) }));
      if (!hasExtraDates) return { ...data, items };
      const years = new Set(query.trim() ? data.years : []);
      for (const item of items) if (item.airYear) years.add(item.airYear);
      return { years: [...years].sort((a, b) => b - a),
        items: year === null ? items : items.filter(item => item.airYear === (year === 'unknown' ? null : year)) };
    },

    async getCalendar() {
      const [days, overrides] = await Promise.all([
        client.getCalendar(),
        repository.listBroadcastOverrides()
      ]);
      return applyCalendarOverrides(days, overrides, todayInShanghai(clock()));
    },

    getAnimeSubject: seasonMatches.lookup,

    async saveSeasonMatch(input) {
      await seasonMatches.save(input, () => {
        const offset = seasonKeys().indexOf(input.seasonKey) - 1;
        if (offset === -1 || offset === 0 || offset === 1 || offset === 2) return readUpcomingSeason(offset);
        throw Object.assign(new Error('该季度已不在新番表中，请刷新后重试。'), { statusCode: 409 });
      });
      seenSeasons.delete(input.seasonKey);
    },

    async getUpcomingSeason(offset = 1) {
      return (await readUpcomingSeason(offset)).page;
    },

    async saveBroadcastOverride(input) {
      protectedSubjectIds?.add(input.subjectId);
      await repository.saveBroadcastOverride(input);
      publish({ type: 'data', subjectIds: [input.subjectId], scopes: ['calendar'] });
    },

    async deleteBroadcastOverride(subjectId) {
      protectedSubjectIds?.add(subjectId);
      await repository.deleteBroadcastOverride(subjectId);
      publish({ type: 'data', subjectIds: [subjectId], scopes: ['calendar'] });
    },

    async syncNow(mode: SyncMode = 'incremental'): Promise<SyncResult> {
      if (syncInFlight) {
        if (mode === 'full' && syncInFlightMode === 'incremental') {
          if (!queuedFullSync) {
            queuedFullSync = syncInFlight
              .catch(() => undefined)
              .then(() => service.syncNow('full'))
              .finally(() => { queuedFullSync = null; });
          }
          return queuedFullSync;
        }
        return syncInFlight;
      }

      let recovering = syncStatus.state === 'error' || Boolean(syncStatus.result?.subjectsFailed);
      protectedSubjectIds = new Set(repository.pendingSubjectIds?.());
      syncInFlightMode = mode;
      syncStatus = runningStatus();
      syncInFlight = repository.getSetting('last_error').then((lastError) => {
        recovering ||= Boolean(lastError);
        return executeSync(mode, (progress) => {
          syncStatus = { ...syncStatus, ...progress };
        });
      })
        .then((result) => {
          syncStatus = {
            ...syncStatus,
            state: 'idle',
            completedAt: clock().toISOString(),
            error: null,
            retryPending: result.retryPending,
            processedSubjects: result.subjectsSynced + (result.subjectsFailed ?? 0),
            totalSubjects: Math.max(syncStatus.totalSubjects, result.subjectsSynced + (result.subjectsFailed ?? 0)),
            result
          };
          if (result.changedSubjectIds?.length || result.subjectsFailed || recovering) {
            publish({ type: 'data', subjectIds: result.changedSubjectIds ?? [], syncStatus, scopes: ['dashboard', 'backlog', 'held', 'wishlist', 'search'] });
          }
          return result;
        })
        .catch((error) => {
          syncStatus = {
            ...syncStatus,
            retryPending: isTemporaryOutage(error?.cause),
            state: 'error',
            completedAt: clock().toISOString(),
            error: error instanceof Error ? error.message : String(error),
            result: null
          };
          publish({ type: 'error', subjectIds: [], syncStatus, error: syncStatus.error ?? '同步失败' });
          throw error;
        })
        .finally(() => {
          syncInFlight = null;
          protectedSubjectIds = undefined;
          syncInFlightMode = null;
        });
      return syncInFlight;
    },

    startSync(mode: SyncMode = 'incremental'): SyncStatus {
      void service.syncNow(mode).catch(() => undefined);
      return service.getSyncStatus();
    },

    getSyncStatus(): SyncStatus {
      return pendingCollectionActions > 0
        ? { ...syncStatus, state: 'running', completedAt: null, error: null, result: null }
        : { ...syncStatus };
    },

    async getSyncDiagnostics(): Promise<SyncDiagnostics> {
      const [incremental, full, pendingOperations, failedOperations, retryPending] = await Promise.all([
        readSyncDiagnostic(repository, 'incremental'),
        readSyncDiagnostic(repository, 'full'),
        repository.countPendingOperations?.() ?? 0,
        repository.listFailedOperations?.() ?? [],
        repository.getSetting('sync_retry_pending')
      ]);
      return {
        incremental,
        full,
        retryPending: retryPending === 'true',
        pendingOperations,
        failedOperations: failedOperations.map((operation) => ({
          id: operation.id,
          kind: operation.kind,
          error: getSafeCollectionActionError(new Error(operation.lastError ?? '操作失败'))
        }))
      };
    },

    async retryOperation(id): Promise<void> {
      if (!operationQueue) throw Object.assign(new Error('Durable operation queue is unavailable'), { statusCode: 503 });
      const operation = await getFailedOperation(id);
      for (const subjectId of operationSubjectIds(operation)) protectedSubjectIds?.add(subjectId);
      await operationQueue.retry(id);
      await clearResolvedOperationError(operation);
    },

    async dismissFailedOperation(id): Promise<void> {
      const operation = await getFailedOperation(id);
      if (operation.state === 'paused') {
        for (const subjectId of operationSubjectIds(operation)) await repository.invalidateCollectionSnapshot(subjectId);
      }
      await repository.dismissFailedOperation(id, clock().toISOString());
      if (operation.state === 'paused') operationQueue?.start();
      await clearResolvedOperationError(operation);
    },

    subscribe(listener): () => void {
      subscribers.add(listener);
      if (subscribers.size === 1) {
        runOnlineSync();
        onlineSyncTimer = setInterval(runOnlineSync, 60_000);
      }
      return () => {
        subscribers.delete(listener);
        if (subscribers.size === 0 && onlineSyncTimer) {
          clearInterval(onlineSyncTimer);
          onlineSyncTimer = null;
        }
      };
    },

    async markEpisodeWatched(episodeId) {
      const episode = await requireEpisode(episodeId);
      if (episode.collectionType === 2) return;
      await markEpisodesWatched(episode.subjectId, [episodeId], clock());
    },

    async markEpisodeUnwatched(episodeId) {
      const episode = await requireEpisode(episodeId);
      if (episode.collectionType !== 2) return;
      await markEpisodesUnwatched(episode.subjectId, [episode]);
    },

    async markSubjectEpisodesUnwatched(subjectId, episodeIds) {
      const requested = new Set(episodeIds);
      const episodes = (await repository.listEpisodes(subjectId)).filter(episode =>
        episode.subjectId === subjectId && episode.episodeType === 0 && requested.has(episode.id)
      );
      if (episodes.length !== requested.size) {
        throw Object.assign(new Error('只能撤销同一部番剧的正片进度'), { statusCode: 400 });
      }
      await markEpisodesUnwatched(subjectId, episodes.filter(episode => episode.collectionType === 2));
    },

    async markSubjectEpisodesWatchedThrough(subjectId, episodeId) {
      const selected = await repository.getEpisode(episodeId);
      if (!selected || selected.subjectId !== subjectId) {
        throw Object.assign(new Error(`Episode ${episodeId} was not found for subject ${subjectId}`), { statusCode: 404 });
      }
      if (selected.episodeType !== 0) {
        throw Object.assign(new Error('Only main episodes can be marked watched through'), { statusCode: 400 });
      }

      const selectedProgress = episodeProgress(selected);
      if (!Number.isFinite(selectedProgress)) {
        throw Object.assign(new Error('Selected episode does not have a valid progress number'), { statusCode: 400 });
      }

      const episodeIds = (await repository.listEpisodes(subjectId))
        .filter((episode) => {
          if (episode.subjectId !== subjectId || episode.episodeType !== 0 || episode.collectionType === 2) return false;
          return episodeProgress(episode) <= selectedProgress;
        })
        .sort((a, b) => episodeProgress(a) - episodeProgress(b))
        .map((episode) => episode.id);

      if (episodeIds.length) await markEpisodesWatched(subjectId, episodeIds, clock());
      return episodeIds;
    },

    async addSubjectToWatching(subjectId) {
      const { resolve } = await premiereContext();
      if (resolve(subjectId, await repository.getSubject(subjectId)).isUpcoming) {
        throw Object.assign(new Error('尚未播出，可以先加入想看'), { statusCode: 400 });
      }
      if (operationQueue) return enqueueCollectionOperation(null, 'add_watching', { subjectId });
      return startCollectionAction(() => client.addSubjectToWatching(subjectId));
    },

    async addSubjectToWishlist(subjectId) {
      if (operationQueue) return enqueueCollectionOperation(null, 'add_wishlist', { subjectId });
      return startCollectionAction(() => client.addSubjectToWishlist(subjectId));
    },

    async addUpcomingToWishlist(subjectId) {
      if (operationQueue) {
        const { subject, seasonKey } = await requireUpcomingWishlistCandidate(subjectId);
        if (!subject) return enqueueCollectionOperation(null, 'add_wishlist', { subjectId, seasonKey });
        await queueAutoWatchSubject(repository, { subjectId, seasonKey });
        publish({ type: 'data', subjectIds: [subjectId], scopes: ['wishlist', 'search'] });
        return service.getSyncStatus();
      }
      return startCollectionAction(async () => {
        const { subject, seasonKey } = await requireUpcomingWishlistCandidate(subjectId);
        if (!subject) await client.addSubjectToWishlist(subjectId);
        await queueAutoWatchSubject(repository, { subjectId, seasonKey });
      });
    },

    async startSubject(subjectId) {
      const subject = await requireSubject(subjectId);
      if (subject.collectionType !== 1) {
        throw Object.assign(new Error('Only wishlist subjects can be started'), { statusCode: 400 });
      }
      const { resolve } = await premiereContext();
      const status = resolve(subjectId, subject);
      if (status.isUpcoming) {
        throw Object.assign(new Error('尚未播出，已保留在想看'), { statusCode: 400 });
      }
      if (operationQueue) {
        const plannerMode = status.isCurrentSeason ? 'seasonal' : 'backlog';
        return enqueueCollectionOperation(subject, 'set_collection', { subjectId, type: 3 }, () =>
          repository.setSubjectState(subjectId, { collectionType: 3, plannerMode, completedAt: null }));
      }
      return startCollectionAction(() => client.setSubjectCollectionType(subjectId, 3));
    },

    async holdSubject(subjectId) {
      const subject = await requireSubject(subjectId);
      if (!subject.plannerMode || subject.collectionType !== 3) {
        throw Object.assign(new Error('Only active planning subjects can be held'), { statusCode: 400 });
      }
      await updateCollection(subject, 4);
    },

    async resumeHeldSubject(subjectId) {
      const subject = await requireSubject(subjectId);
      if (!subject.plannerMode || subject.collectionType !== 4) {
        throw Object.assign(new Error('Only held planning subjects can be resumed'), { statusCode: 400 });
      }
      await updateCollection(subject, 3);
    },

    async dropSubject(subjectId) {
      const subject = await requireSubject(subjectId);
      if (!subject.plannerMode || ![3, 4].includes(subject.collectionType)) {
        throw Object.assign(new Error('Only active or held planning subjects can be dropped'), { statusCode: 400 });
      }
      await updateCollection(subject, 5);
    },

    async pauseBacklogSubject(subjectId) {
      const subject = await requireSubject(subjectId);
      if (subject.plannerMode !== 'backlog' || subject.collectionType !== 3) {
        throw Object.assign(new Error('Only active backlog subjects can be paused'), { statusCode: 400 });
      }
      await service.holdSubject(subjectId);
    },

    async resumeBacklogSubject(subjectId) {
      const subject = await requireSubject(subjectId);
      if (subject.plannerMode !== 'backlog' || subject.collectionType !== 4) {
        throw Object.assign(new Error('Only held backlog subjects can be resumed'), { statusCode: 400 });
      }
      await service.resumeHeldSubject(subjectId);
    },

    async completeBacklogSubject(subjectId) {
      const subject = await requireSubject(subjectId);
      if (subject.plannerMode !== 'backlog' || ![3, 4].includes(subject.collectionType)) {
        throw Object.assign(new Error('Only unfinished backlog subjects can be completed manually'), { statusCode: 400 });
      }
      if (subject.totalEpisodesKnown) {
        throw Object.assign(new Error('Manual completion is only available when the episode total is unknown'), { statusCode: 400 });
      }
      await updateCollection(subject, 2);
    },

    async swapBacklogTask() {
      throw retiredBacklogPlanError();
    },

    async skipBacklogToday() {
      throw retiredBacklogPlanError();
    },

    async replanBacklogToday() {
      throw retiredBacklogPlanError();
    },

    async searchAnimeSubjects(keyword) {
      const trimmed = keyword.trim();
      if (!trimmed) {
        return [];
      }
      const [results, history, premiere] = await Promise.all([
        client.searchAnimeSubjects(trimmed),
        getHistory(),
        premiereContext()
      ]);
      const pending = new Set(repository.pendingSubjectIds?.());
      return Promise.all(results.map(async (result) => {
        const subject = await repository.getSubject(result.id);
        const status = premiere.resolve(result.id, subject, result.airDate);
        const { airDate, airTime, premiereSeason } = status;
        const hit = { ...result, airDate, airTime, premiereSeason };
        const archived = pending.has(result.id) ? undefined : history?.byId.get(result.id);
        const collectionType = archived ?? subject?.collectionType ?? null;
        if (collectionType === 2 || collectionType === 5 || (!subject && (!history || pending.has(result.id)))) {
          const label = collectionType === 2 ? '已看过' : collectionType === 5 ? '已抛弃'
            : pending.has(result.id) ? '等待同步' : '收藏状态暂不可用';
          return { ...hit, collectionType, watchAction: null, watchActionLabel: label,
            wishlistAction: null, wishlistActionLabel: label };
        }
        return {
          ...hit, collectionType,
          ...getAnimeSearchWatchAction(subject, status),
          ...getAnimeSearchWishlistAction(subject)
        };
      }));
    },

    async dismissEpisode(episodeId) {
      const episode = await requireEpisode(episodeId);
      await repository.dismissEpisode(episodeId, `${todayInShanghai(clock())}T00:00:00+08:00`);
      publish({ type: 'data', subjectIds: [episode.subjectId], scopes: ['dashboard'] });
    },

    async snoozeEpisodeUntilTomorrow(episodeId) {
      const episode = await requireEpisode(episodeId);
      const subject = await repository.getSubject(episode.subjectId);
      if (!subject || subject.plannerMode !== 'seasonal' || subject.collectionType !== 3) {
        throw Object.assign(new Error('Only seasonal reminders can be snoozed'), { statusCode: 400 });
      }
      const now = clock();
      if (buildReminderCandidates([episode], now).length !== 1) {
        throw Object.assign(new Error('Only pending reminders can be snoozed'), { statusCode: 400 });
      }
      await repository.snoozeEpisodeUntil(episodeId, shiftAirDate(todayInShanghai(now), 1));
      publish({ type: 'data', subjectIds: [episode.subjectId], scopes: ['dashboard'] });
    }
  };

  if (typeof repository.enqueueOperation === 'function') {
    operationQueue = createOperationQueue({
      repository,
      execute: executeOperation,
      clock,
      onDeferred: async (operation, error) => {
        await repository.setSetting('sync_retry_pending', 'true');
        if (!syncInFlight && syncStatus.state === 'running') {
          const message = getSafeSyncErrorMessage(error);
          syncStatus = { ...syncStatus, state: 'error', completedAt: clock().toISOString(), error: message, retryPending: true };
          publish({ type: 'error', subjectIds: operationSubjectIds(operation), syncStatus, error: message });
        }
      },
      onComplete: async (operation) => {
        await applySuccessfulOperation(operation);
        publish({ type: 'data', subjectIds: operationSubjectIds(operation), scopes: ['dashboard', 'backlog', 'held', 'wishlist', 'search'] });
        if (operation.kind === 'add_watching' || operation.kind === 'add_wishlist' || operation.kind === 'set_collection') {
          if (syncInFlight) void syncInFlight.then(runOnlineSync, runOnlineSync);
          else runOnlineSync();
        }
      },
      onFailed: rollbackOperation
    });
  }

  return service;
}

function hasWatchedAllEpisodes(subject: SubjectRow, episodes: EpisodeRow[]): boolean {
  return subject.eps > 0 && watchedEpisodeCount(subject, episodes) === subject.eps;
}

export function canAutoComplete(subject: SubjectRow, episodes: EpisodeRow[]): boolean {
  return subject.totalEpisodesKnown && hasWatchedAllEpisodes(subject, episodes);
}

function subjectState(subject: SubjectRow) {
  return {
    id: subject.id,
    collectionType: subject.collectionType,
    plannerMode: subject.plannerMode,
    completedAt: subject.completedAt,
    lastWatchedAt: subject.lastWatchedAt ?? null
  };
}

function operationSubjectIds(operation: PendingOperation): number[] {
  try {
    const payload = JSON.parse(operation.payload) as { subjectId?: unknown };
    return Number.isSafeInteger(payload.subjectId) ? [payload.subjectId as number] : [];
  } catch {
    return [];
  }
}

async function readSyncDiagnostic(repository: Pick<Repository, 'getSetting'>, mode: SyncMode): Promise<SyncDiagnostics[SyncMode]> {
  try {
    const value = JSON.parse((await repository.getSetting(`sync_diagnostic_${mode}`)) ?? 'null') as unknown;
    if (!value || typeof value !== 'object') return null;
    const item = value as Record<string, unknown>;
    if (
      typeof item.completedAt !== 'string'
      || typeof item.durationMs !== 'number'
      || typeof item.changedSubjects !== 'number'
      || typeof item.failedSubjects !== 'number'
    ) return null;
    return {
      completedAt: item.completedAt,
      durationMs: item.durationMs,
      changedSubjects: item.changedSubjects,
      failedSubjects: item.failedSubjects
    };
  } catch {
    return null;
  }
}

type PremiereIndex = Map<string, number | null>;

function matchArchivedPreview(entry: SeasonPreview, index: PremiereIndex) {
  const ids = new Set<number>();
  for (const title of [entry.name, entry.nameCn]) {
    const id = index.get(entry.normalPremiereDate + '/' + normalizeTitle(title));
    if (id === null) return null;
    if (id !== undefined) ids.add(id);
  }
  return ids.size === 1 ? [...ids][0] : null;
}

// Search and seasonal lists share the archive without importing it into active lists.
function createCollectionHistory(client: BangumiClient) {
  type History = { byId: Map<number, 2 | 5>; byPremiere: PremiereIndex };
  let cache: { username: string; expires: number; result: Promise<History> } | undefined;
  async function read(username: string): Promise<History> {
    const history: History = { byId: new Map(), byPremiere: new Map() };
    await Promise.all(([2, 5] as const).map(async type => {
      let offset = 0;
      let total = Infinity;
      while (offset < total) {
        const page = await client.getAnimeCollections(username, type, 50, offset);
        if (!offset) total = page.total;
        if (page.total !== total || (page.offset !== undefined && page.offset !== offset)
          || offset + page.data.length > total || (!page.data.length && offset < total)) {
          throw new Error('收藏分页数据不完整');
        }
        for (const item of page.data) {
          const id = item.subject_id ?? item.subject?.id;
          // Older entries may omit metadata, but conflicting IDs or types cannot confirm an anime's status.
          if (!Number.isSafeInteger(id) || id <= 0 || history.byId.has(id) || (item.subject?.id ?? id) !== id
            || (item.type ?? type) !== type || (item.subject_type ?? 2) !== 2 || (item.subject?.type ?? 2) !== 2) {
            throw new Error('收藏条目数据不一致');
          }
          history.byId.set(id, type);
          if (!item.subject) continue;
          const { name, name_cn, date } = item.subject;
          if (!date || !isValidDate(date)) continue;
          for (const title of [name, name_cn]) {
            const alias = title && normalizeTitle(title);
            if (!alias) continue;
            const key = date + '/' + alias;
            const previous = history.byPremiere.get(key);
            history.byPremiere.set(key, previous === undefined || previous === id ? id : null);
          }
        }
        offset += page.data.length;
      }
    }));
    return history;
  }
  return async (username: string) => {
    if (!cache || cache.username !== username || cache.expires <= Date.now()) {
      const result = read(username);
      cache = { username, result, expires: Date.now() + 120_000 };
      void result.catch(() => { if (cache?.result === result) cache = undefined; });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        cache.result, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 5000); })
      ]);
    } finally { clearTimeout(timer); }
  };
}

function getAnimeSearchWatchAction(subject: SubjectRow | null, status: {
  isUpcoming: boolean; isCurrentSeason: boolean; premiereUnknown: boolean
}) {
  if (subject?.collectionType === 3) return { watchAction: null, watchActionLabel: '已在看' };
  if (subject?.collectionType === 4) return {
    watchAction: 'resume' as const,
    watchActionLabel: subject.plannerMode === 'seasonal' ? '恢复追番' : '恢复补番'
  };
  if (status.isUpcoming) return { watchAction: null, watchActionLabel: '尚未播出' };
  return {
    watchAction: subject ? 'start' as const : 'add' as const,
    watchActionLabel: status.isCurrentSeason ? '开始追番' : status.premiereUnknown ? '加入在看' : '加入补番'
  };
}

function getAnimeSearchWishlistAction(subject: SubjectRow | null) {
  if (!subject) return { wishlistAction: 'add' as const, wishlistActionLabel: '加入想看' };
  if (subject.collectionType === 1) return { wishlistAction: null, wishlistActionLabel: '已在想看' };
  if (subject.collectionType === 3) return { wishlistAction: null, wishlistActionLabel: '已在看' };
  return { wishlistAction: null, wishlistActionLabel: '已搁置' };
}

function upcomingAction(collectionType: SubjectRow['collectionType'] | null, autoWatch: boolean, nextSeason: boolean) {
  if (autoWatch) return { action: null, label: '已安排开季在看' };
  if (collectionType === null) return { action: 'add' as const, label: '加入想看' };
  if (collectionType === 1) return nextSeason
    ? { action: 'schedule' as const, label: '开季自动在看' }
    : { action: null, label: '已在想看' };
  if (collectionType === 2) return { action: null, label: '已看过' };
  if (collectionType === 3) return { action: null, label: '已在看' };
  if (collectionType === 4) return { action: null, label: '已搁置' };
  return { action: null, label: '已抛弃' };
}

export function applyCalendarOverrides(days: CalendarDay[], overrides: BroadcastOverride[], today = todayInShanghai()): CalendarDay[] {
  if (overrides.length === 0) return days;
  const bySubject = new Map(overrides.map((override) => [override.subjectId, override]));
  const result = days.map((day) => ({ ...day, items: [] as CalendarDay['items'] }));
  const byWeekday = new Map(result.map((day) => [day.weekday.id, day]));

  for (const day of days) {
    for (const item of day.items) {
      const override = bySubject.get(item.id);
      if (!override) {
        (byWeekday.get(day.weekday.id) ?? result[0]).items.push(item);
        continue;
      }
      let airDate: string;
      if ('airWeekday' in override) {
        // Start with today, not the next source occurrence which may already be a week ahead.
        const first = item.firstAirDate ?? item.airDate;
        const from = weekdayFromDate(first);
        const start = from ? shiftAirDate(first, nearestWeekdayShift(from, override.airWeekday)) : '';
        airDate = weekdayOnOrAfter(start > today ? start : today, override.airWeekday);
      } else {
        airDate = item.airDate ? shiftAirDate(item.airDate, override.dateShiftDays) : override.airDate;
      }
      const weekday = weekdayFromDate(airDate) ?? day.weekday.id;
      const corrected = {
        ...item,
        airDate,
        airWeekday: weekday,
        airTime: override.airTime,
        baseScheduleSource: item.scheduleSource ?? 'Bangumi',
        scheduleSource: '本地修正' as const,
        isLocalOverride: true,
        localDateShiftDays: 'dateShiftDays' in override ? override.dateShiftDays : undefined
      };
      (byWeekday.get(weekday) ?? result[0]).items.push(corrected);
    }
  }
  return result;
}

function compactSubject({
  mainEpisodes: _mainEpisodes,
  progressEpisodes: _progressEpisodes,
  unwatchedMainEpisodes: _unwatchedMainEpisodes,
  ...subject
}: DashboardSubject): DashboardSubjectSummary {
  void _mainEpisodes;
  void _progressEpisodes;
  void _unwatchedMainEpisodes;
  return subject;
}

function getSafeCollectionActionError(error: unknown): string {
  if (error instanceof BangumiApiError) return getSafeSyncErrorMessage(error);
  if (error instanceof Error) {
    const status = error.message.match(/^Bangumi API (\d{3})(?::|$)/);
    if (status) return getSafeSyncErrorMessage(new BangumiApiError('', Number(status[1])));
    const transport = error.message.match(/^Bangumi API request (failed|timed out)(?: \(([A-Z0-9_]+)\))?$/);
    if (transport) {
      const failure = getNetworkFailure({ code: transport[2] });
      return getNetworkFailureMessage({ ...failure, kind: transport[1] === 'timed out' ? 'timeout' : failure.kind });
    }
    if (error.message === 'Bangumi returned invalid JSON response') return 'Bangumi 返回的数据异常，请稍后重试';
  }
  if (error instanceof TypeError || (error instanceof Error && error.message === 'Bangumi API request failed')) {
    return '无法连接 Bangumi，请检查网络后重试';
  }
  if (error instanceof Error && error.message === 'Bangumi API request timed out') {
    return 'Bangumi 请求超时，请稍后重试';
  }
  return error instanceof Error ? error.message : 'Bangumi 收藏更新失败，请稍后再试';
}

function retiredBacklogPlanError() {
  return Object.assign(new Error('补番已改为自由观看，无需安排每日任务。'), { statusCode: 410, expose: true });
}
