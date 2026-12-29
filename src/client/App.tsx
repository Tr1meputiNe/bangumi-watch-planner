import { useCallback, useEffect, useRef, useState } from 'react';
import { AnimeSearchPanel, useAnimeSearch } from './AnimeSearch.js';
import { BangumiLogin, ConnectionStatus, PersonalTokenForm, type PendingAuthAction } from './BangumiConnection.js';
import { MediaLibraryButton, MediaProvider } from './Media.js';
import { useViewData } from './useViewData.js';
import {
  CalendarCheck2,
  ChevronDown,
  CirclePause,
  HeartPlus,
  LibraryBig,
  Moon,
  MoreHorizontal,
  RadioTower,
  RefreshCw,
  Search,
  Sun,
  Telescope,
  TvMinimalPlay,
  X,
  type LucideIcon
} from 'lucide-react';
import {
  BuildMismatchError,
  dismissFailedOperation,
  getAuthStatus,
  getBacklog,
  getCalendar,
  getDashboard,
  getHeldSubjects,
  getSyncStatus,
  getTodayBacklog,
  retryOperation,
  saveOAuthConfig,
  savePersonalAccessToken,
  startSync,
  startFullSync
} from './api.js';
import type { AuthStatus, DashboardData, DashboardEvent, SyncDiagnostics, SyncStatus } from '../server/types.js';
import { formatDateTime } from '../shared/format.js';
import BacklogView from './views/BacklogView.js';
import CalendarView from './views/CalendarView.js';
import WatchingView from './views/WatchingView.js';
import HeldView from './views/HeldView.js';
import WishlistView from './views/WishlistView.js';
import UpcomingSeasonView from './views/UpcomingSeasonView.js';
import { commitWithMotion, MotionValue } from './motion.js';

type LoadState = {
  auth: AuthStatus | null;
  dashboard: DashboardData | null;
  error: string | null;
};

type ActiveView = 'today' | 'watching' | 'backlog' | 'held' | 'wishlist' | 'upcoming' | 'calendar';

const secondaryViewLabels: Partial<Record<ActiveView, string>> = {
  held: '搁置',
  wishlist: '想看',
  upcoming: '下季新番',
  calendar: '每日放送'
};

const emptyState: LoadState = { auth: null, dashboard: null, error: null };

function initialDarkMode() {
  try {
    const saved = window.localStorage.getItem('bwp.theme');
    if (saved === 'dark' || saved === 'light') return saved === 'dark';
  } catch {
    // Browsers can disable local storage.
  }
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
}

