export type AuthStatus = {
  canManageAccount?: boolean;
  buildId?: string;
  authenticated: boolean;
  username: string | null;
  nickname: string | null;
  lastSyncAt: string | null;
  configured?: boolean;
  oauthClientId?: string | null;
  callbackUrl?: string;
  notificationsEnabled?: boolean;
  launchAgentInstalled?: boolean;
  runtimePlatform?: 'macOS' | 'Windows' | 'Linux' | 'Other';
  authMode?: 'oauth' | 'personal';
  reauthorizationRequired?: boolean;
  expiresAt?: string | null;
};

export type BangumiCollectionType = 1 | 2 | 3 | 4 | 5;
export type PlannerMode = 'seasonal' | 'backlog' | null;
export type SeasonKind = 'new' | 'continuing';
export type SyncMode = 'incremental' | 'full';
export type BroadcastSource = 'Yuc Wiki' | 'Bangumi Data' | 'Bangumi Index' | 'Bangumi' | '本地修正';

export type BroadcastSchedule = {
  airDate: string;
  airTime: string;
  dayOffset: number;
  source?: BroadcastSource;
};

export type BroadcastOverrideInput = {
  subjectId: number;
  airTime: string;
} & ({ airWeekday: number } | { airDate: string; dateShiftDays: number });

export type BroadcastOverride = BroadcastOverrideInput & { updatedAt: string };

export type SeasonEntry = {
  subjectId: number;
  name?: string;
  nameCn?: string;
  image?: string | null;
  seasonKey: string;
  seasonKind: SeasonKind;
  normalPremiereDate: string;
  airTime: string;
  dayOffset: number;
  scheduleSource?: BroadcastSource;
};

export type SeasonCatalog = {
  seasonKey: string;
  entries: Map<number, SeasonEntry>;
  available?: boolean;
};

export type SeasonOffset = -1 | 0 | 1 | 2;

export type SeasonPreview = {
  name: string;
  nameCn: string;
  image: string | null;
  seasonKey: string;
  sourceType: string;
  normalPremiereDate: string;
  airTime: string;
  airWeekday: number | null;
  extra?: boolean;
};

export type UpcomingSeasonCandidate = SeasonPreview & { subjectId: number };

export type UpcomingSeasonCatalog = {
  seasonKey: string;
  available: boolean;
  entries: Map<number, UpcomingSeasonCandidate>;
  sourceCards?: Map<number, SeasonPreview>;
  previews?: SeasonPreview[];
  matching?: boolean;
  stale?: boolean;
  sourceUrl?: string;
};

export type SeasonWindow = {
  currentSeasonKey: string;
  previousSeasonKey: string;
  anchorDate: string;
  overlapThrough: string;
  authoritative: boolean;
  activeSubjectIds: Set<number>;
  entries: Map<number, SeasonEntry>;
};

export type BroadcastCatalog = {
  schedules: Map<number, BroadcastSchedule>;
  seasonWindow: SeasonWindow;
};

export type SubjectRow = {
  id: number;
  name: string;
  nameCn: string;
  eps: number;
  epStatus: number;
  image: string | null;
  url: string;
  collectionType: BangumiCollectionType;
  plannerMode: PlannerMode;
  seasonKey: string | null;
  seasonKind: SeasonKind | null;
  airDate?: string | null;
  airYear: number | null;
  totalEpisodesKnown: boolean;
  completedAt: string | null;
  lastWatchedAt?: string | null;
};

export type SubjectWrite = Omit<SubjectRow, 'collectionType' | 'plannerMode' | 'seasonKey' | 'seasonKind' | 'airYear' | 'totalEpisodesKnown' | 'completedAt'>
  & Partial<Pick<SubjectRow, 'collectionType' | 'plannerMode' | 'seasonKey' | 'seasonKind' | 'airYear' | 'totalEpisodesKnown' | 'completedAt'>>;

export type EpisodeRow = {
  id: number;
  subjectId: number;
  subjectName: string;
  subjectNameCn: string;
  subjectUrl: string;
  episodeType: number;
  sort: number;
  ep: number | null;
  name: string;
  nameCn: string;
  airdate: string;
  airTime: string;
  collectionType: number;
  dismissedAt: string | null;
  snoozedUntil: string | null;
};

export type DashboardSubject = SubjectRow & {
  nextEpisode: EpisodeRow | null;
  mainEpisodes: EpisodeRow[];
  progressEpisodes: EpisodeRow[];
  unwatchedMainEpisodeCount: number;
  unwatchedProgressEpisodeCount: number;
  unwatchedMainEpisodes: EpisodeRow[];
};

