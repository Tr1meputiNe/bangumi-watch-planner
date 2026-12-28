// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WatchingView from '../../src/client/views/WatchingView.js';
import type { BacklogData, DashboardData, DashboardSubject, EpisodeRow } from '../../src/server/types.js';

const media = vi.hoisted(() => ({
  available: false,
  canManage: undefined as boolean | undefined,
  files: [] as Array<{ subjectId: number; episodeId: number; title: string; episode: number; ready: boolean; progress: number; watched: boolean }>,
  find(subjectId: number, episodeId: number) {
    return media.files.find((file) => file.subjectId === subjectId && file.episodeId === episodeId);
  },
  refresh: vi.fn(async () => {}),
  manage: vi.fn(),
  play: vi.fn()
}));
vi.mock('../../src/client/Media.js', () => ({ useMedia: () => media }));

const episode = (id = 11): EpisodeRow => ({
  id, subjectId: 1, subjectName: 'Original title', subjectNameCn: '测试番剧',
  subjectUrl: 'https://bgm.tv/subject/1', episodeType: 0, sort: id - 10, ep: id - 10,
  name: 'Episode', nameCn: `第 ${id - 10} 话`, airdate: '2026-07-08', airTime: '22:30',
  collectionType: 0, dismissedAt: null, snoozedUntil: null
});
const subject: DashboardSubject = {
  id: 1, name: 'Original title', nameCn: '测试番剧', eps: 12, epStatus: 0,
  image: null, url: 'https://bgm.tv/subject/1', collectionType: 3, plannerMode: 'seasonal',
  seasonKey: '2026-07', seasonKind: 'new', airYear: 2026, totalEpisodesKnown: true, completedAt: null,
  nextEpisode: episode(), mainEpisodes: [episode(), episode(12)], progressEpisodes: [episode(), episode(12)],
  unwatchedMainEpisodeCount: 2, unwatchedProgressEpisodeCount: 2, unwatchedMainEpisodes: [episode(), episode(12)]
};
const dashboard: DashboardData = { subjects: [subject], pendingEpisodes: [episode(), episode(12)], lastSyncAt: null, lastError: null };
const backlog: BacklogData = {
  today: '2026-07-08', todayTasks: [], futureDays: [], active: [subject], held: [], completed: [], estimatedCompletionDate: null,
  recent: [{ ...subject, id: 2, nameCn: '最近看的旧番', plannerMode: 'backlog',
    nextEpisode: { ...episode(22), subjectId: 2, ep: 2 }, progressEpisodes: [{ ...episode(22), subjectId: 2, ep: 2 }] }]
};
const props = { dashboard, disabled: false, onChanged: vi.fn(async () => {}), onError: vi.fn() };

