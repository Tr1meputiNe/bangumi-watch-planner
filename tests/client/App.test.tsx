// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import App from '../../src/client/App.js';
import type { AnimeSearchResult, BangumiCollectionType } from '../../src/server/types.js';

afterEach(() => {
  Reflect.deleteProperty(document, 'startViewTransition');
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const dashboard = {
  pendingEpisodes: [
    {
      id: 11,
      subjectId: 1,
      subjectName: 'テスト番組',
      subjectNameCn: '测试番剧',
      subjectUrl: 'https://bgm.tv/subject/1',
      episodeType: 0,
      sort: 1,
      ep: 1,
      name: 'first',
      nameCn: '第一集',
      airdate: '2026-07-08',
      airTime: '22:30',
      collectionType: 0,
      dismissedAt: null,
      snoozedUntil: null
    }
  ],
  subjects: [
    {
      id: 1,
      name: 'テスト番組',
      nameCn: '测试番剧',
      eps: 12,
      epStatus: 1,
      unwatchedMainEpisodeCount: 1,
      mainEpisodes: [
        {
          id: 10,
          subjectId: 1,
          subjectName: 'テスト番組',
          subjectNameCn: '测试番剧',
          subjectUrl: 'https://bgm.tv/subject/1',
          episodeType: 0,
          sort: 1,
          ep: 1,
          name: 'first',
          nameCn: '第一集',
          airdate: '2026-07-08',
          airTime: '22:30',
          collectionType: 2,
          dismissedAt: null,
          snoozedUntil: null
        },
        {
          id: 12,
          subjectId: 1,
          subjectName: 'テスト番組',
          subjectNameCn: '测试番剧',
          subjectUrl: 'https://bgm.tv/subject/1',
          episodeType: 0,
          sort: 2,
          ep: 2,
          name: 'second',
          nameCn: '第二集',
          airdate: '2026-07-09',
          airTime: '23:00',
          collectionType: 0,
          dismissedAt: null,
          snoozedUntil: null
        }
      ],
      unwatchedMainEpisodes: [
        {
          id: 11,
          subjectId: 1,
          subjectName: 'テスト番組',
          subjectNameCn: '测试番剧',
          subjectUrl: 'https://bgm.tv/subject/1',
          episodeType: 0,
          sort: 1,
          ep: 1,
          name: 'first',
          nameCn: '第一集',
          airdate: '2026-07-08',
          airTime: '22:30',
          collectionType: 0,
          dismissedAt: null,
          snoozedUntil: null
        }
      ],
      image: 'cover.jpg',
      url: 'https://bgm.tv/subject/1',
      nextEpisode: {
        id: 11,
        subjectId: 1,
        subjectName: 'テスト番組',
        subjectNameCn: '测试番剧',
        subjectUrl: 'https://bgm.tv/subject/1',
        episodeType: 0,
        sort: 1,
        ep: 1,
        name: 'first',
        nameCn: '第一集',
        airdate: '2026-07-08',
        airTime: '22:30',
        collectionType: 0,
        dismissedAt: null,
        snoozedUntil: null
      }
    }
  ],
  lastSyncAt: '2026-07-08T20:00:00+08:00',
  lastError: null
};

const emptyBacklog = {
  today: '2026-07-30',
  todayTasks: [],
  futureDays: [],
  active: [],
  held: [],
  completed: [],
  estimatedCompletionDate: null
};

function searchResult(
  id: number,
  collectionType: BangumiCollectionType | null,
  watchAction: AnimeSearchResult['watchAction'],
  watchActionLabel: string,
  airDate = '2024-01-01'
): AnimeSearchResult {
  const wishlistLabels: Record<BangumiCollectionType, string> = {
    1: '已在想看',
    2: '已看过',
    3: '已在看',
    4: '已搁置',
    5: '已抛弃'
  };
  return {
    id,
    name: `Test Anime ${id}`,
    nameCn: `测试动画 ${id}`,
    airDate,
    eps: 12,
    image: null,
    url: `https://bgm.tv/subject/${id}`,
    collectionType,
    watchAction,
    watchActionLabel,
    wishlistAction: collectionType === null ? 'add' : null,
    wishlistActionLabel: collectionType === null ? '加入想看' : wishlistLabels[collectionType]
  };
}

function runningSyncStatus() {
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

function completedSyncStatus(subjectsSynced = 1, episodesSynced = 12) {
  return {
    ...runningSyncStatus(),
    state: 'idle',
    completedAt: '2026-07-30T12:00:05.000Z',
    processedSubjects: subjectsSynced,
    totalSubjects: subjectsSynced,
    result: { subjectsSynced, episodesSynced }
  };
}

describe('App', () => {
  it.each(['/api/auth/status', '/api/dashboard'])('keeps startup retry available after %s fails', async (failedPath) => {
    vi.useFakeTimers();
    let offline = true;
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (offline && path === failedPath) return Response.json({ error: '暂时离线' }, { status: 503 });
      if (path === '/api/auth/status') return Response.json({ authenticated: true, username: 'sai' });
      if (path === '/api/dashboard') return Response.json(dashboard);
      if (path === '/api/backlog') return Response.json(emptyBacklog);
      if (path === '/api/sync/status') return Response.json(completedSyncStatus());
      throw new Error(`Unexpected request ${path}`);
    }));

    await act(async () => { render(<App />); });
    expect(screen.getByText('暂时离线')).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    offline = false;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试' })); });
    expect(screen.getByLabelText('今日追番')).toBeInTheDocument();
  });

  it('refreshes cached search results when returning to backlog', async () => {
    let changed = false;
    let searchRequests = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === '/api/auth/status') return Response.json({ authenticated: true, username: 'sai', nickname: 'Sai', lastSyncAt: null });
      if (url === '/api/dashboard') return Response.json(dashboard);
      if (url === '/api/backlog') return Response.json(emptyBacklog);
      if (url === '/api/calendar') return Response.json([]);
      if (url === '/api/sync/status') return Response.json(completedSyncStatus());
      if (url.startsWith('/api/search/anime?')) {
        searchRequests += 1;
        return Response.json({ results: [changed ? searchResult(501, null, 'add', '加入补番') : searchResult(501, 3, null, '已在看')] });
      }
      throw new Error(`Unexpected request ${url}`);
    }));
    render(<App />);
    await userEvent.click(await screen.findByRole('tab', { name: '补番' }));
    await userEvent.type(screen.getByPlaceholderText('番名、中文名或原名'), 'test');
    await userEvent.click(screen.getByRole('button', { name: '搜索' }));
    expect(await screen.findAllByRole('button', { name: '已在看' })).toHaveLength(2);
    await userEvent.click(screen.getByRole('tab', { name: '每日放送' }));
    changed = true;
    await userEvent.click(screen.getByRole('tab', { name: '补番' }));
    expect(await screen.findByRole('button', { name: '加入补番' })).toBeEnabled();
    expect(searchRequests).toBe(2);
  });

  it('refreshes both expanded episode grids for batched subject events', async () => {
    class FakeEventSource {
      static instance: FakeEventSource;
      onmessage: ((event: MessageEvent<string>) => void) | null = null;
      constructor() { FakeEventSource.instance = this; }
      close() {}
      emit(id: number) { this.onmessage?.({ data: JSON.stringify({ type: 'data', subjectIds: [id], scopes: ['dashboard'] }) } as MessageEvent<string>); }
    }
    vi.stubGlobal('EventSource', FakeEventSource);
    const requests = new Map<number, number>();
    const other = { ...dashboard.subjects[0], id: 2, nameCn: '另一部动画', mainEpisodes: dashboard.subjects[0].mainEpisodes.map(e => ({ ...e, id: e.id + 100, subjectId: 2 })) };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === '/api/auth/status') return Response.json({ authenticated: true, username: 'sai', nickname: 'Sai', lastSyncAt: null });
      if (url === '/api/dashboard') return Response.json({ ...dashboard, subjects: [...dashboard.subjects, other] });
      if (url === '/api/backlog') return Response.json(emptyBacklog);
      if (url === '/api/sync/status') return Response.json(completedSyncStatus());
      const match = url.match(/^\/api\/subjects\/(\d+)\/episodes$/);
      if (match) {
        const id = Number(match[1]); requests.set(id, (requests.get(id) ?? 0) + 1);
        return Response.json({ episodes: id === 1 ? dashboard.subjects[0].mainEpisodes : other.mainEpisodes });
      }
      throw new Error(`Unexpected request ${url}`);
    }));
    render(<App />);
    await userEvent.click(await screen.findByRole('tab', { name: '追番' }));
    await userEvent.click(screen.getByRole('button', { name: '查看测试番剧集数' }));
    await userEvent.click(screen.getByRole('button', { name: '查看另一部动画集数' }));
    await waitFor(() => expect(requests.get(2)).toBe(1));
    await act(async () => { FakeEventSource.instance.emit(1); FakeEventSource.instance.emit(2); });
    await waitFor(() => { expect(requests.get(1)).toBe(2); expect(requests.get(2)).toBe(2); });
  });

  it.each([false, true])('does not let an older SSE response overwrite newer progress (delayed transition: %s)', async deferred => {
    class FakeEventSource {
      static instance: FakeEventSource;
      onmessage: ((event: MessageEvent<string>) => void) | null = null;
      constructor() { FakeEventSource.instance = this; }
      close() {}
      emit() { this.onmessage?.({ data: JSON.stringify({ type: 'data', subjectIds: [1], scopes: ['dashboard'] }) } as MessageEvent<string>); }
    }
    vi.stubGlobal('EventSource', FakeEventSource);
    const pending: Array<(response: Response) => void> = [];
    let requests = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === '/api/auth/status') return Response.json({ authenticated: true, username: 'sai', nickname: 'Sai', lastSyncAt: null });
      if (url === '/api/dashboard') {
        if (++requests === 1) return Response.json(dashboard);
        return new Promise<Response>((resolve) => pending.push(resolve));
      }
      if (url === '/api/backlog') return Response.json(emptyBacklog);
      if (url === '/api/sync/status') return Response.json(completedSyncStatus());
      throw new Error(`Unexpected request ${url}`);
    }));
    render(<App />);
    await screen.findByText('第一集');
    await waitFor(() => expect(FakeEventSource.instance?.onmessage).toBeTypeOf('function'));
    const transitions: Array<() => void> = [];
    if (deferred) Object.defineProperty(document, 'startViewTransition', {
      configurable: true, value: (update: () => void) => { transitions.push(update); }
    });
    await act(async () => { FakeEventSource.instance.emit(); });
    if (deferred) await act(async () => pending[0](Response.json(dashboard)));
    Reflect.deleteProperty(document, 'startViewTransition');
    await act(async () => { FakeEventSource.instance.emit(); });
    expect(pending).toHaveLength(2);
    await act(async () => pending[1](Response.json({ ...dashboard, pendingEpisodes: [] })));
    expect(screen.queryByText('第一集')).not.toBeInTheDocument();
    if (deferred) act(() => { for (const update of transitions) update(); });
    else await act(async () => pending[0](Response.json(dashboard)));
    expect(screen.queryByText('第一集')).not.toBeInTheDocument();
  });

  it('refreshes a previously visited calendar after changes on other pages', async () => {
    let calendarRequests = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === '/api/auth/status') return Response.json({ authenticated: true, username: 'sai', nickname: 'Sai', lastSyncAt: null });
      if (url === '/api/dashboard') return Response.json(dashboard);
      if (url === '/api/backlog') return Response.json(emptyBacklog);
      if (url === '/api/calendar') { calendarRequests += 1; return Response.json([]); }
      if (url === '/api/sync/status') return Response.json(completedSyncStatus());
      throw new Error(`Unexpected request ${url}`);
    }));
    render(<App />);
    await userEvent.click(await screen.findByRole('tab', { name: '每日放送' }));
    await screen.findByText('暂无每日放送数据。');
    await userEvent.click(screen.getByRole('tab', { name: '今日' }));
    await userEvent.click(screen.getByRole('tab', { name: '每日放送' }));
    await waitFor(() => expect(calendarRequests).toBe(2));
  });

  it('gives an explicit empty result after a successful anime search', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === '/api/auth/status') return Response.json({ authenticated: true, username: 'sai', nickname: 'Sai', lastSyncAt: null });
      if (url === '/api/dashboard') return Response.json(dashboard);
      if (url === '/api/backlog') return Response.json(emptyBacklog);
      if (url === '/api/sync/status') return Response.json(completedSyncStatus());
      if (url.startsWith('/api/search/anime?')) return Response.json({ results: [] });
      throw new Error(`Unexpected request ${url}`);
    }));
    render(<App />);
    await userEvent.click(await screen.findByRole('tab', { name: '补番' }));
    await userEvent.type(screen.getByPlaceholderText('番名、中文名或原名'), '不存在的动画');
    await userEvent.click(screen.getByRole('button', { name: '搜索' }));
    expect(await screen.findByText(/没有找到.*不存在的动画/)).toBeInTheDocument();
  });

  it('prevents actions on old search results until the new transition commits', async () => {
    const write = vi.fn(() => Response.json(runningSyncStatus()));
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return write();
      if (url === '/api/auth/status') return Response.json({ authenticated: true, username: 'sai' });
      if (url === '/api/dashboard') return Response.json(dashboard);
      if (url === '/api/backlog') return Response.json(emptyBacklog);
      if (url === '/api/sync/status') return Response.json(completedSyncStatus());
      if (url === '/api/search/anime?q=A') return Response.json({ results: [searchResult(501, null, 'add', '加入补番')] });
      if (url === '/api/search/anime?q=B') return Response.json({ results: [searchResult(502, null, 'add', '加入补番')] });
      throw new Error(`Unexpected request ${url}`);
    }));
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: '搜索番剧' }));
    const input = screen.getByLabelText('搜索动画');
    await userEvent.type(input, 'A{Enter}');
    const oldAction = await screen.findByRole('button', { name: '加入补番' });
    let finish!: () => void;
    Object.defineProperty(document, 'startViewTransition', {
      configurable: true, value: (update: () => void) => { finish = update; }
    });
    await userEvent.clear(input);
    await userEvent.type(input, 'B{Enter}');
    expect(finish).toBeTypeOf('function');
    await userEvent.click(oldAction);
    act(finish);
    expect(write).not.toHaveBeenCalled();
    expect(screen.getByText('测试动画 502', { selector: 'strong' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '加入补番' })).toBeEnabled();
  });

  it('merges search updates received while a resume is in flight and restores rejected actions', async () => {
    let emit!: () => void;
    vi.stubGlobal('EventSource', class {
      onmessage?: (event: MessageEvent<string>) => void;
      constructor() {
        emit = () => this.onmessage?.(new MessageEvent('message', {
          data: JSON.stringify({ type: 'data', subjectIds: [455], scopes: ['search'] })
        }));
      }
      close() {}
    });
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    const search = vi.fn(() => Response.json({ results: [searchResult(455, 4, 'resume', '恢复补番')] }));
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/auth/status') return Response.json({ authenticated: true, username: 'sai' });
      if (url === '/api/dashboard') return Response.json(dashboard);
      if (url === '/api/backlog') return Response.json(emptyBacklog);
      if (url === '/api/search/anime?q=A') return search();
      if (url === '/api/subjects/455/resume') return pending;
      throw new Error(`Unexpected request ${url}`);
    }));
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: '搜索番剧' }));
    await userEvent.type(screen.getByLabelText('搜索动画'), 'A{Enter}');
    await userEvent.click(await screen.findByRole('button', { name: '恢复补番' }));
    act(() => { emit(); emit(); });
    expect(search).toHaveBeenCalledOnce();
    await act(async () => finish(new Response(null, { status: 204 })));
    expect(search).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: '恢复补番' })).toBeEnabled();
  });

  it.each(['补番', '今日'])('refreshes the active %s search from SSE without resetting tab, search, or scroll', async view => {
    class FakeEventSource {
      static instance: FakeEventSource | null = null;
      onmessage: ((event: MessageEvent<string>) => void) | null = null;
      constructor(readonly url: string) {
        FakeEventSource.instance = this;
      }
      close() {}
      emit(data: unknown) {
        this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent<string>);
      }
    }
    vi.stubGlobal('EventSource', FakeEventSource);
    let dashboardRequests = 0;
    let backlogRequests = 0;
    let searchRequests = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({ authenticated: true, username: 'sai', nickname: 'Sai', lastSyncAt: dashboard.lastSyncAt });
      }
      if (url === '/api/dashboard') {
        dashboardRequests += 1;
        return Response.json(dashboard);
      }
      if (url === '/api/backlog') {
        backlogRequests += 1;
        return Response.json(emptyBacklog);
      }
      if (url === '/api/sync/status') return Response.json({ ...runningSyncStatus(), state: 'idle' });
      if (url === '/api/search/anime?q=test') {
        searchRequests += 1;
        return Response.json({ results: [searchResult(501, null, 'add', '加入补番')] });
      }
      throw new Error(`Unexpected request ${url}`);
    }));

    render(<App />);
    if (view === '补番') await userEvent.click(await screen.findByRole('tab', { name: '补番' }));
    else await userEvent.click(await screen.findByRole('button', { name: '搜索番剧' }));
    const input = await screen.findByPlaceholderText('番名、中文名或原名');
    await userEvent.type(input, 'test');
    await userEvent.click(screen.getByRole('button', { name: '搜索' }));
    expect(await screen.findAllByText('测试动画 501')).not.toHaveLength(0);
    document.documentElement.scrollTop = 240;
    const before = { dashboardRequests, backlogRequests, searchRequests };

    await act(async () => {
      FakeEventSource.instance?.emit({ type: 'data', subjectIds: [501], scopes: ['backlog', 'search'] });
    });

    await waitFor(() => expect(searchRequests).toBe(before.searchRequests + 1));
    expect(dashboardRequests).toBe(before.dashboardRequests + 1);
    expect(backlogRequests).toBe(before.backlogRequests + 1);
    expect(screen.getByRole('tab', { name: view })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByPlaceholderText('番名、中文名或原名')).toHaveValue('test');
    expect(document.documentElement.scrollTop).toBe(240);
    if (view === '今日') {
      await act(async () => FakeEventSource.instance?.emit({ type: 'data', subjectIds: [], scopes: ['dashboard'] }));
      expect(dashboardRequests).toBe(before.dashboardRequests + 2);
      expect(backlogRequests).toBe(before.backlogRequests + 1);
      expect(searchRequests).toBe(before.searchRequests + 1);
    }
  });

  it('requests the full library only on opening it and never replaces it with a late Today response', async () => {
    const requests: string[] = [];
    let finishToday!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = input.toString();
      if (path === '/api/auth/status') return Response.json({ authenticated: true, username: 'test' });
      if (path === '/api/dashboard') return Response.json(dashboard);
      if (path === '/api/sync/status') return Response.json({ state: 'idle' });
      if (path === '/api/backlog') {
        const view = new Headers(init?.headers).get('x-bwp-view') ?? 'full';
        requests.push(view);
        if (view === 'today') return new Promise<Response>(resolve => { finishToday = resolve; });
        return Response.json({ ...emptyBacklog, active: [{ ...dashboard.subjects[0], nameCn: '片库独有' }] });
      }
      throw new Error('Unexpected request ' + path);
    }));
    render(<App />);
    await waitFor(() => expect(requests).toEqual(['today']));
    await userEvent.click(screen.getByRole('button', { name: '全部补番' }));
    expect(await screen.findByText('片库独有')).toBeInTheDocument();
    await act(async () => { finishToday(Response.json({ recent: [], active: [], completed: [] })); });
    expect(screen.getByText('片库独有')).toBeInTheDocument();
    expect(requests).toEqual(['today', 'full']);
  });

  it('keeps a completed Today card through undo and clears its pinned IDs when leaving Today', async () => {
    let finished = false;
    const reads: (string | null)[] = [];
    const episode = { ...dashboard.pendingEpisodes[0], id: 77, subjectId: 7 };
    const series = { ...dashboard.subjects[0], id: 7, nameCn: '一集旧番', eps: 1, nextEpisode: episode, progressEpisodes: [episode] };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = input.toString();
      if (path === '/api/auth/status') return Response.json({ authenticated: true, username: 'test' });
      if (path === '/api/dashboard') return Response.json(dashboard);
      if (path === '/api/sync/status') return Response.json({ state: 'idle' });
      if (path === '/api/backlog') {
        const headers = new Headers(init?.headers);
        if (headers.get('x-bwp-view') !== 'today') return Response.json(emptyBacklog);
        const keep = headers.get('x-bwp-keep');
        reads.push(keep);
        return Response.json({ active: [], recent: finished ? [] : [series], completed: finished && keep === '7'
          ? [{ ...series, nextEpisode: null, progressEpisodes: [{ ...episode, collectionType: 2 }] }] : [] });
      }
      if (path === '/api/episodes/77/watched' || path === '/api/episodes/77/unwatched') {
        finished = path.endsWith('/watched');
        return new Response(null, { status: 204 });
      }
      throw new Error('Unexpected request ' + path);
    }));
    render(<App />);
    const recent = within(await screen.findByLabelText('接着看'));
    const grid = await recent.findByLabelText('一集旧番集数进度');
    await userEvent.click(recent.getByRole('button', { name: '已看' }));
    expect(await recent.findByText('已看完')).toBeInTheDocument();
    expect(recent.getByLabelText('一集旧番集数进度')).toBe(grid);
    await userEvent.click(screen.getByRole('button', { name: '撤销' }));
    await waitFor(() => expect(recent.queryByText('已看完')).not.toBeInTheDocument());
    expect(recent.getByLabelText('一集旧番集数进度')).toBe(grid);
    await userEvent.click(screen.getByRole('tab', { name: '追番' }));
    await userEvent.click(screen.getByRole('tab', { name: '今日' }));
    await waitFor(() => expect(reads).toEqual([null, '7', '7', null]));
  });

  it('opens today with seasonal episodes and automatic recent viewing, without backlog tasks', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({ authenticated: true, username: 'sai', nickname: 'Sai', lastSyncAt: dashboard.lastSyncAt });
      }
      if (url === '/api/dashboard') return Response.json(dashboard);
      if (url === '/api/backlog') {
        return Response.json({
          ...emptyBacklog,
          active: [{ ...dashboard.subjects[0], id: 90, nameCn: '补番动画', image: 'backlog-cover.jpg' }],
          recent: [{
            ...dashboard.subjects[0], id: 90, nameCn: '补番动画', image: 'backlog-cover.jpg',
            nextEpisode: { ...dashboard.subjects[0].nextEpisode, id: 92, subjectId: 90 }
          }],
          todayTasks: [{
            id: 91,
            episodeId: 92,
            subjectId: 90,
            plannedDate: emptyBacklog.today,
            slot: 0,
            locked: true,
            episode: {
              ...dashboard.pendingEpisodes[0],
              id: 92,
              subjectId: 90,
              subjectNameCn: '补番动画',
              subjectUrl: 'https://bgm.tv/subject/90'
            }
          }]
        });
      }
      throw new Error(`Unexpected request ${url}`);
    }));

    render(<App />);

    expect(await screen.findByRole('tab', { name: '今日' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('heading', { name: '今日追番', level: 1 })).toBeInTheDocument();
    expect(screen.queryByText(/集新番待看/)).not.toBeInTheDocument();
    expect(screen.queryByText('今天看什么')).not.toBeInTheDocument();
    expect(screen.queryByText(/追番与补番分开安排/)).not.toBeInTheDocument();
    expect(screen.getByLabelText('今日追番')).toHaveTextContent('测试番剧');
    const backlogTitle = await screen.findByText('补番动画');
    expect(screen.getByLabelText('接着看')).toContainElement(backlogTitle);
    expect(within(screen.getByLabelText('接着看')).getAllByRole('link', { name: '补番动画' })[0].querySelector('img')).toHaveAttribute('src', 'backlog-cover.jpg');
    expect(screen.queryByLabelText('今日补番')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /查看.*集数|展开集数/ })).not.toBeInTheDocument();
    expect(screen.getByLabelText('今日追番').querySelector('.watch-progress-grid')).toBeNull();
    expect(within(screen.getByLabelText('接着看')).getByLabelText('补番动画集数进度')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '换一部' })).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '追番' })).toHaveAttribute('aria-selected', 'false');
  });

  it('resumes an OAuth background sync after startup without hiding cached data', async () => {
    let dashboardRequests = 0;
    let statusRequests = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({ authenticated: true, username: 'sai', nickname: 'Sai', lastSyncAt: dashboard.lastSyncAt });
      }
      if (url === '/api/dashboard') {
        dashboardRequests += 1;
        return Response.json(dashboard);
      }
      if (url === '/api/sync/status') {
        statusRequests += 1;
        return Response.json(statusRequests === 1
          ? {
              state: 'running',
              startedAt: '2026-07-30T12:00:00.000Z',
              completedAt: null,
              error: null,
              processedSubjects: 1,
              totalSubjects: 4,
              result: null
            }
          : {
              state: 'idle',
              startedAt: '2026-07-30T12:00:00.000Z',
              completedAt: '2026-07-30T12:00:05.000Z',
              error: null,
              processedSubjects: 4,
              totalSubjects: 4,
              result: { subjectsSynced: 4, episodesSynced: 48 }
            });
      }
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    expect(await screen.findAllByText('测试番剧')).not.toHaveLength(0);
    expect(await screen.findByRole('button', { name: '同步中 1/4' })).toBeDisabled();
    expect(dashboardRequests).toBe(1);

    expect(await screen.findByText('同步完成：4 部番剧，48 集分集', {}, { timeout: 2_000 })).toHaveAttribute('role', 'status');
    expect(dashboardRequests).toBe(2);
  });

  it('keeps cached data and offers manual retry when the resumed sync failed', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({ authenticated: true, username: 'sai', nickname: 'Sai', lastSyncAt: dashboard.lastSyncAt });
      }
      if (url === '/api/dashboard') return Response.json(dashboard);
      if (url === '/api/sync/status') {
        return Response.json({
          state: 'error',
          startedAt: '2026-07-30T12:00:00.000Z',
          completedAt: '2026-07-30T12:00:05.000Z',
          error: 'Bangumi 暂时不可用',
          processedSubjects: 1,
          totalSubjects: 4,
          result: null
        });
      }
      throw new Error(`Unexpected request ${url}`);
    }));

    render(<App />);

    expect(await screen.findAllByText('测试番剧')).not.toHaveLength(0);
    expect(await screen.findByText('同步错误：Bangumi 暂时不可用')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '立即同步' })).toBeEnabled();
  });

  it('retries failed Today and full-library reads only on request and keeps both views independent', async () => {
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/auth/status') return Response.json({ authenticated: true, username: 'sai' });
      if (url === '/api/dashboard') return Response.json(dashboard);
      if (url === '/api/sync/status') return Response.json({ state: 'idle' });
      if (url === '/api/backlog') {
        const view = new Headers(init?.headers).get('x-bwp-view') ?? 'full';
        requests.push(view);
        if (requests.filter(item => item === view).length === 1) {
          return Response.json({ error: '补番加载失败' }, { status: 502 });
        }
        return Response.json(emptyBacklog);
      }
      throw new Error(`Unexpected request ${url}`);
    }));

    render(<App />);
    const recent = within(await screen.findByLabelText('接着看'));
    await recent.findByText('补番加载失败');
    expect(requests).toEqual(['today']);
    await userEvent.click(recent.getByRole('button', { name: '重试观看记录' }));
    expect(await recent.findByText(/暂无最近观看/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: '补番' }));
    const retry = await screen.findByRole('button', { name: '重试补番片库' });
    expect(requests).toEqual(['today', 'today', 'full']);
    await userEvent.click(retry);
    await waitFor(() => expect(requests).toEqual(['today', 'today', 'full', 'full']));
  });

  it('keeps cached controls usable while background sync runs, then refreshes', async () => {
    let dashboardRequests = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({ authenticated: true, username: 'sai', nickname: 'Sai', lastSyncAt: dashboard.lastSyncAt });
      }
      if (url === '/api/dashboard') {
        dashboardRequests += 1;
        return Response.json(dashboard);
      }
      if (url === '/api/sync' && init?.method === 'POST') {
        return Response.json({
          state: 'running',
          startedAt: '2026-07-30T12:00:00.000Z',
          completedAt: null,
          error: null,
          processedSubjects: 0,
          totalSubjects: 4,
          result: null
        }, { status: 202 });
      }
      if (url === '/api/sync/status') {
        return Response.json({
          state: 'idle',
          startedAt: '2026-07-30T12:00:00.000Z',
          completedAt: '2026-07-30T12:00:05.000Z',
          error: null,
          processedSubjects: 4,
          totalSubjects: 4,
          result: { subjectsSynced: 4, episodesSynced: 48 }
        });
      }
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    const syncButton = await screen.findByRole('button', { name: '立即同步' });
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(syncButton);
    });

    const pendingButton = screen.getByRole('button', { name: '同步中 0/4' });
    expect(pendingButton).toBeDisabled();
    expect(pendingButton).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('tab', { name: /^补番$/ })).toBeEnabled();
    expect(screen.queryByLabelText('搜索动画')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([input]) => input.toString() === '/api/sync')).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });

    expect(screen.getByText('同步完成：4 部番剧，48 集分集')).toHaveAttribute('role', 'status');
    expect(screen.getByRole('button', { name: '立即同步' })).toBeEnabled();
    expect(dashboardRequests).toBe(2);
  });

  it('ignores an older poll response after a newer collection task starts', async () => {
    let statusRequests = 0;
    let resolveOldPoll!: (response: Response) => void;
    const oldPoll = new Promise<Response>((resolve) => { resolveOldPoll = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({ authenticated: true, username: 'sai', nickname: 'Sai', lastSyncAt: dashboard.lastSyncAt });
      }
      if (url === '/api/dashboard') return Response.json(dashboard);
      if (url === '/api/backlog') return Response.json(emptyBacklog);
      if (url === '/api/sync' && init?.method === 'POST') return Response.json(runningSyncStatus(), { status: 202 });
      if (url === '/api/sync/status') {
        statusRequests += 1;
        if (statusRequests === 1) return Response.json({ ...runningSyncStatus(), state: 'idle' });
        if (statusRequests === 2) return oldPoll;
        return Response.json(runningSyncStatus());
      }
      if (url === '/api/upcoming-season') {
        return Response.json({
          seasonKey: '2026Q4',
          available: true,
          items: [{
            id: 501,
            name: 'Upcoming One',
            nameCn: '新番一',
            image: null,
            url: 'https://bgm.tv/subject/501',
            seasonKey: '2026Q4',
            sourceType: '原创',
            normalPremiereDate: '',
            airTime: '',
            airWeekday: null,
            collectionType: null,
            action: 'add',
            actionLabel: '加入想看',
            autoWatch: false
          }]
        });
      }
      if (url === '/api/upcoming-season/501/wishlist' && init?.method === 'POST') {
        return Response.json({ ...runningSyncStatus(), startedAt: '2026-07-30T12:00:10.000Z' }, { status: 202 });
      }
      throw new Error(`Unexpected request ${url}`);
    }));

    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: '立即同步' }));
    await screen.findByRole('button', { name: '同步中' });
    await waitFor(() => expect(statusRequests).toBe(2), { timeout: 1_500 });

    fireEvent.click(screen.getByRole('tab', { name: '下季新番' }));
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getByRole('button', { name: '加入想看' }));
    await act(async () => { await Promise.resolve(); });
    resolveOldPoll(Response.json(completedSyncStatus()));
    await act(async () => { await Promise.resolve(); });

    expect(screen.getByRole('button', { name: '同步中' })).toBeDisabled();
  });

  it.each([
    ['立即同步', '/api/sync'],
    ['立即校准', '/api/sync/full']
  ])('shows a readable local-service error for %s', async (button, endpoint) => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({ authenticated: true, username: 'sai', nickname: 'Sai', lastSyncAt: dashboard.lastSyncAt });
      }
      if (url === '/api/dashboard') return Response.json(dashboard);
      if (url === endpoint && init?.method === 'POST') throw new TypeError('Failed to fetch');
      throw new Error(`Unexpected request ${url}`);
    }));

    render(<App />);

    if (button === '立即校准') {
      await userEvent.click(await screen.findByRole('tab', { name: /^追番$/ }));
    }
    await userEvent.click(await screen.findByRole('button', { name: button }));

    expect(await screen.findByText('同步错误：无法连接本机服务，请确认应用仍在运行后重试。')).toBeInTheDocument();
    expect(screen.queryByText('Failed to fetch')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '立即同步' })).toBeEnabled();
  });

  it('keeps a sync request failure visible until dismissed when an error response has no usable message', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({ authenticated: true, username: 'sai', nickname: 'Sai', lastSyncAt: dashboard.lastSyncAt });
      }
      if (url === '/api/dashboard') return Response.json(dashboard);
      if (url === '/api/sync' && init?.method === 'POST') return new Response(null, { status: 502 });
      throw new Error(`Unexpected request ${url}`);
    }));

    render(<App />);

    const syncButton = await screen.findByRole('button', { name: '立即同步' });
    vi.useFakeTimers();
    fireEvent.click(syncButton);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText('同步错误：请求失败（HTTP 502）')).toBeInTheDocument();
    await act(async () => { vi.advanceTimersByTime(8_000); });
    expect(screen.getByText('同步错误：请求失败（HTTP 502）')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '关闭同步错误' }));
    expect(screen.queryByText('同步错误：请求失败（HTTP 502）')).not.toBeInTheDocument();
  });

  it('shows seven tabs in the required order and loads today backlog immediately', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({ authenticated: true, username: 'sai', nickname: 'Sai', lastSyncAt: null });
      }
      if (url === '/api/dashboard') {
        return Response.json(dashboard);
      }
      if (url === '/api/backlog') {
        return Response.json({
          today: '2026-07-19',
          todayTasks: [],
          futureDays: [],
          active: [{ ...dashboard.subjects[0], id: 99, nameCn: '旧番标题', plannerMode: 'backlog' }],
          held: [],
          completed: [],
          estimatedCompletionDate: null
        });
      }
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    expect((await screen.findAllByRole('tab')).map((tab) => tab.textContent)).toEqual([
      '今日',
      '追番',
      '补番',
      '搁置',
      '想看',
      '下季新番',
      '每日放送'
    ]);
    await screen.findByLabelText('接着看');
    expect(fetchMock.mock.calls.some(([input]) => input.toString() === '/api/backlog')).toBe(true);
    expect(document.querySelector('.hallmark-workbench')).toBeInTheDocument();
    expect(document.querySelectorAll('.page-tabs .tab-mark')).toHaveLength(7);
    expect(document.querySelector('.app-footer')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText('接着看')).toHaveTextContent('暂无最近观看'));
    expect(screen.getByLabelText('今日追番').querySelector('.title-cover-reel')).not.toBeInTheDocument();
    expect(document.querySelector('.page-ambient-covers')).not.toBeInTheDocument();
    expect(document.querySelector('.page-ambient-ornament')).not.toBeInTheDocument();
    expect(screen.getAllByText('测试番剧').length).toBeGreaterThan(0);
    expect(screen.queryByText('旧番标题')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('tab', { name: '补番' }));

    expect(await screen.findByText('旧番标题')).toBeInTheDocument();
    expect(screen.getByLabelText('搜索动画')).toBeEnabled();
    expect(screen.queryByText('测试番剧')).not.toBeInTheDocument();
  });

  it('opens the real search with /, restores focus, and remembers the selected theme', async () => {
    // Node can expose an unusable localStorage without --localstorage-file.
    const preferences = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => preferences.get(key) ?? null,
      setItem: (key: string, value: string) => preferences.set(key, value)
    });
    const user = userEvent.setup();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === '/api/auth/status') return Response.json({ authenticated: true, username: 'sai' });
      if (url === '/api/dashboard') return Response.json(dashboard);
      if (url === '/api/backlog') return Response.json(emptyBacklog);
      if (url === '/api/sync/status') return Response.json(completedSyncStatus());
      if (url === '/api/media') return Response.json({ available: true, online: true, files: [] });
      throw new Error('Unexpected request ' + url);
    }));
    const first = render(<App />);
    const search = await screen.findByRole('button', { name: '搜索番剧' });
    await user.keyboard('/');
    const dialog = screen.getByRole('dialog', { name: '搜索番剧' });
    const field = within(dialog).getByLabelText('搜索动画');
    expect(field).toHaveFocus();
    await user.type(field, 'test/2');
    expect(field).toHaveValue('test/2');
    await user.click(within(dialog).getByRole('button', { name: '关闭搜索' }));
    expect(search).toHaveFocus();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: '补番' }));
    expect(await screen.findByLabelText('搜索动画')).toHaveValue('test/2');
    await user.click(screen.getByRole('button', { name: '切换明暗主题' }));
    expect(document.documentElement).toHaveAttribute('data-theme', 'dark');
    first.unmount();
    render(<App />);
    await screen.findByRole('tab', { name: '今日' });
    expect(document.documentElement).toHaveAttribute('data-theme', 'dark');
    await user.click(screen.getByRole('button', { name: '切换明暗主题' }));
    expect(document.documentElement).toHaveAttribute('data-theme', 'light');
    expect(preferences.get('bwp.theme')).toBe('light');
  });

  it('moves keyboard focus through the mobile more menu and keeps the selected page visible', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === '/api/auth/status') return Response.json({ authenticated: true, username: 'sai', nickname: 'Sai', lastSyncAt: null });
      if (url === '/api/dashboard') return Response.json(dashboard);
      if (url === '/api/backlog') return Response.json(emptyBacklog);
      if (url === '/api/held') return Response.json([]);
      throw new Error(`Unexpected request ${url}`);
    }));

    render(<App />);
    const more = await screen.findByRole('button', { name: '更多页面' });
    const held = screen.getByRole('tab', { name: '搁置' });

    await userEvent.click(more);
    expect(more).toHaveAttribute('aria-expanded', 'true');
    expect(held).toHaveFocus();

    await userEvent.click(held);
    expect(more).toHaveAttribute('aria-expanded', 'false');
    expect(more).toHaveFocus();
    expect(more).toHaveAttribute('aria-current', 'page');
    expect(more).toHaveTextContent('搁置');

    const home = screen.getByRole('button', { name: '返回今日' });
    expect(home.textContent).toBe('');
    expect(within(home).getByAltText('')).toHaveAttribute('src', '/planner.svg');
    await userEvent.click(home);
    expect(screen.getByRole('tab', { name: '今日' })).toHaveAttribute('aria-selected', 'true');
  });

  it('loads RSS only after opening a title and supports updating the rule and choosing a download', async () => {
    const binding = { url: 'https://mikanime.tv/RSS/Bangumi?bangumiId=4106', enabled: false, include: '1080p', exclude: '合集' };
    const items = [
      { id: 'episode-7-a', title: '测试番剧 [07][1080p]', publishedAt: '2026-08-05T12:00:00Z', downloadable: true, matches: true, episode: 7 },
      { id: 'episode-7-b', title: '测试番剧 [07][720p]', publishedAt: '2026-08-05T11:00:00Z', downloadable: true, queued: true, matches: false, episode: 7 }
    ];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/auth/status') return Response.json({ authenticated: true, username: 'sai', nickname: 'Sai', lastSyncAt: null });
      if (url === '/api/dashboard') return Response.json(dashboard);
      if (url === '/api/backlog') return Response.json(emptyBacklog);
      if (url === '/api/subjects/1/rss') {
        return Response.json({
          available: true,
          binding: init?.method === 'PUT' ? JSON.parse(String(init.body)) : binding,
          items
        });
      }
      if (url === '/api/subjects/1/rss/download' && init?.method === 'POST') return new Response(null, { status: 204 });
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole('tab', { name: '追番' }));
    const toggle = await screen.findByRole('button', { name: '测试番剧 下载与订阅' });
    expect(fetchMock.mock.calls.some(([url]) => url.toString().startsWith('/api/subjects/1/rss'))).toBe(false);
    await user.click(toggle);

    const panel = within(await screen.findByRole('region', { name: 'RSS 订阅设置' }));
    const include = await panel.findByRole('textbox', { name: '必须包含（可选）' });
    expect(include).toHaveValue('1080p');
    expect(panel.getByRole('option', { name: /已入队.*720p/ })).toBeDisabled();
    fireEvent.change(include, { target: { value: '1080p 简体' } });
    await user.click(panel.getByRole('checkbox', { name: '自动下载新单集' }));
    await user.click(panel.getByRole('button', { name: '保存订阅规则' }));
    expect(await panel.findByText('已保存订阅规则。')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('/api/subjects/1/rss', expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ url: binding.url, include: '1080p 简体', exclude: '合集', enabled: true })
    }));

    await user.selectOptions(panel.getByRole('combobox', { name: '手动选择版本' }), 'episode-7-a');
    await user.click(panel.getByRole('button', { name: '下载所选版本' }));
    expect(await panel.findByText('已发送给 qBittorrent。')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('/api/subjects/1/rss/download', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ articleId: 'episode-7-a' })
    }));
  });

  it('optimistically removes a seasonal title when it is held', async () => {
    let held = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({ authenticated: true, username: 'sai', nickname: 'Sai', lastSyncAt: dashboard.lastSyncAt });
      }
      if (url === '/api/dashboard') return Response.json(held ? { ...dashboard, subjects: [] } : dashboard);
      if (url === '/api/backlog') return Response.json(emptyBacklog);
      if (url === '/api/sync/status') return Response.json(completedSyncStatus());
      if (url === '/api/subjects/1/hold' && init?.method === 'POST') {
        held = true;
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    await userEvent.click(await screen.findByRole('tab', { name: '追番' }));
    const watching = await screen.findByLabelText('在看动画');
    await userEvent.click(within(watching).getByRole('button', { name: '搁置' }));

    expect(within(watching).queryByText('测试番剧')).not.toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/subjects/1/hold', { method: 'POST' }));
  });

  it('renders pending episodes and can dismiss one reminder', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({
          authenticated: true,
          username: 'sai',
          nickname: 'Sai',
          lastSyncAt: dashboard.lastSyncAt
        });
      }
      if (url === '/api/dashboard') {
        return Response.json(dashboard);
      }
      if (url === '/api/reminders/11/dismiss' && init?.method === 'POST') {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    expect((await screen.findAllByText('测试番剧')).length).toBeGreaterThan(0);
    expect(screen.getByLabelText('今日追番').querySelector('img')).toHaveAttribute('src', 'cover.jpg');
    expect(screen.getByText('第一集')).toBeInTheDocument();
    expect(screen.getByText('22:30')).toBeInTheDocument();

    await userEvent.click(within(screen.getByLabelText('今日追番')).getByRole('button', { name: /更多操作/ }));
    await userEvent.click(screen.getByRole('button', { name: '忽略' }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/reminders/11/dismiss', {
        method: 'POST'
      });
    });
  });

  it('refreshes the local API cookie and retries writes when the server token changed', async () => {
    let authCalls = 0;
    let dismissCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        authCalls += 1;
        return Response.json({
          authenticated: true,
          username: 'sai',
          nickname: 'Sai',
          lastSyncAt: dashboard.lastSyncAt
        });
      }
      if (url === '/api/dashboard') {
        return Response.json(dashboard);
      }
      if (url === '/api/reminders/11/dismiss' && init?.method === 'POST') {
        dismissCalls += 1;
        if (dismissCalls === 1) {
          return Response.json({ error: 'Invalid local API token' }, { status: 403 });
        }
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    await screen.findByText('第一集');
    await userEvent.click(within(screen.getByLabelText('今日追番')).getByRole('button', { name: /更多操作/ }));
    await userEvent.click(screen.getByRole('button', { name: '忽略' }));

    await waitFor(() => {
      expect(dismissCalls).toBe(2);
    });
    expect(authCalls).toBe(2);
    const dismissRequests = fetchMock.mock.calls.filter(([input]) => input.toString() === '/api/reminders/11/dismiss');
    expect(dismissRequests[0][1]).toMatchObject({
      method: 'POST'
    });
    expect(dismissRequests[1][1]).toMatchObject({
      method: 'POST'
    });
  });

  it('can mark a pending episode as watched', async () => {
    let pending = true;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({
          authenticated: true,
          username: 'sai',
          nickname: 'Sai',
          lastSyncAt: dashboard.lastSyncAt
        });
      }
      if (url === '/api/dashboard') {
        return Response.json({ ...dashboard, pendingEpisodes: pending ? dashboard.pendingEpisodes : [] });
      }
      if (url === '/api/episodes/11/watched' && init?.method === 'POST') {
        pending = false;
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    await screen.findByText('第一集');
    const backlog = screen.getByLabelText('今日追番');
    await userEvent.click(within(backlog).getByRole('button', { name: '已看' }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/episodes/11/watched', {
        method: 'POST'
      });
    });
    await waitFor(() => {
      expect(within(backlog).queryByText('第一集')).not.toBeInTheDocument();
    });
  });

  it('can postpone a pending seasonal episode until tomorrow', async () => {
    let pending = true;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({
          authenticated: true,
          username: 'sai',
          nickname: 'Sai',
          lastSyncAt: dashboard.lastSyncAt
        });
      }
      if (url === '/api/dashboard') {
        return Response.json({ ...dashboard, pendingEpisodes: pending ? dashboard.pendingEpisodes : [] });
      }
      if (url === '/api/reminders/11/tomorrow' && init?.method === 'POST') {
        pending = false;
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    await screen.findByText('第一集');
    const backlog = screen.getByLabelText('今日追番');
    await userEvent.click(within(backlog).getByRole('button', { name: /更多操作/ }));
    await userEvent.click(within(backlog).getByRole('button', { name: '明天再看' }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/reminders/11/tomorrow', {
        method: 'POST'
      });
    });
    await waitFor(() => {
      expect(within(backlog).queryByText('第一集')).not.toBeInTheDocument();
    });
  });

  it('shows a postponed episode again when a later dashboard refresh returns it', async () => {
    let snoozed = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({ authenticated: true, username: 'sai', nickname: 'Sai', lastSyncAt: dashboard.lastSyncAt });
      }
      if (url === '/api/dashboard') {
        return Response.json({ ...dashboard, pendingEpisodes: snoozed ? [] : dashboard.pendingEpisodes });
      }
      if (url === '/api/reminders/11/tomorrow' && init?.method === 'POST') {
        snoozed = true;
        return new Response(null, { status: 204 });
      }
      if (url === '/api/sync' && init?.method === 'POST') {
        snoozed = false;
        return Response.json({
          state: 'running',
          startedAt: '2026-07-30T12:00:00.000Z',
          completedAt: null,
          error: null,
          processedSubjects: 0,
          totalSubjects: 1,
          result: null
        }, { status: 202 });
      }
      if (url === '/api/sync/status') {
        return Response.json({
          state: 'idle',
          startedAt: '2026-07-30T12:00:00.000Z',
          completedAt: '2026-07-30T12:00:01.000Z',
          error: null,
          processedSubjects: 1,
          totalSubjects: 1,
          result: { subjectsSynced: 1, episodesSynced: 1 }
        });
      }
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    const backlog = await screen.findByLabelText('今日追番');
    await userEvent.click(within(backlog).getByRole('button', { name: /更多操作/ }));
    await userEvent.click(within(backlog).getByRole('button', { name: '明天再看' }));
    await waitFor(() => expect(within(backlog).queryByText('第一集')).not.toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: '立即同步' }));

    expect(await within(backlog).findByText('第一集', {}, { timeout: 2_000 })).toBeInTheDocument();
  });

  it('shows the total unwatched main episode count for a subject', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (input.toString() === '/api/auth/status') {
          return Response.json({
            authenticated: true,
            username: 'sai',
            nickname: 'Sai',
            lastSyncAt: dashboard.lastSyncAt
          });
        }
        if (input.toString() === '/api/dashboard') {
          return Response.json({
            ...dashboard,
            subjects: [{ ...dashboard.subjects[0], unwatchedMainEpisodeCount: 3 }]
          });
        }
        throw new Error(`Unexpected request ${input.toString()}`);
      })
    );

    render(<App />);

    await userEvent.click(await screen.findByRole('tab', { name: '追番' }));
    expect(await screen.findByText('3 集未看')).toBeInTheDocument();
  });

  it('shows the next episode airdate in the watching list', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (input.toString() === '/api/auth/status') {
          return Response.json({
            authenticated: true,
            username: 'sai',
            nickname: 'Sai',
            lastSyncAt: dashboard.lastSyncAt
          });
        }
        if (input.toString() === '/api/dashboard') {
          return Response.json(dashboard);
        }
        throw new Error(`Unexpected request ${input.toString()}`);
      })
    );

    render(<App />);

    await userEvent.click(await screen.findByRole('tab', { name: '追番' }));
    const broadcast = await screen.findByText('播出时间：2026-07-08 22:30');
    expect(broadcast.closest('p')).toHaveTextContent('下一集：第一集 · 播出时间：2026-07-08 22:30');
  });

  it('loads a subject episode grid only after the user expands it', async () => {
    let episodeRequests = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({ authenticated: true, username: 'sai', nickname: 'Sai', lastSyncAt: dashboard.lastSyncAt });
      }
      if (url === '/api/dashboard') return Response.json(dashboard);
      if (url === '/api/subjects/1/episodes') {
        episodeRequests += 1;
        return Response.json({ episodes: dashboard.subjects[0].mainEpisodes });
      }
      throw new Error(`Unexpected request ${url}`);
    }));

    render(<App />);

    await userEvent.click(await screen.findByRole('tab', { name: '追番' }));
    const broadcast = await screen.findByText('播出时间：2026-07-08 22:30');
    expect(broadcast.closest('p')).toHaveTextContent('下一集：第一集 · 播出时间：2026-07-08 22:30');
    expect(episodeRequests).toBe(0);
    expect(screen.queryByLabelText('测试番剧集数进度')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '查看测试番剧集数' }));

    expect(await screen.findByLabelText('测试番剧集数进度')).toBeInTheDocument();
    expect(episodeRequests).toBe(1);
  });

  it('can mark a watched episode back to unwatched from the watching list', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({
          authenticated: true,
          username: 'sai',
          nickname: 'Sai',
          lastSyncAt: dashboard.lastSyncAt
        });
      }
      if (url === '/api/dashboard') {
        return Response.json({
          ...dashboard,
          subjects: [
            {
              ...dashboard.subjects[0],
              epStatus: 1,
              unwatchedMainEpisodeCount: 1,
              unwatchedMainEpisodes: [
                dashboard.subjects[0].mainEpisodes[1]
              ]
            }
          ]
        });
      }
      if (url === '/api/episodes/10/unwatched') {
        return new Response(null, { status: 204 });
      }
      if (url === '/api/subjects/1/episodes') {
        return Response.json({ episodes: dashboard.subjects[0].mainEpisodes });
      }
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    await userEvent.click(await screen.findByRole('tab', { name: '追番' }));
    await screen.findByText('1 集未看');
    await userEvent.click(screen.getByRole('button', { name: '查看测试番剧集数' }));
    const watchedButton = screen.getByRole('button', { name: '测试番剧 第 1 集 取消看过' });
    expect(watchedButton).toHaveTextContent('01');

    await userEvent.click(watchedButton);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/episodes/10/unwatched', {
        method: 'POST'
      });
    });
  });

  it('can mark progress from unwatched episode buttons in the watching list', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({
          authenticated: true,
          username: 'sai',
          nickname: 'Sai',
          lastSyncAt: dashboard.lastSyncAt
        });
      }
      if (url === '/api/dashboard') {
        return Response.json(dashboard);
      }
      if (url === '/api/subjects/1/watched-through' && init?.method === 'POST') {
        return new Response(null, { status: 204 });
      }
      if (url === '/api/subjects/1/episodes') {
        return Response.json({ episodes: dashboard.subjects[0].mainEpisodes });
      }
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    await userEvent.click(await screen.findByRole('tab', { name: '追番' }));
    await screen.findByText('1 集未看');
    await userEvent.click(screen.getByRole('button', { name: '查看测试番剧集数' }));
    const unwatchedButton = screen.getByRole('button', { name: '测试番剧 第 2 集 标为看过' });
    expect(unwatchedButton).toHaveTextContent('02');

    await userEvent.click(unwatchedButton);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/subjects/1/watched-through', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ episodeId: 12 }) });
    });
  });

  it('loads a Bangumi-style calendar tab on demand and starts from today', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-07-10T04:00:00.000Z'));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    let corrected = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({
          authenticated: true,
          username: 'sai',
          nickname: 'Sai',
          lastSyncAt: dashboard.lastSyncAt
        });
      }
      if (url === '/api/dashboard') {
        return Response.json(dashboard);
      }
      if (url === '/api/broadcast-overrides/456' && init?.method === 'PUT') {
        corrected = true;
        return new Response(null, { status: 204 });
      }
      if (url === '/api/broadcast-overrides/456' && init?.method === 'DELETE') {
        corrected = false;
        return new Response(null, { status: 204 });
      }
      if (url === '/api/calendar') {
        return Response.json([
          {
            weekday: { en: 'Thu', cn: '星期四', ja: '木耀日', id: 4 },
            items: [
              {
                id: 456,
                name: 'Calendar Anime',
                nameCn: '测试放送',
                url: 'https://bgm.tv/subject/456',
                airDate: '2026-07-09',
                airTime: '22:30',
                airWeekday: 4,
                image: null,
                ratingScore: 7.2,
                rank: 1234,
                collectionDoing: 321,
                scheduleSource: corrected ? '本地修正' : 'Yuc Wiki',
                baseScheduleSource: corrected ? 'Yuc Wiki' : null,
                isLocalOverride: corrected,
                localDateShiftDays: corrected ? 0 : undefined
              }
            ]
          },
          {
            weekday: { en: 'Fri', cn: '星期五', ja: '金耀日', id: 5 },
            items: [
              {
                id: 457,
                name: 'Friday Anime',
                nameCn: '周五放送',
                url: 'https://bgm.tv/subject/457',
                airDate: '2026-07-10',
                airTime: '23:00',
                airWeekday: 5,
                image: null,
                ratingScore: null,
                rank: null,
                collectionDoing: null
              },
              {
                id: 458,
                name: 'Friday Early Anime',
                nameCn: '周五早播',
                url: 'https://bgm.tv/subject/458',
                airDate: '2026-07-10',
                airTime: '20:00',
                airWeekday: 5,
                image: null,
                ratingScore: null,
                rank: null,
                collectionDoing: null
              }
            ]
          },
          {
            weekday: { en: 'Sat', cn: '星期六', ja: '土耀日', id: 6 },
            items: []
          },
          {
            weekday: { en: 'Sun', cn: '星期日', ja: '日耀日', id: 7 },
            items: []
          }
        ]);
      }
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    await screen.findByText('第一集');
    await user.click(screen.getByRole('tab', { name: '每日放送' }));

    expect(await screen.findByRole('heading', { name: '每日放送' })).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent)).toEqual([
      '星期五',
      '星期六',
      '星期日',
      '星期四'
    ]);
    const friday = screen.getByLabelText('星期五 2 部');
    expect(document.querySelector('.calendar-overview-covers')).not.toBeInTheDocument();
    expect([...friday.querySelectorAll('.calendar-subject div > a')].map((link) => link.textContent)).toEqual(['周五早播', '周五放送']);
    expect(friday).toHaveClass('is-today');
    expect(screen.getByLabelText('2026-07-10 20:00')).toHaveClass('calendar-air');
    expect(screen.getAllByRole('link', { name: '测试放送' })[0]).toHaveAttribute('href', 'https://bgm.tv/subject/456');
    expect(screen.getAllByRole('link', { name: '周五放送' })[0]).toHaveAttribute('href', 'https://bgm.tv/subject/457');
    expect(screen.getByLabelText('2026-07-09 22:30')).toBeInTheDocument();
    expect(screen.getByText(/评分 7.2/)).toBeInTheDocument();
    expect(screen.getByText(/321 人在看/)).toBeInTheDocument();
    expect(screen.getByText('Yuc Wiki')).toBeInTheDocument();

    const correctedCard = screen.getAllByRole('link', { name: '测试放送' })[0].closest('article')!;
    await user.click(within(correctedCard).getByRole('button', { name: '校正时间' }));
    await user.click(within(correctedCard).getByRole('button', { name: '保存' }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/broadcast-overrides/456', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ airWeekday: 4, airTime: '22:30' })
      });
    });
    expect(await screen.findByText('本地修正 · 原 Yuc Wiki')).toBeInTheDocument();

    const localCard = screen.getAllByRole('link', { name: '测试放送' })[0].closest('article')!;
    await user.click(within(localCard).getByRole('button', { name: '校正时间' }));
    await user.click(within(localCard).getByRole('button', { name: '恢复来源' }));
    await waitFor(() => expect(corrected).toBe(false));
    expect(await screen.findByText('Yuc Wiki')).toBeInTheDocument();
  });

  it('optimistically marks a search result as backlog while the request runs in the background', async () => {
    let dashboardRequests = 0;
    let statusRequests = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({
          authenticated: true,
          username: 'sai',
          nickname: 'Sai',
          lastSyncAt: dashboard.lastSyncAt
        });
      }
      if (url === '/api/dashboard') {
        dashboardRequests += 1;
        return Response.json(dashboard);
      }
      if (url === '/api/backlog') return Response.json(emptyBacklog);
      if (url === '/api/search/anime?q=%E6%B5%8B%E8%AF%95') {
        return Response.json({
          results: [
            {
              id: 456,
              name: 'Test Anime',
              nameCn: '测试动画',
              airDate: '2024-01-01',
              eps: 12,
              image: null,
              url: 'https://bgm.tv/subject/456',
              collectionType: null,
              watchAction: 'add',
              watchActionLabel: '加入补番',
              wishlistAction: 'add',
              wishlistActionLabel: '加入想看'
            }
          ]
        });
      }
      if (url === '/api/subjects/456/watching' && init?.method === 'POST') {
        return Response.json(runningSyncStatus(), { status: 202 });
      }
      if (url === '/api/sync/status') {
        statusRequests += 1;
        return Response.json(statusRequests === 1 ? { ...runningSyncStatus(), state: 'idle' } : completedSyncStatus());
      }
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    await userEvent.click(await screen.findByRole('tab', { name: '补番' }));
    await userEvent.type(await screen.findByLabelText('搜索动画'), '测试');
    await userEvent.click(screen.getByRole('button', { name: '搜索' }));
    expect(await screen.findByText('测试动画')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '测试动画' })).toHaveAttribute('href', 'https://bgm.tv/subject/456');
    expect(screen.getByText(/2024-01-01 · 12 集/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '加入补番' }));

    expect(screen.getAllByRole('button', { name: '已在看' })).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: '已在看' }).every((button) => button.hasAttribute('disabled'))).toBe(true);
    expect(screen.queryByRole('button', { name: '处理中' })).not.toBeInTheDocument();
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/subjects/456/watching', {
        method: 'POST'
      });
    });
    expect(dashboardRequests).toBe(2);

    expect(await screen.findByRole('button', { name: '同步中' })).toBeDisabled();
    await waitFor(() => expect(dashboardRequests).toBe(2));
    expect(screen.getByText('测试动画')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '测试动画' })).toHaveAttribute('href', 'https://bgm.tv/subject/456');
  });

  it.each(['补番', '搜索番剧'])('restores a search action in %s when its queued Bangumi write fails', async entry => {
    let statusRequests = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({ authenticated: true, username: 'sai', nickname: 'Sai', lastSyncAt: dashboard.lastSyncAt });
      }
      if (url === '/api/dashboard') return Response.json(dashboard);
      if (url === '/api/backlog') return Response.json(emptyBacklog);
      if (url === '/api/search/anime?q=%E6%B5%8B%E8%AF%95') {
        return Response.json({ results: [searchResult(451, null, 'add', '加入补番')] });
      }
      if (url === '/api/subjects/451/watching' && init?.method === 'POST') {
        return Response.json(runningSyncStatus(), { status: 202 });
      }
      if (url === '/api/sync/status') {
        statusRequests += 1;
        return Response.json(statusRequests === 1
          ? { ...runningSyncStatus(), state: 'idle' }
          : {
              ...runningSyncStatus(),
              state: 'error',
              completedAt: '2026-07-30T12:00:05.000Z',
              error: 'Bangumi 收藏更新失败，请稍后再试'
            });
      }
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    await userEvent.click(await screen.findByRole(entry === '补番' ? 'tab' : 'button', { name: entry }));
    await userEvent.type(await screen.findByLabelText('搜索动画'), '测试');
    await userEvent.click(screen.getByRole('button', { name: '搜索' }));
    await userEvent.click(await screen.findByRole('button', { name: '加入补番' }));

    expect(screen.getAllByRole('button', { name: '已在看' }).every((button) => button.hasAttribute('disabled'))).toBe(true);
    expect(await screen.findByText('同步错误：Bangumi 收藏更新失败，请稍后再试', {}, { timeout: 2_500 })).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: '加入补番' }).every((button) => !button.hasAttribute('disabled'))).toBe(true);
    });
    expect(fetchMock.mock.calls.filter(([input]) => input.toString() === '/api/search/anime?q=%E6%B5%8B%E8%AF%95')).toHaveLength(2);
  });

  it('shows one local-save notice during automatic cloud recovery', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (input.toString() === '/api/auth/status') return Response.json({ authenticated: true, username: 'sai' });
      if (input.toString() === '/api/dashboard') return Response.json({
        ...dashboard, lastError: 'Bangumi 请求超时（ETIMEDOUT），请稍后重试',
        syncDiagnostics: { retryPending: true, pendingOperations: 5, failedOperations: [] }
      });
      if (input.toString() === '/api/backlog') return Response.json(emptyBacklog);
      return Response.json({ state: 'idle' });
    }));
    render(<App />);
    expect(await screen.findByText(/5 项操作已保存到本机。Bangumi 暂时无法同步，后台会自动重试/)).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '今日' })).toBeEnabled();
  });

  it('distinguishes locally queued edits from a completed Bangumi sync', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (input.toString() === '/api/auth/status') return Response.json({ authenticated: true, username: 'sai' });
      if (input.toString() === '/api/dashboard') return Response.json({
        ...dashboard, syncDiagnostics: { pendingOperations: 2, failedOperations: [] }
      });
      if (input.toString() === '/api/backlog') return Response.json(emptyBacklog);
      return Response.json({ state: 'idle' });
    }));
    render(<App />);
    expect(await screen.findByText(/2 项操作已保存到本机，等待同步到 Bangumi/)).toBeVisible();
  });

  it('lets the user retry or ignore failed operations and close a stale warning', async () => {
    const failed = new Set([7, 8]);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/auth/status') return Response.json({ authenticated: true, username: 'sai', nickname: 'Sai' });
      if (url === '/api/dashboard') return Response.json({
        ...dashboard,
        lastError: failed.size ? 'Bangumi 收藏更新失败' : null,
        syncDiagnostics: {
          incremental: null, full: null, pendingOperations: 0,
          failedOperations: [...failed].map((id) => ({ id, kind: 'set_collection', error: '网络不可用' }))
        }
      });
      if (url === '/api/backlog') return Response.json(emptyBacklog);
      if (url === '/api/operations/7/retry' && init?.method === 'POST') {
        failed.delete(7);
        return Response.json({ queued: true }, { status: 202 });
      }
      if (url === '/api/operations/8' && init?.method === 'DELETE') {
        failed.delete(8);
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);
    expect(await screen.findByText('2 项操作失败')).toBeInTheDocument();
    const view = document.querySelector('[data-view]')!;
    const failures = document.querySelector('.operation-failures')!;
    expect(view.compareDocumentPosition(failures) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await userEvent.click(screen.getByText('2 项操作失败'));
    expect(screen.getByText('操作 #7 失败')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: '关闭同步错误' }));
    expect(screen.queryByText('同步错误：Bangumi 收藏更新失败')).not.toBeInTheDocument();

    const first = screen.getByText('操作 #7 失败').closest<HTMLElement>('.operation-failure')!;
    await userEvent.click(within(first).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(screen.queryByText('操作 #7 失败')).not.toBeInTheDocument());

    const second = screen.getByText('操作 #8 失败').closest<HTMLElement>('.operation-failure')!;
    await userEvent.click(within(second).getByRole('button', { name: '忽略记录' }));
    await waitFor(() => expect(screen.queryByText('操作 #8 失败')).not.toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledWith('/api/operations/7/retry', { method: 'POST' });
    expect(fetchMock).toHaveBeenCalledWith('/api/operations/8', { method: 'DELETE' });
  });

  it('optimistically adds a global search result to the wishlist', async () => {
    let statusRequests = 0;
    let wishlistSaved = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({ authenticated: true, username: 'sai', nickname: 'Sai', lastSyncAt: dashboard.lastSyncAt });
      }
      if (url === '/api/dashboard') return Response.json(dashboard);
      if (url === '/api/backlog') return Response.json(emptyBacklog);
      if (url === '/api/search/anime?q=%E6%B5%8B%E8%AF%95') {
        return Response.json({
          results: [wishlistSaved ? searchResult(451, 1, 'start', '加入补番') : searchResult(451, null, 'add', '加入补番')]
        });
      }
      if (url === '/api/subjects/451/wishlist' && init?.method === 'POST') {
        wishlistSaved = true;
        return Response.json(runningSyncStatus(), { status: 202 });
      }
      if (url === '/api/sync/status') {
        statusRequests += 1;
        return Response.json(statusRequests === 1 ? { ...runningSyncStatus(), state: 'idle' } : completedSyncStatus(1, 0));
      }
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    await userEvent.click(await screen.findByRole('tab', { name: '补番' }));
    await userEvent.type(await screen.findByLabelText('搜索动画'), '测试');
    await userEvent.click(screen.getByRole('button', { name: '搜索' }));
    await userEvent.click(await screen.findByRole('button', { name: '加入想看' }));

    expect(screen.getByRole('button', { name: '已在想看' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '加入补番' })).toBeEnabled();
    expect(fetchMock).toHaveBeenCalledWith('/api/subjects/451/wishlist', { method: 'POST' });

    await waitFor(() => expect(screen.getByRole('button', { name: '立即同步' })).toBeEnabled());
    expect(screen.getByRole('button', { name: '已在想看' })).toBeDisabled();
  });

  it('renders every saved search state and calls only its legal transition', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({
          authenticated: true,
          username: 'sai',
          nickname: 'Sai',
          lastSyncAt: dashboard.lastSyncAt
        });
      }
      if (url === '/api/dashboard') return Response.json(dashboard);
      if (url === '/api/backlog') return Response.json(emptyBacklog);
      if (url === '/api/search/anime?q=%E6%B5%8B%E8%AF%95') {
        return Response.json({
          results: [
            searchResult(451, 1, null, '尚未播出'),
            searchResult(452, 1, 'start', '开始追番'),
            searchResult(453, 1, 'start', '加入补番'),
            searchResult(454, 3, null, '已在看'),
            searchResult(455, 4, 'resume', '恢复补番'),
            searchResult(456, 2, null, '已看过')
          ]
        });
      }
      if (url === '/api/subjects/452/start' && init?.method === 'POST') {
        return Response.json(runningSyncStatus(), { status: 202 });
      }
      if (url === '/api/subjects/453/start' && init?.method === 'POST') {
        return Response.json(runningSyncStatus(), { status: 202 });
      }
      if (url === '/api/sync/status') return Response.json(completedSyncStatus());
      if (url === '/api/subjects/455/resume' && init?.method === 'POST') {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    await userEvent.click(await screen.findByRole('tab', { name: '补番' }));
    await userEvent.type(await screen.findByLabelText('搜索动画'), '测试');
    await userEvent.click(screen.getByRole('button', { name: '搜索' }));

    const seen = await screen.findByText('已看过');
    expect(seen.closest('article')?.querySelector('button')).toBeNull();
    for (const label of ['尚未播出', '已在看']) {
      const buttons = await screen.findAllByRole('button', { name: label });
      expect(buttons.every((button) => button.hasAttribute('disabled'))).toBe(true);
    }

    await userEvent.click(screen.getByRole('button', { name: '开始追番' }));
    await userEvent.click(screen.getByRole('button', { name: '加入补番' }));
    await userEvent.click(screen.getByRole('button', { name: '恢复补番' }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/subjects/452/start', { method: 'POST' });
      expect(fetchMock).toHaveBeenCalledWith('/api/subjects/453/start', { method: 'POST' });
      expect(fetchMock).toHaveBeenCalledWith('/api/subjects/455/resume', { method: 'POST' });
    });
    expect(screen.getAllByRole('button', { name: '已在看' })).toHaveLength(8);
  });

  it.each([false, true])('keeps the search state when a collection transition fails (deferred transitions: %s)', async deferred => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({ authenticated: true, username: 'sai', nickname: 'Sai', lastSyncAt: dashboard.lastSyncAt });
      }
      if (url === '/api/dashboard') return Response.json(dashboard);
      if (url === '/api/backlog') return Response.json(emptyBacklog);
      if (url === '/api/search/anime?q=%E6%B5%8B%E8%AF%95') {
        return Response.json({ results: [searchResult(455, 4, 'resume', '恢复补番')] });
      }
      if (url === '/api/subjects/455/resume' && init?.method === 'POST') {
        return Response.json({ error: 'Bangumi write failed' }, { status: 502 });
      }
      throw new Error(`Unexpected request ${url}`);
    }));

    render(<App />);

    await userEvent.click(await screen.findByRole('tab', { name: '补番' }));
    await userEvent.type(await screen.findByLabelText('搜索动画'), '测试');
    await userEvent.click(screen.getByRole('button', { name: '搜索' }));
    const transitions: Array<() => void> = [];
    if (deferred) Object.defineProperty(document, 'startViewTransition', {
      configurable: true, value: (update: () => void) => { transitions.push(update); }
    });
    await userEvent.click(await screen.findByRole('button', { name: '恢复补番' }));

    expect(await screen.findByText('Bangumi write failed')).toBeInTheDocument();
    act(() => { for (const update of transitions) update(); });
    expect(screen.getByText('Bangumi write failed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '恢复补番' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: '已在看' })).not.toBeInTheDocument();
  });

  it('keeps the successful collection state when the dashboard refresh fails', async () => {
    let dashboardRequests = 0;
    let statusRequests = 0;
    let watchingAdded = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({ authenticated: true, username: 'sai', nickname: 'Sai', lastSyncAt: dashboard.lastSyncAt });
      }
      if (url === '/api/dashboard') {
        dashboardRequests += 1;
        return dashboardRequests === 1
          ? Response.json(dashboard)
          : Response.json({ error: 'Dashboard refresh failed' }, { status: 502 });
      }
      if (url === '/api/backlog') return Response.json(emptyBacklog);
      if (url === '/api/search/anime?q=%E6%B5%8B%E8%AF%95') {
        return Response.json({
          results: [watchingAdded ? searchResult(451, 3, null, '已在看') : searchResult(451, null, 'add', '加入补番')]
        });
      }
      if (url === '/api/subjects/451/watching' && init?.method === 'POST') {
        watchingAdded = true;
        return Response.json(runningSyncStatus(), { status: 202 });
      }
      if (url === '/api/sync/status') {
        statusRequests += 1;
        return Response.json(statusRequests === 1 ? { ...runningSyncStatus(), state: 'idle' } : completedSyncStatus());
      }
      throw new Error(`Unexpected request ${url}`);
    }));

    render(<App />);

    await userEvent.click(await screen.findByRole('tab', { name: '补番' }));
    await userEvent.type(await screen.findByLabelText('搜索动画'), '测试');
    await userEvent.click(screen.getByRole('button', { name: '搜索' }));
    await userEvent.click(await screen.findByRole('button', { name: '加入补番' }));

    expect(await screen.findByText('Dashboard refresh failed', {}, { timeout: 2_500 })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '已在看' }).every((button) => button.hasAttribute('disabled'))).toBe(true);
  });

  it('blocks a built page connected to an older backend until the service is restarted', async () => {
    const meta = document.createElement('meta');
    meta.name = 'bwp-build';
    meta.content = 'a'.repeat(64);
    document.head.append(meta);
    const fetchMock = vi.fn(async () => Response.json({ authenticated: true }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      render(<App />);
      expect(await screen.findByText(/后台.*重新启动/)).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('tab', { name: '今日' })).not.toBeInTheDocument();
    } finally {
      meta.remove();
    }
  });

  it('lets an ordinary device recheck the connection without presenting credential controls', async () => {
    const fetchMock = vi.fn(async () => Response.json({ authenticated: false, canManageAccount: false }));
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    expect(await screen.findByText(/请在管理设备上连接/)).toBeInTheDocument();
    expect(screen.queryByLabelText('个人令牌')).not.toBeInTheDocument();
    expect(screen.queryByText('使用 OAuth 登录')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '刷新连接状态' }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('shows Bangumi OAuth login without a local password gate', async () => {
    let dashboardRequests = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (input.toString() === '/api/auth/status') {
          return Response.json({
            authenticated: false,
            username: null,
            nickname: null,
            lastSyncAt: null,
            configured: true, canManageAccount: true
          });
        }
        if (input.toString() === '/api/dashboard') {
          dashboardRequests += 1;
          return Response.json({ pendingEpisodes: [], subjects: [], lastSyncAt: null, lastError: null });
        }
        throw new Error(`Unexpected request ${input.toString()}`);
      })
    );

    render(<App />);

    expect(await screen.findByRole('heading', { name: '连接 Bangumi' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '获取个人令牌' })).toHaveAttribute('href', 'https://next.bgm.tv/demo/access-token');
    await userEvent.click(screen.getByText('使用 OAuth 登录'));
    expect(screen.getByRole('link', { name: '使用 Bangumi 登录' })).toHaveAttribute('href', '/auth/login');
    expect(screen.queryByLabelText('访问密码')).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: '追番提醒' })).not.toBeInTheDocument();
    expect(dashboardRequests).toBe(0);
  });

  it('connects with a personal token without developer credentials and clears the secret while submitting', async () => {
    let connected = false;
    let finish!: () => void;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/auth/status') return Response.json({ authenticated: connected, canManageAccount: true, username: connected ? 'token-user' : null, nickname: null, lastSyncAt: null, configured: false });
      if (url === '/api/settings/token' && init?.method === 'POST') {
        await new Promise<void>((resolve) => { finish = resolve; });
        connected = true;
        return new Response(null, { status: 204 });
      }
      if (url === '/api/dashboard') return Response.json({ ...dashboard, subjects: [] });
      if (url === '/api/backlog') return Response.json({ today: '2026-11-05', recent: [], active: [], held: [], completed: [], todayTasks: [], futureDays: [], estimatedCompletionDate: null });
      if (url === '/api/sync/status') return Response.json({ state: 'idle' });
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    const input = await screen.findByLabelText('个人令牌');
    expect(input).toHaveAttribute('type', 'password');
    await userEvent.type(input, 'personal-test-token');
    await userEvent.click(screen.getByRole('button', { name: /^连接$/ }));
    expect(input).toHaveValue('');
    expect(input).toBeDisabled();
    expect(fetchMock).toHaveBeenCalledWith('/api/settings/token', expect.objectContaining({ body: JSON.stringify({ accessToken: 'personal-test-token' }) }));
    await act(async () => finish());
    expect(await screen.findByRole('tab', { name: '今日' })).toBeInTheDocument();
    expect(screen.queryByLabelText('个人令牌')).not.toBeInTheDocument();
  });

  it('lets the user configure OAuth before opening Bangumi login', async () => {
    let oauthConfigured = false;
    let dashboardRequests = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/auth/status') {
        return Response.json({
          authenticated: false,
          username: null,
          nickname: null,
          lastSyncAt: null,
          configured: oauthConfigured, canManageAccount: true,
          callbackUrl: 'http://127.0.0.1:3777/auth/callback',
          oauthClientId: oauthConfigured ? 'client-id' : null
        });
      }
      if (url === '/api/dashboard') {
        dashboardRequests += 1;
        return Response.json({ pendingEpisodes: [], subjects: [], lastSyncAt: null, lastError: null });
      }
      if (url === '/api/settings/oauth' && init?.method === 'POST') {
        oauthConfigured = true;
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    expect(await screen.findByRole('heading', { name: '连接 Bangumi' })).toBeInTheDocument();
    expect(screen.getByText('使用 OAuth 登录').closest('details')).not.toHaveAttribute('open');
    await userEvent.click(screen.getByText('使用 OAuth 登录'));
    expect(await screen.findByRole('link', { name: '打开 Bangumi 开发者平台' })).toHaveAttribute('href', 'https://bgm.tv/dev');
    expect(screen.getByText('http://127.0.0.1:3777/auth/callback')).toBeInTheDocument();

    await userEvent.type(await screen.findByLabelText('Bangumi App ID'), 'client-id');
    await userEvent.type(screen.getByLabelText('Bangumi App Secret'), 'client-secret');
    await userEvent.click(screen.getByRole('button', { name: '保存 OAuth 配置' }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/settings/oauth', {
        method: 'POST',
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify({ clientId: 'client-id', clientSecret: 'client-secret' })
      });
    });
    expect(await screen.findByRole('link', { name: '使用 Bangumi 登录' })).toHaveAttribute('href', '/auth/login');
    expect(dashboardRequests).toBe(0);
  });
});