export type DashboardSubjectSummary = Omit<DashboardSubject, 'mainEpisodes' | 'progressEpisodes' | 'unwatchedMainEpisodes'>;

export type DashboardData = {
  pendingEpisodes: EpisodeRow[];
  subjects: DashboardSubjectSummary[];
  lastSyncAt: string | null;
  lastError: string | null;
  syncDiagnostics?: SyncDiagnostics;
};

export type CollectionSnapshot = {
  subjectId: number;
  collectionType: BangumiCollectionType;
  remoteUpdatedAt: string | null;
  fingerprint: string;
  syncedAt: string;
};

export type SyncRunDiagnostic = {
  completedAt: string;
  durationMs: number;
  changedSubjects: number;
  failedSubjects: number;
};

export type SyncDiagnostics = {
  retryPending?: boolean;
  incremental: SyncRunDiagnostic | null;
  full: SyncRunDiagnostic | null;
  pendingOperations: number;
  failedOperations: Array<{ id: number; kind: PendingOperationKind; error: string }>;
};

export type DashboardEvent = {
  type: 'data' | 'error';
  subjectIds: number[];
  syncStatus?: SyncStatus;
  scopes?: Array<'dashboard' | 'backlog' | 'held' | 'wishlist' | 'calendar' | 'search'>;
  error?: string;
};

export type PendingOperationKind =
  | 'add_watching'
  | 'add_wishlist'
  | 'set_collection'
  | 'episodes_watched'
  | 'episodes_unwatched';

export type PendingOperation = {
  id: number;
  resourceKey: string;
  kind: PendingOperationKind;
  payload: string;
  rollback: string;
  attempts: number;
  state: 'queued' | 'running' | 'failed' | 'paused' | 'dismissed';
  retryUntil: string;
  createdAt: string;
  updatedAt: string;
  lastError: string | null;
};

export type BacklogTaskRow = {
  id: number;
  episodeId: number;
  subjectId: number;
  plannedDate: string;
  slot: number;
  locked: boolean;
  episode: EpisodeRow;
};

export type TodaySubject = DashboardSubjectSummary & { progressEpisodes: EpisodeRow[]; mainEpisodes?: EpisodeRow[] };

export type TodayBacklog = {
  recent: TodaySubject[];
  // Edited cards outside the recent list stay in place until Today is closed.
  active: TodaySubject[];
  completed: TodaySubject[];
};

export type BacklogData = {
  recent?: DashboardSubject[];
  today: string;
  todayTasks: BacklogTaskRow[];
  futureDays: Array<{ date: string; seasonalLoad: number; capacity: number; tasks: BacklogTaskRow[] }>;
  active: DashboardSubject[];
  held: DashboardSubject[];
  completed: DashboardSubject[];
  estimatedCompletionDate: string | null;
};

export type WishlistData = {
  items: Array<SubjectRow & {
    isCurrentSeason: boolean; isUpcoming: boolean; premiereUnknown?: boolean; airTime?: string; premiereSeason?: string
  }>;
  years: number[];
};

export type SeasonMatchInput = {
  seasonKey: string;
  matchKey: string;
  subjectId: number | null;
  previousSubjectId: number | null;
};

export type UpcomingSeasonItem = SeasonPreview & {
  matchKey?: string;
  manualMatch?: boolean;
  id: number | null;
  url: string;
  collectionType: BangumiCollectionType | null;
  action: 'add' | 'schedule' | null;
  actionLabel: string;
  autoWatch: boolean;
};

export type UpcomingSeasonData = {
  seasonKey: string;
  available: boolean;
  matching?: boolean;
  stale?: boolean;
  sourceUrl?: string;
  items: UpcomingSeasonItem[];
};

export type BangumiUser = {
  id: number;
  username: string;
  nickname: string;
};

export type BangumiSubjectCollection = {
  subject_id: number;
  subject_type?: number;
  type: number;
  ep_status: number;
  updated_at?: number | string;
  subject: {
    id: number;
    type?: number;
    name: string;
    name_cn?: string;
    date?: string | null;
    air_date?: string | null;
    eps?: number;
    images?: {
      common?: string;
      medium?: string;
      small?: string;
      grid?: string;
      large?: string;
    } | null;
  };
};

export type BangumiCollectionPage = {
  total: number;
  limit?: number;
  offset?: number;
  data: BangumiSubjectCollection[];
};

export type BangumiEpisodeCollection = {
  type: number;
  updated_at?: number;
  episode: {
    id: number;
    subject_id?: number;
    type: number;
    sort: number;
    ep?: number;
    name: string;
    name_cn?: string;
    airdate?: string;
  };
};