afterEach(() => { media.available = false; media.canManage = undefined; media.files = []; vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('WatchingView', () => {
  it('offers local playback without subscription controls on Today and Watching', async () => {
    media.available = true;
    media.canManage = false;
    const file = { subjectId: 1, episodeId: 11, title: '测试番剧', episode: 1, ready: true, progress: 1, watched: false };
    const { rerender } = render(<WatchingView {...props} mode="today" />);
    expect(screen.queryByText('下载与订阅')).toBeNull();
    media.files = [file];
    rerender(<WatchingView {...props} mode="today" />);
    await userEvent.click(screen.getByRole('button', { name: '外部播放' }));
    expect(media.play).toHaveBeenCalledExactlyOnceWith(file);
    await userEvent.click(screen.getByRole('button', { name: /更多操作/ }));
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: '本地文件' })).toBeVisible();
    rerender(<WatchingView {...props} mode="watching" />);
    expect(screen.getByRole('button', { name: '本地文件' })).toBeVisible();
    expect(screen.queryByRole('button', { name: /下载与订阅/ })).toBeNull();
  });

  it('previews a check on every mark control without committing on hover, focus or a cancelled touch', async () => {
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    render(<WatchingView {...props} mode="today" backlog={backlog} />);
    const marks = screen.getAllByRole('button', { name: '已看' });
    expect(marks).toHaveLength(2);
    for (const mark of marks) {
      await userEvent.hover(mark);
      mark.focus();
      fireEvent.pointerDown(mark, { pointerType: 'touch' });
      expect(mark).toHaveAttribute('data-touching', 'true');
      fireEvent.pointerCancel(mark);
      expect(mark).not.toHaveAttribute('data-touching');
      expect(mark.querySelector('svg[aria-hidden="true"] path')).toBeInTheDocument();
      expect(mark).toHaveAttribute('aria-busy', 'false');
    }
    expect(request).not.toHaveBeenCalled();
    expect(props.onChanged).not.toHaveBeenCalled();
  });

  it('shows recent viewing instead of planned backlog tasks and opens the full library', async () => {
    const onOpenBacklog = vi.fn();
    render(<WatchingView {...props} mode="today" backlog={backlog} onOpenBacklog={onOpenBacklog} />);
    expect(screen.getByRole('heading', { name: '今日追番', level: 1 })).toBeInTheDocument();
    expect(screen.getByLabelText('接着看')).toHaveTextContent('最近看的旧番');
    expect(within(screen.getByLabelText('接着看')).getByText('最').closest('a')).toHaveAccessibleName('最近看的旧番');
    expect(screen.queryByText('今日补番')).not.toBeInTheDocument();
    expect(screen.queryByText('换一部')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '全部补番' }));
    expect(onOpenBacklog).toHaveBeenCalledOnce();
  });

  it('keeps the series in Today when marking one recent episode and supports undo', async () => {
    const request = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', request);
    render(<WatchingView {...props} mode="today" backlog={backlog} />);
    const recent = within(screen.getByLabelText('接着看'));
    expect(screen.queryByRole('button', { name: /查看.*集数/ })).not.toBeInTheDocument();
    await userEvent.click(recent.getByRole('button', { name: '已看' }));
    expect(request).toHaveBeenCalledWith('/api/episodes/22/watched', { method: 'POST' });
    expect(recent.getByText('最近看的旧番')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '撤销' }));
    expect(request).toHaveBeenCalledWith('/api/episodes/22/unwatched', { method: 'POST' });
    expect(recent.getByText('最近看的旧番')).toBeInTheDocument();
    expect(props.onChanged).toHaveBeenCalledTimes(2);
  });

  it('keeps inline backlog grids stable as progress advances, reorders or finishes', async () => {
    const request = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', request);
    function series(id: number, seen: number): DashboardSubject {
      const rows = Array.from({ length: 40 }, (_, i) => ({
        ...episode(i + 11), id: id * 100 + i + 1, subjectId: id, collectionType: i < seen ? 2 : 0
      }));
      return { ...subject, id, nameCn: '补番' + id, plannerMode: 'backlog', eps: rows.length,
        progressEpisodes: rows, mainEpisodes: rows, nextEpisode: rows[seen] ?? null, collectionType: seen === 40 ? 2 : 3 };
    }
    const first = series(2, 3);
    function show(seen: number) {
      const item = series(3, seen);
      const active = seen === 40 ? [first] : seen === 20 ? [first, item] : [item, first];
      return <WatchingView {...props} mode="today" backlog={{ ...backlog, active, recent: active, completed: seen === 40 ? [item] : [] }} />;
    }
    const { rerender } = render(show(20));
    const recent = within(screen.getByLabelText('接着看'));
    const grid = recent.getByLabelText('补番3集数进度');
    expect(grid.querySelectorAll('button')).toHaveLength(40);
    expect(grid.querySelector('[aria-current="step"]')).toHaveTextContent('21');
    expect(screen.getByLabelText('今日追番').querySelector('.watch-progress-grid')).toBeNull();
    await userEvent.click(within(grid).getByRole('button', { name: '补番3 第 23 集 标为看过' }));
    expect(request).toHaveBeenCalledWith('/api/subjects/3/watched-through', expect.objectContaining({ body: JSON.stringify({ episodeId: 323 }) }));
    rerender(show(23));
    expect(recent.getAllByLabelText(/集数进度/)[1]).toBe(grid);
    expect(grid.querySelector('[aria-current="step"]')).toHaveTextContent('24');
    await userEvent.click(within(grid).getByRole('button', { name: '补番3 第 23 集 取消看过' }));
    expect(request).toHaveBeenCalledWith('/api/episodes/323/unwatched', { method: 'POST' });
    rerender(show(22));
    expect(grid.querySelector('[aria-current="step"]')).toHaveTextContent('23');
    await userEvent.click(within(grid).getByRole('button', { name: '补番3 第 40 集 标为看过' }));
    rerender(show(40));
    expect(recent.getByLabelText('补番3集数进度')).toBe(grid);
    expect(grid.querySelector('[aria-current]')).toBeNull();
    expect(recent.getByText('已看完')).toBeInTheDocument();
    expect(grid.querySelectorAll('[aria-pressed="true"]')).toHaveLength(40);
    await userEvent.click(within(grid).getByRole('button', { name: '补番3 第 40 集 取消看过' }));
    rerender(show(39));
    expect(grid.querySelector('[aria-current="step"]')).toHaveTextContent('40');
  });

  it('records through the tapped episode, shows the remaining batch and only undoes newly watched episodes', async () => {
    const request = vi.fn(async (url: string) => url.endsWith('/watched-through')
      ? Response.json({ episodeIds: [11, 13, 14] }) : new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', request);
    const pendingEpisodes = [11, 13, 14, 15, 16, 17].map(episode);
    render(<WatchingView {...props} mode="today" dashboard={{ ...dashboard, pendingEpisodes }} />);
    const feed = within(screen.getByLabelText('今日追番'));
    await userEvent.click(feed.getByRole('button', { name: /选集/ }));
    const picker = within(screen.getByRole('dialog'));
    const grid = picker.getByLabelText('测试番剧集数进度');
    expect(grid).toHaveClass('watch-progress-grid');
    expect(within(grid).getAllByRole('button').map(button => button.textContent)).toEqual(['01', '03', '04', '05', '06', '07']);
    expect(picker.queryByText(/之前的正片|未就绪|第 4 话/)).toBeNull();
    expect(picker.queryByRole('button', { name: '播放' })).toBeNull();
    await userEvent.click(picker.getByRole('button', { name: /看到第 4 集/ }));
    expect(request).toHaveBeenCalledExactlyOnceWith('/api/subjects/1/watched-through',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ episodeId: 14, includeChanges: true }) }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(feed.getByText('第 5 集')).toBeInTheDocument();
    expect(feed.getByRole('button', { name: /选集/ })).toHaveTextContent('3 集待看');
    expect(screen.getByText('测试番剧 · 看到第 4 集')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '撤销' }));
    expect(request).toHaveBeenLastCalledWith('/api/subjects/1/unwatched',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ episodeIds: [11, 13, 14] }) }));
    expect(feed.getByText('第 1 集')).toBeInTheDocument();
    expect(feed.getByRole('button', { name: /选集/ })).toHaveTextContent('6 集待看');
    expect(props.onChanged).toHaveBeenCalledTimes(2);
  });

  it('removes a finished release against a stale feed and shows a later rollback', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ episodeIds: [11, 12] })));
    const { rerender } = render(<WatchingView {...props} mode="today" backlog={backlog} />);
    const feed = within(screen.getByLabelText('今日追番'));
    await userEvent.click(feed.getByRole('button', { name: /选集/ }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /看到第 2 集/ }));
    expect(feed.queryByRole('article')).not.toBeInTheDocument();
    rerender(<WatchingView {...props} mode="today" backlog={backlog} dashboard={{ ...dashboard, pendingEpisodes: [] }} />);
    rerender(<WatchingView {...props} mode="today" backlog={backlog} />);
    expect(feed.getByRole('button', { name: /选集/ })).toHaveTextContent('2 集待看');
  });

  it('leaves a release unchanged after a failed watched-through request', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: '记录失败' }, { status: 503 })));
    render(<WatchingView {...props} mode="today" backlog={backlog} />);
    const feed = within(screen.getByLabelText('今日追番'));
    await userEvent.click(feed.getByRole('button', { name: /选集/ }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /看到第 2 集/ }));
    expect(props.onError).toHaveBeenCalledWith('记录失败');
    expect(feed.getByRole('button', { name: /选集/ })).toHaveTextContent('2 集待看');
    expect(screen.queryByRole('button', { name: '撤销' })).not.toBeInTheDocument();
  });

  it('groups by subject across air dates, advances a single episode at a time and restores it on undo', async () => {
    const request = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', request);
    const batch = Array.from({ length: 7 }, (_, i) => episode(i + 11));
    const pendingEpisodes = [{ ...episode(18), airdate: '2026-07-15' }, { ...episode(19), subjectId: 2 }, ...batch];
    render(<WatchingView {...props} mode="today" dashboard={{ ...dashboard, pendingEpisodes }} />);
    const feed = within(screen.getByLabelText('今日追番'));
    expect(feed.getAllByRole('article')).toHaveLength(2);
    const poster = within(feed.getAllByRole('article')[0]);
    expect(poster.getByRole('button', { name: /选集/ })).toHaveTextContent('8 集待看');
    await userEvent.click(poster.getByRole('button', { name: /选集/ }));
    expect(within(screen.getByRole('dialog')).getAllByRole('button', { name: /看到第/ }).map(button => button.textContent))
      .toEqual(['01', '02', '03', '04', '05', '06', '07', '08']);
    await userEvent.click(screen.getByRole('button', { name: '关闭' }));
    await userEvent.click(poster.getByRole('button', { name: '已看' }));
    expect(request).toHaveBeenCalledExactlyOnceWith('/api/episodes/11/watched', { method: 'POST' });
    expect(poster.getByRole('button', { name: /选集/ })).toHaveTextContent('7 集待看');
    expect(poster.getByText('第 2 集')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '撤销' }));
    expect(poster.getByText('第 1 集')).toBeInTheDocument();
    expect(poster.getByRole('button', { name: /选集/ })).toHaveTextContent('8 集待看');
  });

  it('targets the chosen local file and removes the poster only after the last unwatched episode', async () => {
    media.available = true;
    const file = { subjectId: 1, episodeId: 12, title: '测试番剧', episode: 2, ready: true, progress: 1, watched: false };
    media.files = [file];
    const request = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', request);
    render(<WatchingView {...props} mode="today" />);
    const feed = within(screen.getByLabelText('今日追番'));
    await userEvent.click(feed.getByRole('button', { name: /选集/ }));
    const picker = within(screen.getByRole('dialog'));
    expect(picker.getByRole('button', { name: /看到第 2 集/ })).toHaveTextContent('02');
    await userEvent.click(picker.getByRole('button', { name: '播放' }));
    expect(picker.getByRole('button', { name: /播放第 1 集/ })).toBeDisabled();
    await userEvent.click(picker.getByRole('button', { name: /播放第 2 集/ }));
    expect(media.play).toHaveBeenCalledExactlyOnceWith(file);
    expect(request).not.toHaveBeenCalled();
    expect(feed.getByText('第 1 集')).toBeInTheDocument();
    await userEvent.click(feed.getByRole('button', { name: /更多操作/ }));
    await userEvent.click(feed.getByRole('button', { name: '明天再看' }));
    expect(request).toHaveBeenCalledExactlyOnceWith('/api/reminders/11/tomorrow', { method: 'POST' });
    expect(feed.getByRole('button', { name: '外部播放' })).toBeInTheDocument();
    await userEvent.click(feed.getByRole('button', { name: '已看' }));
    expect(feed.queryByRole('article')).not.toBeInTheDocument();
  });

  it('displays a preview while the original is pending and keeps it on failure', () => {
    const image = 'https://lain.bgm.tv/r/400/pic/cover/c/63/4e/357961_RtPiz.jpg';
    const high = 'https://lain.bgm.tv/pic/cover/l/63/4e/357961_RtPiz.jpg';
    render(<WatchingView {...props} mode="today" dashboard={{ ...dashboard, subjects: [{ ...subject, image }], pendingEpisodes: [episode()] }} />);
    const covers = () => screen.getByLabelText('今日追番').querySelectorAll('img');
    const preview = covers()[0];
    expect(preview).toHaveAttribute('src', '/api/images/cover?url=' + encodeURIComponent(image));
    expect(covers()[1]).toHaveAttribute('src', '/api/images/cover?url=' + encodeURIComponent(high));
    fireEvent.error(covers()[1]);
    expect(covers()[1]).toHaveAttribute('src', high);
    fireEvent.error(covers()[1]);
    expect(covers()).toHaveLength(1);
    expect(covers()[0]).toBe(preview);
  });

  it('does not re-add a removed seasonal episode to continue watching from a local file', async () => {
    media.available = true;
    media.files = [{ subjectId: 1, episodeId: 11, title: '测试番剧', episode: 1, ready: true, progress: 1, watched: false }];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
    const data = { ...backlog, active: [], recent: [] };
    const { rerender } = render(<WatchingView {...props} mode="today" backlog={data} />);
    await userEvent.click(within(screen.getByLabelText('今日追番')).getAllByRole('button', { name: '已看' })[0]);
    rerender(<WatchingView {...props} mode="today" backlog={data} dashboard={{ ...dashboard, pendingEpisodes: [episode(12)] }} />);
    expect(within(screen.getByLabelText('接着看')).queryByText('测试番剧')).not.toBeInTheDocument();
  });

  it('leaves the episode in Today on write failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: '提交未成功' }, { status: 503 })));
    render(<WatchingView {...props} mode="today" backlog={backlog} />);
    const feed = within(screen.getByLabelText('今日追番'));
    await userEvent.click(feed.getAllByRole('button', { name: '已看' })[0]);
    expect(props.onError).toHaveBeenCalledWith('提交未成功');
    expect(feed.getByRole('button', { name: /选集/ })).toHaveTextContent('2 集待看');
    expect(feed.getAllByRole('button', { name: '已看' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: '撤销' })).not.toBeInTheDocument();
  });

  it('filters by local readiness and plays only the correct file, with no duplicate continuation', async () => {
    media.available = true;
    const file = { subjectId: 1, episodeId: 11, title: '测试番剧', episode: 1, ready: true, progress: 1, watched: false };
    media.files = [file, { ...file, episodeId: 12, episode: 2, ready: false, progress: 0.45 }];
    render(<WatchingView {...props} mode="today" backlog={{ ...backlog, recent: [] }} />);
    await userEvent.click(screen.getByRole('button', { name: /选集/ }));
    const picker = within(screen.getByRole('dialog'));
    expect(picker.getByRole('button', { name: /看到第 2 集/ })).toHaveTextContent(/^02$/);
    expect(picker.queryByText('下载中 45%')).toBeNull();
    await userEvent.click(picker.getByRole('button', { name: '播放' }));
    expect(picker.getByRole('button', { name: /播放第 2 集/ })).toBeDisabled();
    await userEvent.click(picker.getByRole('button', { name: '进度' }));
    expect(picker.getByRole('button', { name: /看到第 2 集/ })).toBeEnabled();
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '关闭' }));
    expect(within(screen.getByLabelText('接着看')).queryByText('测试番剧')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /可播放/ }));
    const feed = within(screen.getByLabelText('今日追番'));
    expect(feed.getAllByRole('article')).toHaveLength(1);
    await userEvent.click(feed.getByRole('button', { name: '外部播放' }));
    expect(media.play).toHaveBeenCalledWith(file);
    await userEvent.click(screen.getByRole('button', { name: /未就绪/ }));
    expect(feed.queryByRole('button', { name: '外部播放' })).not.toBeInTheDocument();
    expect(feed.getByText('下载中 45%')).toBeInTheDocument();
  });

  it('uses backlog progress for continuation and opens the next local file without a browser timestamp', async () => {
    media.available = true;
    const file = { subjectId: 2, episodeId: 22, title: '最近看的旧番', episode: 2, ready: true, progress: 1, watched: false };
    media.files = [file];
    const data = { ...backlog, active: backlog.recent!, recent: [] };
    const { rerender } = render(<WatchingView {...props} mode="today" backlog={data} />);
    const recent = within(screen.getByLabelText('接着看'));
    expect(recent.queryByText('最近看的旧番')).not.toBeInTheDocument();
    rerender(<WatchingView {...props} mode="today" backlog={backlog} />);
    expect(recent.getByText(/下一集 2/)).toBeInTheDocument();
    await userEvent.click(recent.getByRole('button', { name: /播放最近看的旧番/ }));
    expect(media.play).toHaveBeenCalledWith(file);
  });

  it('shows a retryable viewing-history error instead of an endless loading state', async () => {
    let finish!: () => void;
    const onRetryBacklog = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    render(<WatchingView {...props} mode="today" backlog={null} backlogError="观看记录暂时不可用" onRetryBacklog={onRetryBacklog} />);
    const section = screen.getByLabelText('接着看');
    expect(within(section).getByRole('alert')).toHaveTextContent('观看记录暂时不可用');
    expect(within(section).queryByText('正在加载观看记录。')).not.toBeInTheDocument();
    const retry = within(section).getByRole('button', { name: '重试观看记录' });
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(onRetryBacklog).toHaveBeenCalledOnce();
    expect(retry).toBeDisabled();
    await act(async () => finish());
    await waitFor(() => expect(retry).toBeEnabled());
  });

  it('does not invent recent viewing from the active library', () => {
    render(<WatchingView {...props} mode="today" backlog={{ ...backlog, recent: [] }} />);
    expect(screen.getByLabelText('接着看')).not.toHaveTextContent('测试番剧');
    expect(screen.getByLabelText('接着看')).toHaveTextContent('暂无最近观看');
  });

  it('shows failed reminder actions in the open menu and allows retrying', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ error: '无法保存提醒' }, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 })));
    render(<WatchingView {...props} mode="today" backlog={backlog} />);
    await userEvent.click(within(screen.getByLabelText('今日追番')).getByRole('button', { name: /更多操作/ }));
    const menu = within(screen.getByRole('dialog'));
    await userEvent.click(menu.getByRole('button', { name: '明天再看' }));
    expect(await menu.findByRole('alert')).toHaveTextContent('无法保存提醒');
    await userEvent.click(menu.getByRole('button', { name: '明天再看' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it.each(['已看', '明天再看', '忽略'])('shows feedback only on the pressed %s button and locks other progress actions', async (label) => {
    let finish!: () => void;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { finish = () => resolve(new Response(null, { status: 204 })); }));
    vi.stubGlobal('fetch', fetchMock);
    render(<WatchingView {...props} mode="today" backlog={backlog} />);
    const section = screen.getByLabelText('今日追番');
    const recent = within(screen.getByLabelText('接着看')).getByRole('button', { name: '已看' });
    if (label !== '已看') fireEvent.click(within(section).getAllByRole('button', { name: /更多操作/ })[0]);
    const button = within(section).getAllByRole('button', { name: label })[0];
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.click(recent);
    expect(recent).toBeDisabled();
    expect(within(section).getByRole('button', { busy: true })).toBe(button);
    expect(button).toHaveTextContent('处理中');
    expect(fetchMock).toHaveBeenCalledOnce();
    await act(async () => finish());
    await waitFor(() => expect(recent).toBeEnabled());
  });

  it('retries a failed RSS read without submitting or discarding a separate progress view', async () => {
    const fetchMock = vi.fn(async (path: string) => {
      if (path.endsWith('/mikan')) return Response.json({ candidates: [] });
      if (path.endsWith('/episodes')) return Response.json({ episodes: [episode()] });
      if (fetchMock.mock.calls.length === 2) return Response.json({ error: '订阅暂时离线' }, { status: 503 });
      return Response.json({ available: true, binding: null, items: [] });
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<WatchingView {...props} mode="watching" />);
    await userEvent.click(screen.getByRole('button', { name: '查看测试番剧集数' }));
    const gridButton = await screen.findByRole('button', { name: '测试番剧 第 1 集 标为看过' });
    expect(gridButton).toHaveAttribute('aria-current', 'step');
    await userEvent.click(screen.getByRole('button', { name: '测试番剧 下载与订阅' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('订阅暂时离线');
    await userEvent.click(screen.getByRole('button', { name: '重试连接' }));
    expect(await screen.findByRole('button', { name: '保存订阅规则' })).toBeDisabled();
    expect(gridButton).toBeEnabled();
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([
      '/api/subjects/1/episodes', '/api/subjects/1/rss', '/api/subjects/1/rss', '/api/subjects/1/mikan'
    ]);
  });

  it('keeps an explicit retry when loading the episode grid fails', async () => {
    let requests = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      requests += 1;
      return requests === 1 ? Response.json({ error: '暂时离线' }, { status: 503 }) : Response.json({ episodes: [episode()] });
    }));
    render(<WatchingView {...props} mode="watching" />);
    await userEvent.click(screen.getByRole('button', { name: '查看测试番剧集数' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('暂时离线');
    await userEvent.click(screen.getByRole('button', { name: '重试加载集数' }));
    expect(await screen.findByRole('button', { name: '测试番剧 第 1 集 标为看过' })).toBeInTheDocument();
  });

  it('ignores older episode responses after a newer refresh succeeds', async () => {
    let resolveFirst!: (response: Response) => void;
    let count = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      count += 1;
      if (count === 1) return new Promise<Response>((resolve) => { resolveFirst = resolve; });
      return Response.json({ episodes: [{ ...episode(), collectionType: 2 }] });
    }));
    const { rerender } = render(<WatchingView {...props} mode="watching" />);
    await userEvent.click(screen.getByRole('button', { name: '查看测试番剧集数' }));
    rerender(<WatchingView {...props} mode="watching" refreshVersion={1} />);
    expect(await screen.findByRole('button', { name: '测试番剧 第 1 集 取消看过' })).toBeInTheDocument();
    await act(async () => resolveFirst(Response.json({ episodes: [episode()] })));
    expect(screen.getByRole('button', { name: '测试番剧 第 1 集 取消看过' })).toBeInTheDocument();
  });

  it('updates the date when a page remains open past midnight in Shanghai', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-08T15:59:59Z'));
    render(<WatchingView {...props} mode="today" backlog={backlog} />);
    expect(screen.getByText(/7月8日/)).toBeInTheDocument();
    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(screen.getByText(/7月9日/)).toBeInTheDocument();
  });

  it('renders an empty state for an empty watching collection', () => {
    render(<WatchingView {...props} mode="watching" dashboard={{ ...dashboard, subjects: [], pendingEpisodes: [] }} />);
    expect(screen.getByText('暂无正在追的新番。')).toBeInTheDocument();
  });
});
