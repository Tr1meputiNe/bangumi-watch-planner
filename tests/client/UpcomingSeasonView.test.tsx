// @vitest-environment jsdom
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import UpcomingSeasonView from '../../src/client/views/UpcomingSeasonView.js';
import type { UpcomingSeasonData } from '../../src/server/types.js';

describe('UpcomingSeasonView', () => {
  it('can switch away from the default quarter and browse unmatched titles without a wishlist write', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('?offset=0')) return Response.json({ seasonKey: '2026Q3', available: true, items: [
        { ...upcomingData().items[0], nameCn: '夏季预告', id: null, action: null, actionLabel: '在 Bangumi 搜索', url: 'https://bgm.tv/subject_search/test?cat=2' }
      ] });
      return Response.json(upcomingData());
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<UpcomingSeasonView disabled={false} refreshVersion={0} onSyncStarted={vi.fn()} onError={vi.fn()} />);
    await screen.findByRole('heading', { name: '2026 秋季新番' });
    await userEvent.click(screen.getByRole('button', { name: /本季/ }));
    expect(await screen.findByRole('heading', { name: '2026 夏季新番' })).toBeVisible();
    expect(screen.getByText('夏季预告')).toBeVisible();
    expect(screen.queryByRole('button', { name: '加入想看' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: '在 Bangumi 搜索' })).toHaveAttribute('href', 'https://bgm.tv/subject_search/test?cat=2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('ignores a late quarter response and keeps the selected season when filtering', async () => {
    let finish!: (response: Response) => void;
    const slow = new Promise<Response>((resolve) => { finish = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('offset=0')) return slow;
      if (String(input).endsWith('offset=2')) return Response.json({ ...upcomingData(), seasonKey: '2027Q1', stale: true });
      return Response.json(upcomingData());
    }));
    render(<UpcomingSeasonView disabled={false} refreshVersion={0} onSyncStarted={vi.fn()} onError={vi.fn()} />);
    await screen.findByRole('heading', { name: '2026 秋季新番' });
    await userEvent.click(screen.getByRole('button', { name: /本季/ }));
    await userEvent.click(screen.getByRole('button', { name: /再下一季/ }));
    await act(async () => finish(Response.json({ ...upcomingData(), seasonKey: '2026Q3' })));
    expect(await screen.findByRole('heading', { name: '2027 冬季新番' })).toBeVisible();
    expect(screen.getByText(/上次获取的片单/)).toBeVisible();
    await userEvent.type(screen.getByRole('searchbox'), '新番一');
    expect(screen.queryByText('新番二')).not.toBeInTheDocument();
  });

  it('keeps a known premiere date visible when the broadcast hour is unknown', async () => {
    const data = upcomingData();
    data.items[0].airTime = '';
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(data)));
    render(<UpcomingSeasonView disabled={false} refreshVersion={0} onSyncStarted={vi.fn()} onError={vi.fn()} />);

    expect(await screen.findByText('首播 10月5日 · 时间待定')).toBeInTheDocument();
  });

  it('offers retry after a failed initial request without claiming the list is empty', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ error: '下季读取失败' }, { status: 502 }))
      .mockResolvedValueOnce(Response.json(upcomingData())));
    render(<UpcomingSeasonView disabled={false} refreshVersion={0} onSyncStarted={vi.fn()} onError={vi.fn()} />);

    expect(await screen.findByRole('alert')).toHaveTextContent('下季读取失败');
    expect(screen.queryByText('暂时没有由 Bangumi 确认的下季度新番。')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '重试下季新番' }));
    expect(await screen.findByRole('button', { name: '加入想看' })).toBeInTheDocument();
  });

  it('keeps a pending mutation through refresh and restores its action on failure', async () => {
    let resolveAction!: (response: Response) => void;
    const actionResponse = new Promise<Response>((resolve) => { resolveAction = resolve; });
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') return actionResponse;
      return Response.json(upcomingData());
    });
    vi.stubGlobal('fetch', fetchMock);
    const props = { disabled: false, onSyncStarted: vi.fn(), onError: vi.fn() };
    const view = render(<UpcomingSeasonView {...props} refreshVersion={0} />);
    await userEvent.click(await screen.findByRole('button', { name: '加入想看' }));
    view.rerender(<UpcomingSeasonView {...props} refreshVersion={1} />);
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, init]) => !init?.method)).toHaveLength(2));
    expect(screen.queryByRole('button', { name: '加入想看' })).not.toBeInTheDocument();
    resolveAction(Response.json({ error: '收藏失败' }, { status: 502 }));

    expect(await screen.findByRole('button', { name: '加入想看' })).toBeEnabled();
    expect(props.onError).toHaveBeenCalledWith('收藏失败');
  });

  it('shows only Bangumi-confirmed Yuc items and schedules the selected title optimistically', async () => {
    let resolveAction!: (response: Response) => void;
    const actionResponse = new Promise<Response>((resolve) => { resolveAction = resolve; });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input.toString() === '/api/upcoming-season') return Response.json(upcomingData());
      if (input.toString() === '/api/upcoming-season/501/wishlist' && init?.method === 'POST') return actionResponse;
      throw new Error(`Unexpected request ${input.toString()}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const onSyncStarted = vi.fn();

    render(<UpcomingSeasonView disabled={false} refreshVersion={0} onSyncStarted={onSyncStarted} onError={vi.fn()} />);

    expect(await screen.findByRole('heading', { name: '2026 秋季新番' })).toBeInTheDocument();
    expect(screen.queryByText('Yuc 新番站 · Bangumi 已确认')).not.toBeInTheDocument();
    expect(screen.getByText('2 部')).toHaveClass('wishlist-count');
    expect(screen.getByRole('heading', { name: '星期一' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '星期二' })).toBeInTheDocument();
    expect(screen.getByText('首播 10月5日 · 22:00')).toBeInTheDocument();
    expect(screen.getByText('首播 10月6日 · 00:30')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: '新番一' })[0]).toHaveAttribute('href', 'https://bgm.tv/subject/501');
    expect(document.querySelector('.wishlist-cover img')).toHaveAttribute('referrerpolicy', 'no-referrer');

    await userEvent.click(screen.getByRole('button', { name: '加入想看' }));

    expect(screen.getAllByRole('button', { name: '已安排开季在看' })[0]).toBeDisabled();
    expect(onSyncStarted).not.toHaveBeenCalled();
    resolveAction(Response.json(runningSyncStatus(), { status: 202 }));
    await waitFor(() => expect(onSyncStarted).toHaveBeenCalledWith(expect.objectContaining({ state: 'running' })));
  });

  it('restores the action when adding the upcoming title fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input.toString() === '/api/upcoming-season') return Response.json(upcomingData());
      if (input.toString() === '/api/upcoming-season/501/wishlist' && init?.method === 'POST') {
        return Response.json({ error: 'Bangumi write failed' }, { status: 502 });
      }
      throw new Error(`Unexpected request ${input.toString()}`);
    }));
    const onError = vi.fn();

    render(<UpcomingSeasonView disabled={false} refreshVersion={0} onSyncStarted={vi.fn()} onError={onError} />);
    await userEvent.click(await screen.findByRole('button', { name: '加入想看' }));

    expect(await screen.findByRole('button', { name: '加入想看' })).toBeEnabled();
    expect(onError).toHaveBeenCalledWith('Bangumi write failed');
  });

  it('does not let an older list request overwrite an optimistic schedule', async () => {
    let listRequests = 0;
    let resolveRefresh!: (response: Response) => void;
    const refreshResponse = new Promise<Response>((resolve) => { resolveRefresh = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input.toString() === '/api/upcoming-season') {
        listRequests += 1;
        return listRequests === 1 ? Response.json(upcomingData()) : refreshResponse;
      }
      if (input.toString() === '/api/upcoming-season/501/wishlist' && init?.method === 'POST') {
        return Response.json(runningSyncStatus(), { status: 202 });
      }
      throw new Error(`Unexpected request ${input.toString()}`);
    }));
    const props = { disabled: false, onSyncStarted: vi.fn(), onError: vi.fn() };
    const view = render(<UpcomingSeasonView {...props} refreshVersion={0} />);
    await screen.findByRole('button', { name: '加入想看' });
    view.rerender(<UpcomingSeasonView {...props} refreshVersion={1} />);
    await waitFor(() => expect(listRequests).toBe(2));

    await userEvent.click(screen.getByRole('button', { name: '加入想看' }));
    resolveRefresh(Response.json(upcomingData()));

    await waitFor(() => expect(screen.getAllByRole('button', { name: '已安排开季在看' })[0]).toBeDisabled());
  });

  it('rolls back one failed title without changing another pending title', async () => {
    const data = upcomingData();
    data.items[1] = {
      ...data.items[1],
      collectionType: null,
      action: 'add',
      actionLabel: '加入想看',
      autoWatch: false
    };
    let resolveFirst!: (response: Response) => void;
    let resolveSecond!: (response: Response) => void;
    const first = new Promise<Response>((resolve) => { resolveFirst = resolve; });
    const second = new Promise<Response>((resolve) => { resolveSecond = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input.toString() === '/api/upcoming-season') return Response.json(data);
      if (init?.method === 'POST' && input.toString().endsWith('/501/wishlist')) return first;
      if (init?.method === 'POST' && input.toString().endsWith('/502/wishlist')) return second;
      throw new Error(`Unexpected request ${input.toString()}`);
    }));
    render(<UpcomingSeasonView disabled={false} refreshVersion={0} onSyncStarted={vi.fn()} onError={vi.fn()} />);
    await screen.findAllByRole('button', { name: '加入想看' });

    const buttons = screen.getAllByRole('button', { name: '加入想看' });
    await userEvent.click(buttons[0]);
    await userEvent.click(buttons[1]);
    resolveFirst(Response.json({ error: 'first failed' }, { status: 502 }));

    expect(await screen.findByRole('button', { name: '加入想看' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '已安排开季在看' })).toBeDisabled();
    await act(async () => { resolveSecond(Response.json(runningSyncStatus(), { status: 202 })); });
  });

  it('shows a source warning when Yuc new-anime station is unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ seasonKey: '2026Q4', available: false, items: [] })));

    render(<UpcomingSeasonView disabled={false} refreshVersion={0} onSyncStarted={vi.fn()} onError={vi.fn()} />);

    expect(await screen.findByText('Yuc 新番列表暂时不可用，请稍后重试。')).toBeInTheDocument();
  });
});

describe('manual season matching', () => {
  const matchKey = 'a'.repeat(64);
  const anime = { id: 333, name: 'Original title', nameCn: '正确作品', image: null, airDate: '2026-10-02',
    eps: 12, url: 'https://bgm.tv/subject/333' };
  const stale = { ...anime, id: 444, nameCn: '旧结果' };

  function setup(options: { expired?: boolean; matched?: boolean; search?: () => Promise<Response>;
    lookup?: (id: number) => Promise<Response>; fail?: boolean } = {}) {
    const data = upcomingData();
    const preview = { ...data.items[0], id: null, matchKey, action: null, actionLabel: '在 Bangumi 搜索',
      url: 'https://bgm.tv/subject_search/abc?cat=2' };
    const writes: unknown[] = [];
    let subjectId = options.matched ? 333 : null;
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url === '/api/upcoming-season') {
        return Response.json({ ...data, stale: options.expired, items: [subjectId === null ? preview :
          { ...data.items[0], id: subjectId, matchKey, manualMatch: true, url: 'https://bgm.tv/subject/' + subjectId }, data.items[1]] });
      }
      if (url.startsWith('/api/search/anime?q=')) return options.search ? options.search()
        : Response.json({ results: [anime, { ...anime, nameCn: '重复作品', id: 502 }] });
      if (url.startsWith('/api/upcoming-season/match?subjectId=')) {
        const id = Number(url.split('=').at(-1));
        return options.lookup ? options.lookup(id) : Response.json({ ...anime, id });
      }
      if (url === '/api/upcoming-season/match' && init?.method === 'PUT') {
        const payload = JSON.parse(String(init.body));
        writes.push(payload);
        if (options.fail) return Response.json({ error: '该片单已变化' }, { status: 409 });
        subjectId = payload.subjectId;
        return new Response(null, { status: 204 });
      }
      throw new Error('Unexpected request ' + url);
    });
    vi.stubGlobal('fetch', fetcher);
    const user = userEvent.setup(), onSyncStarted = vi.fn();
    render(<UpcomingSeasonView disabled={false} refreshVersion={0} onSyncStarted={onSyncStarted} onError={vi.fn()} />);
    return { user, writes, fetcher, onSyncStarted };
  }

  it('filters unmatched cards and only persists a confirmed choice, never adding to the wishlist', async () => {
    const { user, writes, fetcher, onSyncStarted } = setup();
    const filter = await screen.findByRole('button', { name: /未匹配.*1/ });
    await user.click(filter);
    expect(screen.queryByText('新番二')).toBeNull();
    expect(screen.getByRole('link', { name: '在 Bangumi 搜索' })).toHaveAttribute('href', expect.stringContaining('subject_search'));
    expect(fetcher).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: '手动匹配' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(await dialog.findByRole('button', { name: /重复作品/ })).toBeDisabled();
    const confirm = dialog.getByRole('button', { name: '确认匹配' });
    expect(confirm).toBeDisabled();
    await user.click(dialog.getByRole('button', { name: /正确作品/ }));
    expect(dialog.getByRole('button', { name: /正确作品/ })).toHaveTextContent('2026-10-02');
    expect(writes).toHaveLength(0);
    await user.click(confirm);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await user.click(filter);
    expect(await screen.findByRole('button', { name: '加入想看' })).toBeEnabled();
    expect(screen.getAllByRole('link', { name: '新番一' })[0]).toHaveAttribute('href', anime.url);
    expect(writes).toEqual([{ seasonKey: '2026Q4', matchKey, subjectId: 333, previousSubjectId: null }]);
    expect(onSyncStarted).not.toHaveBeenCalled();
    expect(fetcher.mock.calls.some(([,init]) => init?.method === 'POST')).toBe(false);
  });

  it('handles pasted subject URLs and ignores stale title results, invalid links and cancelled dialogs', async () => {
    let finish!: (response: Response) => void;
    const { user, writes, fetcher } = setup({ search: () => new Promise(resolve => { finish = resolve; }) });
    await user.click(await screen.findByRole('button', { name: '手动匹配' }));
    const dialog = within(screen.getByRole('dialog'));
    const input = dialog.getByRole('searchbox');
    await user.clear(input);
    await user.type(input, 'https://other.example/subject/333{Enter}');
    expect(await dialog.findByRole('alert')).toHaveTextContent(/链接/);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await user.clear(input);
    await user.type(input, 'https://bangumi.tv/subject/333?from=app{Enter}');
    expect(await dialog.findByRole('button', { name: /正确作品/ })).toBeVisible();
    expect(fetcher.mock.calls.at(-1)?.[0]).toBe('/api/upcoming-season/match?subjectId=333');
    await act(async () => finish(Response.json({ results: [stale] })));
    expect(dialog.queryByText('旧结果')).toBeNull();
    await user.click(dialog.getByRole('button', { name: /正确作品/ }));
    await user.clear(input);
    expect(dialog.getByRole('button', { name: '确认匹配' })).toBeDisabled();
    await user.click(dialog.getByRole('button', { name: '关闭' }));
    expect(writes).toHaveLength(0);
  });

  it('previews an exact Bangumi ID with a cover and only saves after confirmation', async () => {
    const image = 'https://lain.bgm.tv/r/400/pic/cover/l/a6/a8/718694_o0TAd.jpg';
    const { user, fetcher, writes, onSyncStarted } = setup({
      lookup: async id => Response.json({ ...anime, id, name: 'スピリットサークル', nameCn: '魂环', image, airDate: '', eps: 0 })
    });
    await user.click(await screen.findByRole('button', { name: '手动匹配' }));
    const dialog = within(screen.getByRole('dialog'));
    await user.click(dialog.getByRole('button', { name: '输入番号' }));
    const input = dialog.getByRole('searchbox', { name: 'Bangumi 番号' });
    expect(input).toHaveAttribute('inputmode', 'numeric');
    expect(input).toHaveFocus();
    expect(input).toHaveValue('');
    fetcher.mockClear();
    await user.type(input, '718694{Enter}');
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/upcoming-season/match?subjectId=718694']);
    const card = await dialog.findByRole('button', { name: /魂环.*スピリットサークル.*#718694.*日期待定/ });
    expect(card.querySelector('img')).toHaveAttribute('src', '/api/images/cover?url=' + encodeURIComponent(image));
    expect(dialog.getByRole('link')).toHaveAttribute('href', 'https://bgm.tv/subject/718694');
    expect(writes).toEqual([]);
    await user.click(dialog.getByRole('button', { name: '确认匹配' }));
    expect(writes).toEqual([{ seasonKey: '2026Q4', matchKey, subjectId: 718694, previousSubjectId: null }]);
    expect(onSyncStarted).not.toHaveBeenCalled();
  });

  it('does not guess a title or allow an invalid, current or occupied ID', async () => {
    const { user, fetcher, writes } = setup({ matched: true });
    await user.click(await screen.findByRole('button', { name: /修改匹配/ }));
    const dialog = within(screen.getByRole('dialog'));
    await user.click(dialog.getByRole('button', { name: '输入番号' }));
    const input = dialog.getByRole('searchbox');
    const confirm = dialog.getByRole('button', { name: '确认匹配' });
    fetcher.mockClear();
    for (const invalid of ['0', '-123', '1.2', '2e3', '9007199254740992', 'abc', 'https://mikanani.me/Home/Bangumi/123']) {
      await user.clear(input);
      await user.type(input, invalid + '{Enter}');
      expect(await dialog.findByRole('alert')).toHaveTextContent('正整数');
      expect(confirm).toBeDisabled();
    }
    expect(fetcher).not.toHaveBeenCalled();
    for (const id of [333, 502]) {
      await user.clear(input);
      await user.type(input, id + '{Enter}');
      expect(await dialog.findByRole('button', { name: /当前匹配|已匹配同季其他作品/ })).toBeDisabled();
      expect(confirm).toBeDisabled();
    }
    await user.click(dialog.getByRole('button', { name: '按片名搜' }));
    expect(await dialog.findByRole('button', { name: /重复作品/ })).toBeDisabled();
    expect(writes).toHaveLength(0);
  });

  it('discards late results, handles errors, and never confirms a different ID', async () => {
    let finish!: (response: Response) => void;
    const { user, writes } = setup({ lookup: async id => {
      if (id === 1) return new Promise(resolve => { finish = resolve; });
      if (id === 2) return Response.json({ error: '找不到条目 #2' }, { status: 404 });
      return Response.json(anime);
    } });
    await user.click(await screen.findByRole('button', { name: '手动匹配' }));
    const dialog = within(screen.getByRole('dialog'));
    await user.click(dialog.getByRole('button', { name: '输入番号' }));
    const input = dialog.getByRole('searchbox');
    await user.type(input, '1{Enter}');
    await user.clear(input);
    await user.type(input, '2{Enter}');
    await act(async () => finish(Response.json({ ...stale, id: 1 })));
    expect(await dialog.findByRole('alert')).toHaveTextContent('找不到条目 #2');
    expect(dialog.queryByText('旧结果')).toBeNull();
    await user.clear(input);
    await user.type(input, '3{Enter}');
    expect(await dialog.findByRole('alert')).toHaveTextContent('编号不一致');
    expect(dialog.getByRole('button', { name: '确认匹配' })).toBeDisabled();
    expect(writes).toEqual([]);
  });

  it('keeps stale season cards read-only until the feed refreshes', async () => {
    const { fetcher } = setup({ expired: true });
    expect(await screen.findByRole('button', { name: '手动匹配' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '重新获取' })).toBeEnabled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('keeps punctuation and decimal title fragments searchable and shows the season once', async () => {
    const { user, fetcher } = setup();
    await user.click(await screen.findByRole('button', { name: '手动匹配' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText(/2026 秋季 ·/)).toBeVisible();
    const input = dialog.getByRole('searchbox');
    await user.click(dialog.getByRole('button', { name: '用原名搜' }));
    expect(input).toHaveValue('Upcoming One');
    expect(fetcher.mock.calls.at(-1)?.[0]).toBe('/api/search/anime?q=Upcoming%20One');
    await user.clear(input);
    await user.type(input, 'Re:Zero{Enter}');
    await dialog.findByRole('button', { name: /正确作品/ });
    expect(fetcher.mock.calls.at(-1)?.[0]).toBe('/api/search/anime?q=Re%3AZero');
    await user.clear(input);
    await user.type(input, '2.5{Enter}');
    expect(fetcher.mock.calls.at(-1)?.[0]).toBe('/api/search/anime?q=2.5');
  });

  it('supports correction by numeric ID and explicit removal without a collection write', async () => {
    const { user, writes } = setup({ matched: true });
    await user.click(await screen.findByRole('button', { name: /修改匹配/ }));
    const input = screen.getByRole('dialog').querySelector('input')!;
    await user.clear(input);
    await user.type(input, '456{Enter}');
    await user.click(await screen.findByRole('button', { name: /正确作品/ }));
    await user.click(screen.getByRole('button', { name: '确认匹配' }));
    await waitFor(() => expect(screen.getAllByRole('link', { name: '新番一' })[0]).toHaveAttribute('href', 'https://bgm.tv/subject/456'));
    await user.click(screen.getByRole('button', { name: /修改匹配/ }));
    await user.click(screen.getByRole('button', { name: '解除匹配' }));
    expect(writes).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: '确认解除' }));
    expect(await screen.findByRole('button', { name: '手动匹配' })).toBeEnabled();
    expect(writes).toEqual([
      { seasonKey: '2026Q4', matchKey, previousSubjectId: 333, subjectId: 456 },
      { seasonKey: '2026Q4', matchKey, previousSubjectId: 456, subjectId: null }
    ]);
  });

  it('leaves the existing card unchanged if saving fails', async () => {
    const { user } = setup({ fail: true });
    await user.click(await screen.findByRole('button', { name: '手动匹配' }));
    await user.click(await screen.findByRole('button', { name: /正确作品/ }));
    await user.click(screen.getByRole('button', { name: '确认匹配' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('该片单已变化');
    expect(screen.getByRole('dialog')).toBeVisible();
    expect(screen.queryByRole('button', { name: '加入想看' })).toBeNull();
  });
});

function upcomingData(): UpcomingSeasonData {
  return {
    seasonKey: '2026Q4',
    available: true,
    items: [
      {
        id: 501,
        name: 'Upcoming One',
        nameCn: '新番一',
        image: 'https://img.example/501.jpg',
        url: 'https://bgm.tv/subject/501',
        seasonKey: '2026Q4',
        sourceType: '原创',
        normalPremiereDate: '2026-10-05',
        airTime: '22:00',
        airWeekday: 1,
        collectionType: null,
        action: 'add',
        actionLabel: '加入想看',
        autoWatch: false
      },
      {
        id: 502,
        name: 'Upcoming Two',
        nameCn: '新番二',
        image: null,
        url: 'https://bgm.tv/subject/502',
        seasonKey: '2026Q4',
        sourceType: '漫改',
        normalPremiereDate: '2026-10-06',
        airTime: '00:30',
        airWeekday: 2,
        collectionType: 1,
        action: null,
        actionLabel: '已安排开季在看',
        autoWatch: true
      }
    ]
  };
}

function runningSyncStatus() {
  return {
    state: 'running',
    startedAt: '2026-08-31T12:00:00.000Z',
    completedAt: null,
    error: null,
    processedSubjects: 0,
    totalSubjects: 0,
    result: null
  };
}