export type BangumiEpisodePage = {
  total?: number;
  limit?: number;
  offset?: number;
  data: BangumiEpisodeCollection[];
};

export type AnimeSearchSubject = {
  id: number;
  name: string;
  nameCn: string;
  airDate: string;
  airTime?: string;
  eps: number;
  image: string | null;
  url: string;
};

export type AnimeSearchResult = AnimeSearchSubject & {
  premiereSeason?: string;
  collectionType: BangumiCollectionType | null;
  watchAction: 'add' | 'start' | 'resume' | null;
  watchActionLabel: string;
  wishlistAction: 'add' | null;
  wishlistActionLabel: string;
};

export type BangumiCalendarSubject = {
  id: number;
  url?: string;
  type: number;
  name: string;
  name_cn?: string;
  air_date?: string;
  air_weekday?: number;
  rating?: {
    score?: number;
    total?: number;
  };
  rank?: number;
  images?: {
    common?: string;
    medium?: string;
    small?: string;
    grid?: string;
    large?: string;
  } | null;
  collection?: {
    doing?: number;
  };
};

export type BangumiCalendarDay = {
  weekday: {
    en: string;
    cn: string;
    ja: string;
    id: number;
  };
  items: BangumiCalendarSubject[];
};

export type CalendarSubject = {
  id: number;
  name: string;
  nameCn: string;
  url: string;
  airDate: string;
  firstAirDate?: string;
  airTime: string;
  airWeekday: number | null;
  image: string | null;
  ratingScore: number | null;
  rank: number | null;
  collectionDoing: number | null;
  scheduleSource?: BroadcastSource;
  baseScheduleSource?: BroadcastSource | null;
  isLocalOverride?: boolean;
  localDateShiftDays?: number;
};

export type CalendarDay = {
  weekday: BangumiCalendarDay['weekday'];
  items: CalendarSubject[];
};

export type BangumiClient = {
  getMe(): Promise<BangumiUser>;
  getCalendar(): Promise<CalendarDay[]>;
  getAnimeCollections(username: string, type: BangumiCollectionType, limit: number, offset: number): Promise<BangumiCollectionPage>;
  getAnimeSubject?(subjectId: number): Promise<AnimeSearchSubject>;
  getSubjectCollection?(subjectId: number): Promise<BangumiSubjectCollection | null>;
  getSubjectEpisodes(subjectId: number, limit?: number, offset?: number): Promise<BangumiEpisodePage>;
  getBroadcastCatalog?(): Promise<BroadcastCatalog>;
  getUpcomingSeasonCatalog?(seasonKey: string): Promise<UpcomingSeasonCatalog>;
  markEpisodesWatched(subjectId: number, episodeIds: number[]): Promise<void>;
  markEpisodesUnwatched(subjectId: number, episodeIds: number[]): Promise<void>;
  setSubjectCollectionType(subjectId: number, type: 2 | 3 | 4 | 5): Promise<void>;
  addSubjectToWatching(subjectId: number): Promise<void>;
  addSubjectToWishlist(subjectId: number): Promise<void>;
  searchAnimeSubjects(keyword: string): Promise<AnimeSearchSubject[]>;
};

export type SyncRepository = {
  listSubjectProgressEpisodes(subjectId: number): Promise<EpisodeRow[]>;
  recordSubjectWatchedAt(subjectId: number, watchedAt: string): Promise<void>;
  setSubjectLastWatchedAt(subjectId: number, watchedAt: string | null, expectedCurrent?: string): Promise<void>;
  upsertSubject(subject: SubjectWrite): Promise<void>;
  replaceSubjectEpisodes(subjectId: number, episodes: EpisodeRow[]): Promise<void>;
  getSetting(key: string): Promise<string | null>;
  setSetting(key: string, value: string): Promise<void>;
  listSubjectsByMode(mode: Exclude<PlannerMode, null>, types: BangumiCollectionType[]): Promise<DashboardSubject[]>;
  listBacklogTasks(fromDate: string, throughDate: string): Promise<BacklogTaskRow[]>;
  replaceBacklogTasks(input: {
    fromDate: string;
    throughDate: string;
    preserveLocked: boolean;
    tasks: Array<Omit<BacklogTaskRow, 'id' | 'episode'>>;
  }): Promise<void>;
  lockBacklogDate(date: string): Promise<void>;
  listSkippedBacklogDates(fromDate: string, throughDate: string): Promise<string[]>;
  listBacklogExclusions(fromDate: string, throughDate: string): Promise<Array<{ plannedDate: string; episodeId: number }>>;
  prunePlannerState(beforeDate: string): Promise<void>;
  listBroadcastOverrides(): Promise<BroadcastOverride[]>;
  listCollectionSnapshots(): Promise<CollectionSnapshot[]>;
  upsertCollectionSnapshot(snapshot: Omit<CollectionSnapshot, 'syncedAt'>): Promise<void>;
  invalidateCollectionSnapshot(subjectId: number): Promise<void>;
  deleteCollectionSnapshot(subjectId: number): Promise<void>;
  listSubjectsByCollection(types: BangumiCollectionType[]): Promise<DashboardSubject[]>;
  getSubject(subjectId: number): Promise<SubjectRow | null>;
  deleteSubject(subjectId: number): Promise<void>;
};