export default function App() {
  const [state, setState] = useState<LoadState>(emptyState);
  const [activeView, setActiveView] = useState<ActiveView>('today');
  const [dark, setDark] = useState(initialDarkMode);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchDialog = useRef<HTMLDialogElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const accountButton = useRef<HTMLButtonElement>(null);
  const connectionClose = useRef<HTMLButtonElement>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<PendingAuthAction | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [syncFailure, setSyncFailure] = useState<string | null>(null);
  const [dismissedLastError, setDismissedLastError] = useState<string | null>(null);
  const [resolvingOperationId, setResolvingOperationId] = useState<number | null>(null);
  const [connectionOpen, setConnectionOpen] = useState(false);
  const [collectionRefreshVersion, setCollectionRefreshVersion] = useState(0);
  const [subjectRefreshVersion, setSubjectRefreshVersion] = useState(0);
  const syncHandoffStarted = useRef(false);
  const activeViewRef = useRef<ActiveView>('today');
  const firstMoreTabRef = useRef<HTMLButtonElement>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const syncRequestVersion = useRef(0);
  const loadVersions = useRef({ auth: 0, dashboard: 0 });
  const [syncStarting, setSyncStarting] = useState(false);
  const syncStartingRef = useRef(false);
  const isPending = pendingAction !== null;
  const isSyncing = syncStatus?.state === 'running';
  const pendingWrites = state.dashboard?.syncDiagnostics?.pendingOperations ?? 0;
  const visibleSyncError = syncFailure || (syncStatus?.state === 'error' ? syncStatus.error : null) || state.dashboard?.lastError;
  const retryingCloud = !state.auth?.reauthorizationRequired && (syncFailure || syncStatus?.state === 'error'
    ? syncStatus?.retryPending && syncStatus.error === visibleSyncError
    : state.dashboard?.syncDiagnostics?.retryPending);

  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  }, [dark]);

  function toggleTheme() {
    setDark(!dark);
    try {
      window.localStorage.setItem('bwp.theme', dark ? 'light' : 'dark');
    } catch {
      // Theme changes still apply in the current window.
    }
  }

  useEffect(() => {
    if (!state.auth?.authenticated) return;
    const shortcut = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return;
      if (event.target instanceof Element && event.target.closest('input, select, textarea, [contenteditable], dialog')) return;
      if (document.querySelector('dialog[open], [aria-modal="true"]')) return;
      event.preventDefault();
      setMoreOpen(false);
      setSearchOpen(true);
    };
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, [state.auth?.authenticated]);

  useEffect(() => {
    const dialog = searchDialog.current;
    if (!searchOpen || !dialog) return;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.open = true;
    dialog.querySelector('input')?.focus();
  }, [searchOpen]);

  function closeSearch() {
    // The rest of the page cannot receive focus while a native modal is open.
    searchDialog.current?.close?.();
    setSearchOpen(false);
    searchButton.current?.focus();
  }

  useEffect(() => {
    if (connectionOpen) connectionClose.current?.focus();
  }, [connectionOpen]);

  function closeConnection() {
    setConnectionOpen(false);
    accountButton.current?.focus();
  }

  useEffect(() => {
    activeViewRef.current = activeView;
  }, [activeView]);

  useEffect(() => {
    if (moreOpen) firstMoreTabRef.current?.focus();
  }, [moreOpen]);

  useEffect(() => {
    if (!moreOpen) return;
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Element && !event.target.closest('.app-sidebar')) setMoreOpen(false);
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, [moreOpen]);

  const showError = useCallback((message: string) => {
    setState((current) => ({ ...current, error: message }));
  }, []);

  useEffect(() => {
    // The initial connection screen has no other way to retry.
    if (!state.auth || !state.error) return;
    const timer = window.setTimeout(() => {
      setState((current) => current.error === state.error ? { ...current, error: null } : current);
    }, 8_000);
    return () => window.clearTimeout(timer);
  }, [state.auth, state.error]);

  const acceptSyncStarted = useCallback((status: SyncStatus) => {
    syncRequestVersion.current += 1;
    setSyncFailure(null);
    setDismissedLastError(null);
    setSyncStatus(status);
  }, []);

  const load = useCallback(async () => {
    const version = ++loadVersions.current.auth;
    try {
      const auth = await getAuthStatus();
      if (version !== loadVersions.current.auth) return;
      if (!auth.authenticated) {
        commitWithMotion(() => {
          if (version === loadVersions.current.auth) setState({ auth, dashboard: null, error: null });
        });
        return;
      }
      const dashboardVersion = ++loadVersions.current.dashboard;
      const dashboard = await getDashboard();
      if (version !== loadVersions.current.auth || dashboardVersion !== loadVersions.current.dashboard) return;
      commitWithMotion(() => {
        if (version === loadVersions.current.auth && dashboardVersion === loadVersions.current.dashboard) {
          setState({ auth, dashboard, error: null });
        }
      });
    } catch (error) {
      if (version === loadVersions.current.auth) showError(error instanceof Error ? error.message : String(error));
    }
  }, [showError]);

  const loadDashboardOnly = useCallback(async () => {
    const version = ++loadVersions.current.dashboard;
    try {
      const dashboard = await getDashboard();
      if (version !== loadVersions.current.dashboard) return;
      commitWithMotion(() => {
        if (version === loadVersions.current.dashboard) setState((current) => ({ ...current, dashboard, error: null }));
      });
    } catch (error) {
      if (version === loadVersions.current.dashboard) showError(error instanceof Error ? error.message : String(error));
    }
  }, [showError]);

  const refreshConnection = useCallback(async () => {
    const version = ++loadVersions.current.auth;
    try {
      const auth = await getAuthStatus();
      if (version === loadVersions.current.auth) setState((current) => ({ ...current, auth }));
    } catch (error) {
      // Transient connection failures keep the cached view. Another build requires a fresh page.
      if (error instanceof BuildMismatchError && version === loadVersions.current.auth) {
        syncRequestVersion.current++;
        loadVersions.current.dashboard++;
        setState({ auth: null, dashboard: null, error: error.message });
      }
    }
  }, []);

  useEffect(() => {
    if (state.auth?.reauthorizationRequired) setConnectionOpen(true);
  }, [state.auth?.reauthorizationRequired]);

  const keptRecent = useRef<number[]>([]);
  const readToday = useCallback(() => getTodayBacklog(keptRecent.current), []);
  const signedIn = Boolean(state.auth?.authenticated);
  const [todayState, loadToday] = useViewData(readToday, signedIn && activeView === 'today', showError);
  const [backlogState, loadBacklog] = useViewData(getBacklog, signedIn && activeView === 'backlog', showError);
  const [calendarState, loadCalendar] = useViewData(getCalendar, activeView === 'calendar');
  const [heldState, loadHeld] = useViewData(getHeldSubjects, activeView === 'held', showError);

  const refreshBacklogAndDashboard = useCallback(async () => {
    const view = activeViewRef.current;
    const reads = [loadDashboardOnly()];
    if (view === 'today') reads.push(loadToday());
    if (view === 'backlog') reads.push(loadBacklog());
    await Promise.all(reads);
  }, [loadDashboardOnly, loadToday, loadBacklog]);

  const refreshHeldAndPlanning = useCallback(async () => {
    await Promise.all([loadHeld(), refreshBacklogAndDashboard()]);
  }, [loadHeld, refreshBacklogAndDashboard]);

  const refreshAfterWatching = useCallback(async () => {
    setSubjectRefreshVersion((version) => version + 1);
    const view = activeViewRef.current;
    if (view === 'calendar') await Promise.all([loadDashboardOnly(), loadCalendar()]);
    else if (view === 'held') await refreshHeldAndPlanning();
    else await refreshBacklogAndDashboard();
  }, [loadCalendar, loadDashboardOnly, refreshBacklogAndDashboard, refreshHeldAndPlanning]);

  const animeSearch = useAnimeSearch(acceptSyncStarted, refreshBacklogAndDashboard, showError);
  const refreshAnimeSearch = animeSearch.refresh;

  useEffect(() => {
    if (searchOpen && activeViewRef.current !== 'backlog') void refreshAnimeSearch();
  }, [searchOpen, refreshAnimeSearch]);

  const refreshSyncStatus = useCallback(() => {
    // A startup or reconnect read can still report idle before the manual POST is accepted.
    if (syncStartingRef.current) return;
    const requestVersion = ++syncRequestVersion.current;
    void getSyncStatus()
      .then((nextStatus) => {
        if (syncRequestVersion.current !== requestVersion) return;
        setSyncStatus(nextStatus);
        setSyncFailure(nextStatus.state === 'error' ? nextStatus.error ?? '同步失败，请稍后再试。' : null);
      })
      .catch((error) => {
        if (syncRequestVersion.current !== requestVersion) return;
        setSyncFailure(error instanceof Error ? error.message : String(error));
      });
  }, []);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (!state.auth?.authenticated || typeof window.EventSource !== 'function') return;
    let stopped = false;
    let retry: number | undefined;
    let delay = 1000;
    let events: EventSource;
    const onMessage = (message: MessageEvent<string>) => {
      let event: DashboardEvent;
      try {
        event = JSON.parse(message.data) as DashboardEvent;
      } catch {
        return;
      }
      if (event.type === 'error') {
        syncRequestVersion.current += 1;
        if (event.syncStatus) setSyncStatus(event.syncStatus);
        setSyncFailure(event.error ?? '后台同步失败，请稍后重试。');
        setSyncNotice(null);
        setDismissedLastError(null);
        void refreshConnection();
        return;
      }
      if (event.syncStatus) {
        syncRequestVersion.current += 1;
        setSyncStatus(event.syncStatus);
        setSyncFailure(null);
        setDismissedLastError(null);
        setSyncNotice(syncCompletionNotice(event.syncStatus.result));
        void refreshConnection();
      }
      refreshView(event);
    };

    function refreshView(event: DashboardEvent) {
      const view = activeViewRef.current;
      if ((view === 'backlog' || searchDialog.current) && (!event.scopes || event.scopes.includes('search'))) {
        void refreshAnimeSearch();
      }
      if ((event.syncStatus || !event.scopes) && view === 'calendar') void loadDashboardOnly();
      if (event.scopes?.length && !eventMatchesView(event, view)) return;
      setSubjectRefreshVersion((version) => version + 1);
      if (view === 'calendar') {
        void loadCalendar();
        return;
      }
      if (view === 'wishlist' || view === 'upcoming') {
        setCollectionRefreshVersion((version) => version + 1);
        void loadDashboardOnly();
        return;
      }
      if (view === 'today' || view === 'backlog') {
        if (event.scopes?.length && !event.scopes.includes('backlog')) void loadDashboardOnly();
        else void refreshBacklogAndDashboard();
      } else if (view === 'held') {
        void refreshHeldAndPlanning();
      } else {
        void loadDashboardOnly();
      }
    }

    function connect(reconnecting: boolean) {
      events = new EventSource('/api/events');
      events.onmessage = onMessage;
      events.onopen = () => {
        delay = 1000;
        if (reconnecting) {
          refreshSyncStatus();
          refreshView({ type: 'data', subjectIds: [] });
        }
      };
      events.onerror = () => {
        // A service restart rotates the local cookie. EventSource stops on HTTP 403.
        events.onerror = null;
        events.close();
        retry = window.setTimeout(async () => {
          await refreshConnection();
          if (!stopped) connect(true);
        }, delay);
        delay = Math.min(delay * 2, 30_000);
      };
    }
    connect(false);
    return () => {
      stopped = true;
      window.clearTimeout(retry);
      events.close();
    };
  }, [loadCalendar, loadDashboardOnly, refreshAnimeSearch, refreshBacklogAndDashboard, refreshHeldAndPlanning, refreshConnection, refreshSyncStatus, state.auth?.authenticated]);

  useEffect(() => {
    if (!state.auth?.authenticated || syncHandoffStarted.current) return;
    syncHandoffStarted.current = true;
    refreshSyncStatus();
  }, [refreshSyncStatus, state.auth?.authenticated]);

  useEffect(() => {
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
  }, [activeView]);

  useEffect(() => {
    if (!isSyncing) return;
    let polling = false;
    const interval = window.setInterval(() => {
      if (polling) return;
      polling = true;
      const requestVersion = syncRequestVersion.current;
      void getSyncStatus()
        .then(async (nextStatus) => {
          if (syncRequestVersion.current !== requestVersion) return;
          setSyncStatus(nextStatus);
          if (nextStatus.state === 'running') return;
          await refreshConnection();
          if (syncRequestVersion.current !== requestVersion) return;
          const syncError = nextStatus.state === 'error'
            ? nextStatus.error ?? '同步失败，请稍后再试。'
            : null;
          if (!syncError) {
            setSyncNotice(syncCompletionNotice(nextStatus.result));
          }
          setCollectionRefreshVersion((version) => version + 1);
          const view = activeViewRef.current;
          if (view === 'today' || view === 'backlog') await refreshBacklogAndDashboard();
          else if (view === 'held') await refreshHeldAndPlanning();
          else {
            await load();
            if (view === 'calendar') await loadCalendar();
          }
          if (view === 'backlog' || searchDialog.current) await refreshAnimeSearch();
          if (syncRequestVersion.current !== requestVersion) return;
          setSyncFailure(syncError);
          setDismissedLastError(null);
        })
        .catch((error) => {
          if (syncRequestVersion.current === requestVersion) setSyncFailure(error instanceof Error ? error.message : String(error));
        })
        .finally(() => {
          polling = false;
        });
    }, 1_000);
    return () => window.clearInterval(interval);
  }, [isSyncing, load, loadCalendar, refreshAnimeSearch, refreshBacklogAndDashboard, refreshHeldAndPlanning, refreshConnection]);

  async function runAction(name: PendingAuthAction, action: () => Promise<unknown>) {
    setPendingAction(name);
    try {
      await action();
      await load();
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setPendingAction(null);
    }
  }

  async function connectPersonalToken(accessToken: string) {
    if (isPending) return;
    await runAction('token', async () => {
      await savePersonalAccessToken(accessToken);
      closeConnection();
    });
  }

  async function startManualSync(full = false) {
    if (syncStartingRef.current || isSyncing) return;
    syncStartingRef.current = true;
    setSyncStarting(true);
    const requestVersion = ++syncRequestVersion.current;
    setSyncNotice(null);
    setSyncFailure(null);
    setDismissedLastError(null);
    setState((current) => ({ ...current, error: null }));
    try {
      const status = await (full ? startFullSync() : startSync());
      if (syncRequestVersion.current === requestVersion) setSyncStatus(status);
    } catch (error) {
      setSyncFailure(error instanceof Error ? error.message : String(error));
    } finally {
      syncStartingRef.current = false;
      setSyncStarting(false);
    }
  }

  async function resolveFailedOperation(operationId: number, action: (id: number) => Promise<void>) {
    if (resolvingOperationId !== null) return;
    setResolvingOperationId(operationId);
    try {
      await action(operationId);
      await loadDashboardOnly();
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setResolvingOperationId(null);
    }
  }

  if (!state.auth || (!state.auth.authenticated && !state.auth.canManageAccount)) {
    return <ConnectionStatus error={state.error} waitingForManager={Boolean(state.auth)} onRetry={load} />;
  }

  if (!state.auth.authenticated) {
    return (
      <BangumiLogin
        auth={state.auth}
        error={state.error}
        disabled={isPending}
        pendingAction={pendingAction}
        onSaveOAuth={(clientId, clientSecret) => runAction('oauth', () => saveOAuthConfig(clientId, clientSecret))}
        onSaveToken={connectPersonalToken}
      />
    );
  }

  const pendingEpisodes = state.dashboard?.pendingEpisodes ?? [];
  const subjects = state.dashboard?.subjects ?? [];
  const accountLabel = state.auth.nickname || state.auth.username || 'Bangumi';
  const syncTime = formatDateTime(state.dashboard?.lastSyncAt ?? state.auth?.lastSyncAt ?? null);
  const secondaryViewLabel = secondaryViewLabels[activeView];

  function selectView(view: ActiveView) {
    if (activeView !== view) {
      if (view === 'calendar' && calendarState.data) void loadCalendar();
      if (view === 'held' && heldState.data) void loadHeld();
      keptRecent.current = [];
      if (view === 'today' && todayState.data) void loadToday();
      if (view === 'backlog' && backlogState.data) void loadBacklog();
      if (view === 'backlog') void refreshAnimeSearch();
      if (view === 'watching' || view === 'today' || view === 'backlog') void loadDashboardOnly();
    }
    activeViewRef.current = view;
    setActiveView(view);
    if (moreOpen && secondaryViewLabels[view]) moreButtonRef.current?.focus();
    setMoreOpen(false);
  }

  const syncLabel = isSyncing
    ? syncStatus.totalSubjects > 0
      ? `同步中 ${syncStatus.processedSubjects}/${syncStatus.totalSubjects}`
      : '同步中'
    : syncStarting ? '正在连接' : '立即同步';

  return (
    <MediaProvider onWatched={refreshAfterWatching}>
    <main className="app-shell hallmark-workbench layout-refresh">
      <header className="topbar">
        <button type="button" className="brand-lockup" aria-label="返回今日" onClick={() => selectView('today')}>
          <img className="brand-mark" src="/planner.svg" alt="" width="44" height="44" />
        </button>
        <button ref={searchButton} type="button" className="search-trigger" aria-label="搜索番剧" aria-keyshortcuts="/" aria-haspopup="dialog" onClick={() => setSearchOpen(true)}>
          <Search size={18} aria-hidden="true" /><span>搜索番剧</span><kbd>/</kbd>
        </button>
        <div className="topbar-actions">
          <button type="button" className="theme-trigger" aria-label="切换明暗主题" title={dark ? '使用浅色主题' : '使用深色主题'} aria-pressed={dark} onClick={toggleTheme}>
            {dark ? <Sun size={20} aria-hidden="true" /> : <Moon size={20} aria-hidden="true" />}
          </button>
          <button type="button" className="sync-trigger" onClick={() => void startManualSync()} disabled={isSyncing || syncStarting}
            aria-busy={isSyncing || syncStarting} aria-label={syncLabel} title={`${syncLabel} · 上次同步 ${syncTime}`}>
            {!isSyncing && !syncStarting && <RefreshCw size={16} aria-hidden="true" />}<span>{syncLabel}</span>
          </button>
          <button ref={accountButton} className="account-connection" type="button" aria-label="Bangumi 连接设置" title={accountLabel}
            aria-expanded={connectionOpen} aria-controls="bangumi-connection" onClick={() => setConnectionOpen((open) => !open)}>
            <span>{Array.from(accountLabel.trim())[0]?.toUpperCase() || 'B'}</span>
          </button>
        </div>
      </header>
      {searchOpen ? (
        <dialog className="planner-search" ref={searchDialog} aria-label="搜索番剧"
          onCancel={(event) => { event.preventDefault(); closeSearch(); }}
          onClick={(event) => { if (event.target === event.currentTarget) closeSearch(); }}>
          <div className="planner-search-body">
            <button type="button" aria-label="关闭搜索" className="notice-close" onClick={closeSearch}><X size={18} /></button>
            <AnimeSearchPanel disabled={isPending} model={animeSearch} />
          </div>
        </dialog>
      ) : null}
      <aside className="app-sidebar" aria-label="应用导航" onKeyDown={(event) => {
        if (event.key === 'Escape' && moreOpen) {
          setMoreOpen(false);
          moreButtonRef.current?.focus();
        }
      }}>
        <div className={`page-tabs${moreOpen ? ' more-open' : ''}`} role="tablist" aria-label="视图">
          <Tab icon={CalendarCheck2} active={activeView === 'today'} onClick={() => selectView('today')}>今日</Tab>
          <Tab icon={TvMinimalPlay} active={activeView === 'watching'} onClick={() => selectView('watching')}>追番</Tab>
          <Tab icon={LibraryBig} active={activeView === 'backlog'} onClick={() => selectView('backlog')}>补番</Tab>
          <Tab buttonRef={firstMoreTabRef} icon={CirclePause} active={activeView === 'held'} onClick={() => selectView('held')}>搁置</Tab>
          <Tab icon={HeartPlus} active={activeView === 'wishlist'} onClick={() => selectView('wishlist')}>想看</Tab>
          <Tab icon={Telescope} active={activeView === 'upcoming'} onClick={() => selectView('upcoming')}>下季新番</Tab>
          <Tab icon={RadioTower} active={activeView === 'calendar'} onClick={() => selectView('calendar')}>每日放送</Tab>
        </div>
        <button ref={moreButtonRef} className="mobile-more" type="button" aria-expanded={moreOpen} aria-current={secondaryViewLabel ? 'page' : undefined} aria-label="更多页面" onClick={() => setMoreOpen(!moreOpen)}><MoreHorizontal aria-hidden="true" /><span>{secondaryViewLabel ?? '更多'}</span></button>

        <footer className="app-footer">
          <MediaLibraryButton onClick={() => setMoreOpen(false)} />
        </footer>
      </aside>

      <div className="app-content">
        {state.error ? <div className="notice error notice-dismissible" role="alert">
          <span>{state.error}</span>
          <button type="button" className="notice-close" aria-label="关闭错误提示" title="关闭错误提示" onClick={() => setState((current) => ({ ...current, error: null }))}><X size={16} /></button>
        </div> : null}
        {retryingCloud
          ? <div className="notice" role="status" title={visibleSyncError ?? undefined}>
            {pendingWrites > 0 ? `${pendingWrites} 项操作已保存到本机。` : '可继续记录观看进度。'}Bangumi 暂时无法同步，后台会自动重试。
          </div>
          : pendingWrites > 0
          ? <div className="notice" role="status">{pendingWrites} 项操作已保存到本机，等待同步到 Bangumi。无需重复操作。</div>
          : syncNotice ? <div className="notice" role="status">{syncNotice}</div> : null}
        {connectionOpen ? <section id="bangumi-connection" className="panel connection-panel" aria-label="Bangumi 连接"
          onKeyDown={(event) => { if (event.key === 'Escape') closeConnection(); }}>
          <div className="panel-title compact"><h2>Bangumi 连接</h2><button ref={connectionClose} type="button" className="notice-close" aria-label="关闭连接设置" onClick={closeConnection}><X size={16} /></button></div>
          <div className="connection-stats">
            <strong>{accountLabel}</strong>
            <span><MotionValue value={subjects.length}>{subjects.length} 部追番</MotionValue></span>
            {activeView !== 'today' && <span><MotionValue value={pendingEpisodes.length}>{pendingEpisodes.length} 集新番待看</MotionValue></span>}
            <span>上次同步 <time dateTime={state.dashboard?.lastSyncAt ?? state.auth.lastSyncAt ?? undefined}>{syncTime}</time></span>
          </div>
          {state.auth.canManageAccount ? <>
            <p>{state.auth.reauthorizationRequired ? '授权需要更新。在此重新连接即可，无需远程桌面。' : state.auth.authMode === 'personal' ? '个人令牌到期后，可在此更换。' : 'OAuth 由后台自动续期，也可在此改用个人令牌。'}</p>
            <PersonalTokenForm disabled={isPending} pending={pendingAction === 'token'} onSave={connectPersonalToken} />
          </> : <p>{state.auth.reauthorizationRequired ? '授权需要更新，请在管理设备上重新连接。' : '如需更换账户，请在管理设备上操作。'}</p>}
        </section> : null}
        {!retryingCloud && visibleSyncError && visibleSyncError !== dismissedLastError ? <div className="notice warning notice-dismissible" role="alert">
          <span>同步错误：{visibleSyncError}</span>
          <button type="button" className="notice-close" aria-label="关闭同步错误" title="关闭同步错误" onClick={() => setDismissedLastError(visibleSyncError)}><X size={16} /></button>
        </div> : null}
        <div key={activeView} className="view-motion" data-view={activeView}>
          {activeView === 'today' ? (
            state.dashboard ? (
              <WatchingView
                mode="today"
                dashboard={state.dashboard}
                backlog={todayState.data}
                backlogError={todayState.error}
                onRetryBacklog={loadToday}
                onKeepRecent={ids => { keptRecent.current = ids; }}
                disabled={isPending}
                refreshVersion={subjectRefreshVersion}
                onChanged={refreshBacklogAndDashboard}
                onError={showError}
                onOpenBacklog={() => selectView('backlog')}
              />
            ) : <div className="empty">正在加载今日安排。</div>
          ) : null}

          {activeView === 'watching' ? (
            <>
              {state.dashboard ? (
                <WatchingView
                  mode="watching"
                  dashboard={state.dashboard}
                  disabled={isPending}
                  refreshVersion={subjectRefreshVersion}
                  onChanged={refreshBacklogAndDashboard}
                  onError={showError}
                />
              ) : <div className="empty">正在加载追番。</div>}
              <SettingsPanel
                auth={state.auth}
                diagnostics={state.dashboard?.syncDiagnostics}
                disabled={isSyncing || syncStarting}
                onFullSync={() => startManualSync(true)}
              />
            </>
          ) : null}

          {activeView === 'backlog' ? (
            <>
              {backlogState.data && backlogState.error ? (
                <div className="notice error retryable" role="alert">
                  <span>刷新失败，正在显示上次的片库：{backlogState.error}</span>
                  <button type="button" className="secondary" disabled={backlogState.loading} onClick={() => void loadBacklog()}>重试</button>
                </div>
              ) : null}
              {backlogState.data ? (
                <BacklogView
                  data={backlogState.data}
                  disabled={isPending}
                  onChanged={refreshBacklogAndDashboard}
                  onError={showError}
                />
              ) : (
                <div className={backlogState.error ? 'empty retryable' : 'empty'}>
                  <span>{backlogState.error || '正在加载补番片库。'}</span>
                  {backlogState.error ? <button type="button" className="secondary" onClick={() => void loadBacklog()}>重试补番片库</button> : null}
                </div>
              )}
              <details className="add-anime-details" open>
                <summary>添加动画 <span>搜索 Bangumi 全站</span><ChevronDown size={16} aria-hidden="true" /></summary>
                {!searchOpen && <AnimeSearchPanel disabled={isPending} model={animeSearch} />}
              </details>
            </>
          ) : null}

          {activeView === 'wishlist' ? (
            <WishlistView
              disabled={isPending}
              refreshVersion={collectionRefreshVersion}
              onSyncStarted={acceptSyncStarted}
              onError={showError}
            />
          ) : null}
          {activeView === 'upcoming' ? (
            <UpcomingSeasonView
              disabled={isPending}
              refreshVersion={collectionRefreshVersion}
              onSyncStarted={acceptSyncStarted}
              onError={showError}
            />
          ) : null}
          {activeView === 'held' ? (
            heldState.data ? (
              <HeldView
                subjects={heldState.data}
                disabled={isPending || heldState.loading}
                onChanged={refreshHeldAndPlanning}
                onError={showError}
              />
            ) : (
              <div className={heldState.error ? 'empty retryable' : 'empty'}>
                <span>{heldState.error || '正在加载搁置动画。'}</span>
                {heldState.error ? <button type="button" className="secondary" onClick={() => void loadHeld()}>重试搁置列表</button> : null}
              </div>
            )
          ) : null}
          {activeView === 'calendar' ? (
            <CalendarView state={{ days: calendarState.data, loading: calendarState.loading, error: calendarState.error }} onRetry={loadCalendar} onError={showError} />
          ) : null}
        </div>

        {state.dashboard?.syncDiagnostics?.failedOperations.length ? (
          <details className="notice error operation-failures">
            <summary><strong>{state.dashboard.syncDiagnostics.failedOperations.length} 项操作失败</strong><span>查看并处理 <ChevronDown size={16} aria-hidden="true" /></span></summary>
            <div className="operation-failures-list">
              {state.dashboard.syncDiagnostics.failedOperations.map((operation) => (
                <div className="operation-failure" key={operation.id}>
                  <div><strong>操作 #{operation.id} 失败</strong><p>{operation.error}</p></div>
                  <div className="operation-failure-actions">
                    <button type="button" className="secondary" disabled={resolvingOperationId !== null} aria-busy={resolvingOperationId === operation.id} onClick={() => void resolveFailedOperation(operation.id, retryOperation)}>重试</button>
                    <button type="button" className="secondary" disabled={resolvingOperationId !== null} onClick={() => void resolveFailedOperation(operation.id, dismissFailedOperation)}>忽略记录</button>
                  </div>
                </div>
              ))}
            </div>
          </details>
        ) : null}

      </div>
    </main>
    </MediaProvider>
  );
}