describe('remote connection recovery', () => {
  function server(reconnect = false, canManageAccount = true) {
    let required = reconnect;
    let unavailable = false;
    class SyncEvents {
      static instance: SyncEvents;
      onmessage: ((event: MessageEvent<string>) => void) | null = null;
      constructor() { SyncEvents.instance = this; }
      close() {}
    }
    vi.stubGlobal('EventSource', SyncEvents);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = input.toString();
      if (path === '/api/auth/status') {
        if (unavailable) throw new TypeError('network unavailable');
        return Response.json({ authenticated: true, username: 'remote-user', canManageAccount, nickname: null, lastSyncAt: null, authMode: 'oauth', reauthorizationRequired: required });
      }
      if (path === '/api/dashboard') return Response.json(dashboard);
      if (path === '/api/backlog') return Response.json({ today: '2026-11-09', active: [], recent: [], held: [], completed: [], todayTasks: [], futureDays: [], estimatedCompletionDate: null });
      if (path === '/api/sync/status') return Response.json({ state: 'idle' });
      if (path === '/api/settings/token' && init?.method === 'POST') { required = false; return new Response(null, { status: 204 }); }
      throw new Error(`Unexpected request ${path}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    return { fetchMock, failStatus: () => { unavailable = true; }, requireReconnect: () => { required = true; },
      waitForEvents: () => waitFor(() => expect(SyncEvents.instance?.onmessage).toBeTypeOf('function')),
      emitSyncError: (error = '同步失败') => SyncEvents.instance.onmessage?.({ data: JSON.stringify({ type: 'error', subjectIds: [], error }) } as MessageEvent<string>),
      emitSyncSuccess: () => SyncEvents.instance.onmessage?.({ data: JSON.stringify({ type: 'data', subjectIds: [], scopes: ['dashboard'], syncStatus: { ...completedSyncStatus(0, 0), result: { subjectsSynced: 0, episodesSynced: 0, changedSubjectIds: [] } } }) } as MessageEvent<string>) };
  }

  it('keeps the background failure reason visible and clears it when an unchanged sync recovers', async () => {
    const { emitSyncError, emitSyncSuccess, waitForEvents } = server();
    render(<App />);
    await screen.findByRole('tab', { name: '今日' });
    await waitForEvents();
    vi.useFakeTimers();
    await act(async () => { emitSyncError('Bangumi 请求过于频繁，请稍后重试'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(screen.getByRole('alert')).toHaveTextContent('Bangumi 请求过于频繁，请稍后重试');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await act(async () => { emitSyncSuccess(); });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText('同步完成：0 部番剧，0 集分集')).not.toBeInTheDocument();
  });

  it('does not let an older successful status response hide a new background failure', async () => {
    const { fetchMock, emitSyncError } = server();
    const normalFetch = fetchMock.getMockImplementation()!;
    let finishStatus!: (response: Response) => void;
    fetchMock.mockImplementation((input, init) => input.toString() === '/api/sync/status'
      ? new Promise<Response>((resolve) => { finishStatus = resolve; })
      : normalFetch(input, init));
    render(<App />);
    await screen.findByRole('tab', { name: '今日' });
    await waitFor(() => expect(finishStatus).toBeDefined());
    await act(async () => { emitSyncError('Bangumi 请求超时，请稍后重试'); });
    await act(async () => { finishStatus(Response.json(completedSyncStatus())); });
    expect(screen.getByRole('alert')).toHaveTextContent('Bangumi 请求超时，请稍后重试');
  });

  it('renews the local session after a closed event stream and catches up without replaying writes', async () => {
    const { fetchMock } = server();
    const streams: Stream[] = [];
    class Stream {
      onerror?: () => void;
      onopen?: () => void;
      close = vi.fn();
      constructor() { streams.push(this); }
    }
    vi.stubGlobal('EventSource', Stream);
    const { unmount } = render(<App />);
    await waitFor(() => expect(streams).toHaveLength(1));
    const count = (path: string) => fetchMock.mock.calls.filter(([url]) => url === path).length;
    const authReads = count('/api/auth/status');
    const statusReads = count('/api/sync/status');
    const dashboardReads = count('/api/dashboard');
    vi.useFakeTimers();
    await act(async () => {
      streams[0].onerror?.();
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(streams[0].close).toHaveBeenCalledOnce();
    expect(count('/api/auth/status')).toBe(authReads + 1);
    expect(streams).toHaveLength(2);
    await act(async () => { streams[1].onopen?.(); });
    expect(count('/api/dashboard')).toBeGreaterThan(dashboardReads);
    expect(count('/api/sync/status')).toBe(statusReads + 1);
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    streams[1].onerror?.();
    unmount();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(streams).toHaveLength(2);
  });

  it('keeps a manual sync accepted while the event stream reconnects', async () => {
    const { fetchMock } = server();
    const normalFetch = fetchMock.getMockImplementation()!;
    let accept!: (response: Response) => void;
    fetchMock.mockImplementation((input, init) => input === '/api/sync'
      ? new Promise<Response>((resolve) => { accept = resolve; })
      : normalFetch(input, init));
    const streams: { onerror?: () => void; onopen?: () => void }[] = [];
    vi.stubGlobal('EventSource', class {
      onopen?: () => void;
      constructor() { streams.push(this); }
      close() {}
    });
    render(<App />);
    await waitFor(() => expect(streams).toHaveLength(1));
    vi.useFakeTimers();
    await act(async () => {
      streams[0].onerror?.();
      await vi.advanceTimersByTimeAsync(1500);
    });
    fireEvent.click(screen.getByRole('button', { name: '立即同步' }));
    await act(async () => { streams[1].onopen?.(); });
    await act(async () => { accept(Response.json({ ...runningSyncStatus(), totalSubjects: 4 }, { status: 202 })); });
    expect(screen.getByRole('button', { name: '同步中 0/4' })).toBeDisabled();
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/sync')).toHaveLength(1);
  });

  it('does not independently poll connection state while no sync runs', async () => {
    vi.useFakeTimers();
    const { fetchMock } = server();
    render(<App />);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(screen.getByRole('tab', { name: '今日' })).toBeInTheDocument();
    const count = fetchMock.mock.calls.filter(([url]) => url === '/api/auth/status').length;
    await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000); });
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/auth/status')).toHaveLength(count);
  });

  it('lets keyboard users enter and dismiss connection settings from the header', async () => {
    server();
    render(<App />);
    const trigger = await screen.findByRole('button', { name: 'Bangumi 连接设置' });
    await userEvent.click(trigger);
    expect(screen.getByRole('button', { name: '关闭连接设置' })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('region', { name: 'Bangumi 连接' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('shows shared connection details without the personal token form even when reauthorization is required', async () => {
    server(true, false);
    render(<App />);
    const panel = await screen.findByRole('region', { name: 'Bangumi 连接' });
    expect(within(panel).getByText(/管理设备/)).toBeInTheDocument();
    expect(within(panel).queryByLabelText('个人令牌')).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '今日' })).toBeInTheDocument();
  });

  it('allows updating the credential in the current browser while the old session is still active', async () => {
    const { fetchMock } = server();
    const originalUrl = window.location.href;
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Bangumi 连接设置' }));
    const panel = screen.getByRole('region', { name: 'Bangumi 连接' });
    expect(within(panel).getByRole('link', { name: '获取个人令牌' })).toHaveAttribute('href', 'https://next.bgm.tv/demo/access-token');
    await userEvent.type(within(panel).getByLabelText('个人令牌'), 'replacement-personal-token');
    await userEvent.click(within(panel).getByRole('button', { name: '连接' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Bangumi 连接' })).not.toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledWith('/api/settings/token', expect.objectContaining({ body: JSON.stringify({ accessToken: 'replacement-personal-token' }) }));
    expect(window.location.href).toBe(originalUrl);
    expect(screen.getByRole('tab', { name: '今日' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('shows in-page recovery for a revoked refresh credential without requiring a localhost callback', async () => {
    server(true);
    render(<App />);
    const panel = await screen.findByRole('region', { name: 'Bangumi 连接' });
    expect(within(panel).getByLabelText('个人令牌')).toHaveAttribute('type', 'password');
    expect(within(panel).queryByRole('link', { name: '使用 Bangumi 登录' })).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '今日' })).toBeInTheDocument();
  });

  it('does not discard the current page when a background connection check has a network failure', async () => {
    const { failStatus, emitSyncError, waitForEvents } = server();
    render(<App />);
    await screen.findByRole('tab', { name: '今日' });
    await waitForEvents();
    failStatus();
    await act(async () => { emitSyncError(); });
    expect(screen.getByRole('tab', { name: '今日' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '连接 Bangumi' })).not.toBeInTheDocument();
  });

  it('offers remote recovery after the background service discovers a revoked authorization', async () => {
    const { requireReconnect, emitSyncError, waitForEvents } = server();
    render(<App />);
    await screen.findByRole('tab', { name: '今日' });
    await waitForEvents();
    expect(screen.queryByRole('region', { name: 'Bangumi 连接' })).not.toBeInTheDocument();
    requireReconnect();
    await act(async () => { emitSyncError(); });
    expect(await screen.findByRole('region', { name: 'Bangumi 连接' })).toBeInTheDocument();
  });
});