export type SyncResult = {
  subjectsSynced: number;
  episodesSynced: number;
  subjectsFailed?: number;
  retryPending?: boolean;
  failures?: Array<{ subjectId: number; subjectName: string; error: string }>;
  changedSubjectIds?: number[];
  mode?: SyncMode;
  durationMs?: number;
};

export type SyncProgress = {
  processedSubjects: number;
  totalSubjects: number;
};

export type SyncStatus = SyncProgress & {
  retryPending?: boolean;
  state: 'idle' | 'running' | 'error';
  startedAt: string | null;
  completedAt: string | null;
  error: string | null;
  result: SyncResult | null;
};

export type OAuthManager = {
  createAuthorizationUrl(): Promise<URL>;
  handleCallback(code: string, state: string): Promise<void>;
  getAccessToken(): Promise<string>;
  getAuthStatus(): Promise<AuthStatus>;
  setPersonalAccessToken?(accessToken: string): Promise<void>;
  invalidateAccessToken?(rejectedToken?: string): Promise<void>;
  maintainSession?(): Promise<void>;
};

export type DashboardService = {
  getDashboard(): Promise<DashboardData>;
  getSubjectEpisodes(subjectId: number): Promise<EpisodeRow[]>;
  getTodayBacklog(keep: number[]): Promise<TodayBacklog>;
  getBacklog(): Promise<BacklogData>;
  getHeldSubjects(): Promise<DashboardSubject[]>;
  getWishlist(query: string, year: number | null | 'unknown'): Promise<WishlistData>;
  getCalendar(): Promise<CalendarDay[]>;
  getUpcomingSeason(offset?: SeasonOffset): Promise<UpcomingSeasonData>;
  getAnimeSubject(subjectId: number): Promise<AnimeSearchSubject>;
  saveSeasonMatch(input: SeasonMatchInput): Promise<void>;
  saveBroadcastOverride(input: BroadcastOverrideInput): Promise<void>;
  deleteBroadcastOverride(subjectId: number): Promise<void>;
  syncNow(mode?: SyncMode): Promise<SyncResult>;
  startSync(mode?: SyncMode): SyncStatus;
  getSyncStatus(): SyncStatus;
  getSyncDiagnostics(): Promise<SyncDiagnostics>;
  retryOperation(id: number): Promise<void>;
  dismissFailedOperation(id: number): Promise<void>;
  subscribe(listener: (event: DashboardEvent) => void): () => void;
  markEpisodeWatched(episodeId: number): Promise<void>;
  markEpisodeUnwatched(episodeId: number): Promise<void>;
  markSubjectEpisodesWatchedThrough(subjectId: number, episodeId: number): Promise<number[]>;
  markSubjectEpisodesUnwatched(subjectId: number, episodeIds: number[]): Promise<void>;
  addSubjectToWatching(subjectId: number): Promise<SyncStatus>;
  addSubjectToWishlist(subjectId: number): Promise<SyncStatus>;
  addUpcomingToWishlist(subjectId: number): Promise<SyncStatus>;
  startSubject(subjectId: number): Promise<SyncStatus>;
  holdSubject(subjectId: number): Promise<void>;
  resumeHeldSubject(subjectId: number): Promise<void>;
  dropSubject(subjectId: number): Promise<void>;
  pauseBacklogSubject(subjectId: number): Promise<void>;
  resumeBacklogSubject(subjectId: number): Promise<void>;
  completeBacklogSubject(subjectId: number): Promise<void>;
  swapBacklogTask(episodeId: number): Promise<void>;
  skipBacklogToday(): Promise<void>;
  replanBacklogToday(): Promise<void>;
  searchAnimeSubjects(keyword: string): Promise<AnimeSearchResult[]>;
  dismissEpisode(episodeId: number): Promise<void>;
  snoozeEpisodeUntilTomorrow(episodeId: number): Promise<void>;
};

export type OAuthConfigInput = {
  clientId: string;
  clientSecret: string;
};

export type SettingsService = {
  saveOAuthConfig(input: OAuthConfigInput): Promise<void>;
};