function Tab({ buttonRef, icon: Icon, active, onClick, children }: {
  buttonRef?: React.Ref<HTMLButtonElement>;
  icon: LucideIcon;
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button ref={buttonRef} type="button" role="tab" aria-selected={active} onClick={onClick}>
      <span className="tab-mark" aria-hidden="true"><Icon /></span>
      <span className="tab-label">{children}</span>
    </button>
  );
}

function SettingsPanel({ auth, diagnostics, disabled, onFullSync }: {
  auth: AuthStatus;
  diagnostics?: SyncDiagnostics;
  disabled: boolean;
  onFullSync(): Promise<void>;
}) {
  const platform = auth.runtimePlatform ?? 'macOS';
  const backgroundDescription = platform === 'Windows'
    ? '每日 20:00；安装 Windows 启动项后，关闭浏览器也会继续提醒。'
    : platform === 'macOS'
      ? '每日 20:00；安装 LaunchAgent 后，关闭浏览器也会继续提醒。'
      : '每日 20:00；需要由系统服务保持应用运行。';

  return (
    <section className="panel settings-panel" aria-label="设置">
      <div className="panel-title compact">
        <div><h2>设置</h2></div>
        <strong>{auth?.authenticated ? auth.username : '未连接'}</strong>
      </div>

      <div className="settings-row">
        <div>
          <strong>Bangumi</strong>
          <p>{`已连接 ${auth.nickname || auth.username}`}</p>
        </div>
        <span className="status-pill">已连接</span>
      </div>

      <div className="settings-row"><div><strong>后台提醒</strong><p>{backgroundDescription}</p></div><span className="status-pill">{auth?.launchAgentInstalled ? '已启用' : '未启用'}</span></div>
      <div className="settings-row"><div><strong>通知</strong><p>同一天一次汇总；已忽略集数不再提醒。</p></div><span className="status-pill">{auth?.notificationsEnabled === false ? '已关闭' : '已开启'}</span></div>
      <div className="settings-row">
        <div><strong>增量同步</strong><p>{formatSyncDiagnostic(diagnostics?.incremental)}</p></div>
        <span className="status-pill">{diagnostics?.pendingOperations ?? 0} 项待处理</span>
      </div>
      <div className="settings-row">
        <div><strong>完整校准</strong><p>{formatSyncDiagnostic(diagnostics?.full)}</p></div>
        <button type="button" className="secondary" disabled={disabled} onClick={() => void onFullSync()}>立即校准</button>
      </div>
    </section>
  );
}

function syncCompletionNotice(result: SyncStatus['result']): string | null {
  if (result?.subjectsFailed || result?.changedSubjectIds?.length === 0) return null;
  return result ? `同步完成：${result.subjectsSynced} 部番剧，${result.episodesSynced} 集分集` : '同步完成';
}

function formatSyncDiagnostic(diagnostic: SyncDiagnostics['incremental'] | undefined): string {
  if (!diagnostic) return '尚未运行';
  const duration = diagnostic.durationMs < 1_000
    ? `${diagnostic.durationMs} ms`
    : `${(diagnostic.durationMs / 1_000).toFixed(1)} 秒`;
  return `${formatDateTime(diagnostic.completedAt)} · ${duration} · ${diagnostic.changedSubjects} 部变化${diagnostic.failedSubjects ? ` · ${diagnostic.failedSubjects} 部失败` : ''}`;
}

function eventMatchesView(event: DashboardEvent, view: ActiveView): boolean {
  const scopes = new Set(event.scopes);
  if (view === 'calendar') return scopes.has('calendar');
  if (view === 'today') return scopes.has('dashboard') || scopes.has('backlog');
  if (view === 'watching') return scopes.has('dashboard');
  if (view === 'backlog') return scopes.has('backlog') || scopes.has('search');
  if (view === 'held') return scopes.has('held') || scopes.has('backlog');
  return scopes.has('wishlist');
}
