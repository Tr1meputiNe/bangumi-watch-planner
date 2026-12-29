// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import SubjectRssPanel from '../../src/client/SubjectRssPanel.js';
import type { SubjectRss } from '../../src/client/api.js';

const binding = { url: 'https://mikanime.tv/RSS/Bangumi?bangumiId=4106', include: '1080p', exclude: '', enabled: false };
const item = { id: '1', title: '第 1 集', publishedAt: '', downloadable: true, episode: 1, matches: true, queued: false };
const rss: SubjectRss = { available: true, binding, items: [item] };
const refresh = () => screen.getByRole('button', { name: '刷新条目' });
const include = () => screen.getByLabelText('必须包含（可选）');

describe('SubjectRssPanel', () => {
  it('refreshes an empty list without submitting or discarding edits', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ...rss, items: [] }))
      .mockResolvedValueOnce(Response.json(rss));
    vi.stubGlobal('fetch', fetcher);
    render(<SubjectRssPanel subjectId={1} disabled={false} />);

    await screen.findByText(/还没有可选的 RSS 条目/);
    expect(refresh().closest('form')).toBeNull();
    fireEvent.change(include(), { target: { value: '简体' } });
    fireEvent.click(screen.getByRole('checkbox', { name: '自动下载新单集' }));
    fireEvent.click(refresh());

    expect(await screen.findByRole('option', { name: /第 1 集/ })).toBeEnabled();
    expect(include()).toHaveValue('简体');
    expect(screen.getByRole('checkbox', { name: '自动下载新单集' })).toBeChecked();
    expect(fetcher.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET'])).toEqual([
      ['/api/subjects/1/rss', 'GET'], ['/api/subjects/1/rss', 'GET']
    ]);
  });

  it.each([
    ['读取失败', () => Response.json({ error: '读取失败' }, { status: 502 })],
    ['qBittorrent 尚未配置或当前不可用。', () => Response.json({ available: false, binding: null, items: [] })]
  ] as const)('loads rules on retry and keeps the draft and items after %s', async (message, failure) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(failure()).mockResolvedValueOnce(Response.json(rss))
      .mockResolvedValueOnce(failure()).mockResolvedValueOnce(Response.json({ ...rss, items: [] })));
    render(<SubjectRssPanel subjectId={1} disabled={false} />);
    fireEvent.click(await screen.findByRole('button', { name: '重试连接' }));
    expect(await screen.findByDisplayValue('1080p')).toBeEnabled();
    fireEvent.change(include(), { target: { value: '中字' } });
    fireEvent.click(refresh());

    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.getByRole('option', { name: /第 1 集/ })).toBeEnabled();
    expect(include()).toHaveValue('中字');
    fireEvent.click(refresh());
    await screen.findByText(/还没有可选的 RSS 条目/);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(include()).toHaveValue('中字');
  });

  it('prevents overlapping refreshes and writes and clears a selection that was queued elsewhere', async () => {
    let finish!: (response: Response) => void;
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json(rss))
      .mockImplementation(() => new Promise<Response>((resolve) => { finish = resolve; }));
    vi.stubGlobal('fetch', fetcher);
    render(<SubjectRssPanel subjectId={1} disabled={false} />);
    const select = await screen.findByRole('combobox');
    fireEvent.change(select, { target: { value: '1' } });
    const save = screen.getByRole('button', { name: '保存订阅规则' });
    const download = screen.getByRole('button', { name: '下载所选版本' });
    expect(download).toBeEnabled();
    fireEvent.click(refresh());
    expect(refresh()).toBeDisabled();
    expect(save).toBeDisabled();
    expect(download).toBeDisabled();
    fireEvent.click(refresh());
    expect(fetcher).toHaveBeenCalledTimes(2);
    await act(async () => finish(Response.json({ ...rss, items: [{ ...item, queued: true }] })));
    expect(select).toHaveValue('');
    expect(download).toBeDisabled();
    fireEvent.click(save);
    expect(refresh()).toBeDisabled();
    await act(async () => finish(Response.json(rss)));
    expect(refresh()).toBeEnabled();
    fireEvent.change(select, { target: { value: '1' } });
    fireEvent.click(download);
    expect(refresh()).toBeDisabled();
    await act(async () => finish(new Response(null, { status: 204 })));
    expect(refresh()).toBeEnabled();
    expect(screen.getByRole('option', { name: /已入队/ })).toBeDisabled();
  });

  it('selects a watched episode by id before downloading it once, even with auto paused', async () => {
    const episodes = [
      { id: 921, episode: 1, queued: false, watched: true, matched: true },
      { id: 922, episode: 2, queued: true, watched: false, matched: true },
      { id: 930, episode: 10, queued: false, watched: false, matched: false }
    ];
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ ...rss, episodes }))
      .mockResolvedValueOnce(Response.json({ added: 1, existing: 0, missing: 0, failed: 0 }))
      .mockResolvedValueOnce(Response.json({ ...rss, episodes: episodes.map(e => ({ ...e, queued: e.id !== 930 })) }));
    vi.stubGlobal('fetch', fetcher);
    render(<SubjectRssPanel subjectId={42} disabled={false} />);
    fireEvent.click(await screen.findByRole('button', { name: '下载单集' }));
    expect(screen.getByRole('button', { name: /第 2 集.*已有/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /第 10 集.*无匹配/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /第 1 集.*已看/ }));
    expect(fetcher).toHaveBeenCalledTimes(1);
    const confirm = screen.getByRole('button', { name: '下载第 1 集' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(screen.getByRole('button', { name: '全部下载' })).toBeDisabled();
    expect(await screen.findByRole('status')).toHaveTextContent(/第 1 集.*已加入/);
    expect(fetcher).toHaveBeenNthCalledWith(2, '/api/subjects/42/rss/download-episode', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ url: binding.url, episodeId: 921 })
    }));
    expect(fetcher.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'POST', 'GET']);
    expect(screen.getByRole('button', { name: /第 1 集.*已有/ })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: '自动下载新单集' })).not.toBeChecked();
  });

  it('explains why an unmanaged pending task cannot be checked against files', async () => {
    const ep = { id: 921, episode: 1, queued: false, watched: false, matched: true, pending: true };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ ...rss, canVerifyFiles: false, episodes: [ep] })));
    render(<SubjectRssPanel subjectId={42} disabled={false} />);
    expect(await screen.findByText(/未配置受管目录/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /重新核对/ })).not.toBeInTheDocument();
  });

  it('shows a pending receipt and only lets the user recheck it after the grace period', async () => {
    const ep = { id: 921, episode: 1, queued: false, watched: false, matched: true };
    const waiting = { ...rss, episodes: [{ ...ep, pending: true }], items: [{ ...item, pending: true }] };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(rss))
      .mockResolvedValueOnce(Response.json({ pending: true }, { status: 202 }))
      .mockResolvedValueOnce(Response.json(waiting))
      .mockResolvedValueOnce(Response.json({ ...waiting, episodes: [{ ...ep, pending: true, recheckId: '1' }] }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ ...rss, episodes: [ep] }));
    vi.stubGlobal('fetch', fetcher);
    render(<SubjectRssPanel subjectId={42} disabled={false} />);
    fireEvent.change(await screen.findByLabelText('手动选择版本'), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: '下载所选版本' }));
    expect(await screen.findByRole('option', { name: /待确认/ })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /重新核对/ })).not.toBeInTheDocument();
    fireEvent.click(refresh());
    fireEvent.click(await screen.findByRole('button', { name: '重新核对第 1 集' }));
    expect(await screen.findByText(/未找到任务或文件/)).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: /符合规则/ })).toBeEnabled();
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => url)).toEqual([
      '/api/subjects/42/rss/download', '/api/subjects/42/rss/recheck'
    ]);
    expect(fetcher.mock.calls[4][1]?.body).toBe(JSON.stringify({ url: binding.url, episodeId: 921, articleId: '1' }));
  });

  it('scopes the version list to the selected episode, and resets it on change', async () => {
    const episodes = [1, 2].map(episode => ({ id: 100 + episode, episode, watched: false, queued: false, matched: true }));
    const items = [item, { ...item, id: 'alt', episode: 2, title: '第二集 1080p' }];
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ ...rss, items, episodes }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetcher);
    render(<SubjectRssPanel subjectId={42} disabled={false} />);
    fireEvent.click(await screen.findByRole('button', { name: '下载单集' }));
    fireEvent.click(screen.getByRole('button', { name: '第 1 集' }));
    expect(screen.queryByRole('option', { name: /第二集/ })).toBeNull();
    fireEvent.change(screen.getByLabelText('手动选择版本'), { target: { value: item.id } });
    fireEvent.click(screen.getByRole('button', { name: '第 2 集' }));
    expect(screen.getByLabelText('手动选择版本')).toHaveValue('');
    expect(screen.getByRole('button', { name: '下载第 2 集' })).toBeEnabled();
    fireEvent.change(screen.getByLabelText('手动选择版本'), { target: { value: 'alt' } });
    fireEvent.click(screen.getByRole('button', { name: '下载所选版本' }));
    expect(await screen.findByRole('status')).toHaveTextContent(/已发送/);
    expect(screen.getByRole('button', { name: /第 2 集.*已有/ })).toBeDisabled();
    expect(fetcher).toHaveBeenLastCalledWith('/api/subjects/42/rss/download', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ articleId: 'alt' })
    }));
  });

  it('keeps single-episode requests separate from all when rules are unsaved or a feed changes', async () => {
    const episodes = [{ id: 133, episode: 12, queued: false, watched: false, matched: true }];
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ ...rss, items: [], episodes }))
      .mockResolvedValueOnce(Response.json({ error: 'RSS 已更换' }, { status: 409 }));
    vi.stubGlobal('fetch', fetcher);
    render(<SubjectRssPanel subjectId={42} disabled={false} />);
    fireEvent.click(await screen.findByRole('button', { name: '下载单集' }));
    fireEvent.click(screen.getByRole('button', { name: '第 12 集' }));
    const confirm = screen.getByRole('button', { name: '下载第 12 集' });
    fireEvent.change(include(), { target: { value: '720p' } });
    expect(confirm).toBeDisabled();
    fireEvent.change(include(), { target: { value: binding.include } });
    fireEvent.click(confirm);
    expect(await screen.findByRole('alert')).toHaveTextContent('RSS 已更换');
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/subjects/42/rss', '/api/subjects/42/rss/download-episode']);
  });

  it('downloads a whole series once while paused, reports partial results and refreshes queued entries', async () => {
    let finish!: (response: Response) => void;
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(rss))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(Response.json({ ...rss, items: [{ ...item, queued: true }] }));
    vi.stubGlobal('fetch', fetcher);
    render(<SubjectRssPanel subjectId={42} disabled={false} />);
    const all = await screen.findByRole('button', { name: '全部下载' });
    expect(all.closest('form')).toBeNull();
    fireEvent.change(screen.getByLabelText('手动选择版本'), { target: { value: item.id } });
    fireEvent.click(all);
    expect(all).toBeDisabled();
    expect(refresh()).toBeDisabled();
    fireEvent.click(all);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenLastCalledWith('/api/subjects/42/rss/download-all', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ url: binding.url })
    }));
    await act(async () => finish(Response.json({ added: 5, existing: 4, missing: 2, failed: 1 })));
    expect(screen.getByRole('status')).toHaveTextContent(/已加入 5 集.*已有 4 集.*2 集.*1 集/);
    expect(screen.getByRole('checkbox', { name: '自动下载新单集' })).not.toBeChecked();
    expect(screen.getByRole('option', { name: /已入队/ })).toBeDisabled();
    expect(screen.getByLabelText('手动选择版本')).toHaveValue('');
    expect(fetcher.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'POST', 'GET']);
  });

  it('never queues an unsaved rule and recovers from a failed series submission', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(rss))
      .mockResolvedValueOnce(Response.json({ error: '订阅已变化' }, { status: 409 }));
    vi.stubGlobal('fetch', fetcher);
    render(<SubjectRssPanel subjectId={1} disabled={false} />);
    const all = await screen.findByRole('button', { name: '全部下载' });
    fireEvent.click(all);
    expect(await screen.findByRole('alert')).toHaveTextContent('订阅已变化');
    expect(all).toBeEnabled();
    fireEvent.change(include(), { target: { value: '2160p' } });
    expect(all).toBeDisabled();
    fireEvent.change(include(), { target: { value: binding.include } });
    expect(all).toBeEnabled();
    fireEvent.change(screen.getByLabelText('蜜柑番剧页或 RSS 链接'), { target: { value: binding.url + '5' } });
    expect(all).toBeDisabled();
    fireEvent.click(all);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('keeps a successful submission visible even when the subsequent list refresh fails', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(rss))
      .mockResolvedValueOnce(Response.json({ added: 0, existing: 12, missing: 0, failed: 0 }))
      .mockRejectedValueOnce(new Error('offline'));
    vi.stubGlobal('fetch', fetcher);
    render(<SubjectRssPanel subjectId={1} disabled={false} />);
    fireEvent.click(await screen.findByRole('button', { name: '全部下载' }));
    expect(await screen.findByRole('status')).toHaveTextContent('已有 12 集');
    expect(await screen.findByRole('alert')).toHaveTextContent(/刷新/);
    expect(refresh()).toBeEnabled();
  });

  it('distinguishes the selected release from other versions of the same episode', async () => {
    const items = [item, { ...item, id: '2', title: '另一个字幕组 第 1 集' }];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ ...rss, items }))
      .mockResolvedValueOnce(new Response(null, { status: 204 })));
    render(<SubjectRssPanel subjectId={40} disabled={false} />);
    fireEvent.change(await screen.findByLabelText('手动选择版本'), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: '下载所选版本' }));
    expect(await screen.findByRole('option', { name: /同集已有任务/ })).toBeDisabled();
    expect(screen.getByRole('option', { name: /已入队/ })).toBeDisabled();
  });

  it('ignores a late refresh from another subject', async () => {
    let finish!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(rss))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(Response.json({ ...rss, binding: { ...binding, include: '另一部' } })));
    const view = render(<SubjectRssPanel subjectId={1} disabled={false} />);
    await screen.findByDisplayValue('1080p');
    fireEvent.change(include(), { target: { value: '未保存' } });
    fireEvent.click(refresh());
    view.rerender(<SubjectRssPanel subjectId={2} disabled={false} />);
    await screen.findByDisplayValue('另一部');
    await act(async () => finish(Response.json(rss)));
    expect(include()).toHaveValue('另一部');
    expect(refresh()).toBeEnabled();
  });
});

describe('Mikan subscription choices', () => {
  const series = {
    title: '夏日重现', id: 2711, url: 'https://mikanani.me/Home/Bangumi/2711', verified: true,
    season: '2022春', groups: ['北宇治字幕组']
  };

  function setup(candidates: unknown[], fail = false) {
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      if (String(input).endsWith('/mikan')) return fail
        ? Response.json({ error: '失联' }, { status: 503 }) : Response.json({ candidates });
      return Response.json({ available: true, items: [], binding: init?.method === 'PUT' ? JSON.parse(String(init.body)) : null });
    });
    vi.stubGlobal('fetch', fetcher);
    render(<SubjectRssPanel subjectId={326895} disabled={false} />);
    return () => fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([, init]) => JSON.parse(String(init?.body)));
  }

  it('only submits a verified series when the user clicks and includes advanced preferences', async () => {
    const saves = setup([series]);
    const action = await screen.findByRole('button', { name: '一键订阅' });
    expect(screen.getByRole('link', { name: series.title })).toHaveAttribute('href', series.url);
    fireEvent.click(screen.getByRole('button', { name: '高级设置' }));
    expect(screen.getByLabelText('补齐所有未看集数')).toBeChecked();
    expect(screen.getByLabelText('画质')).toHaveValue('best');
    expect(screen.getByLabelText('优先 MKV')).toBeChecked();
    expect(screen.getByLabelText('字幕')).toHaveValue('chs');
    expect(screen.getByLabelText('最多等待（分钟）')).toHaveValue(60);
    fireEvent.change(screen.getByLabelText('画质'), { target: { value: '2160p' } });
    fireEvent.change(screen.getByLabelText('优先字幕组'), { target: { value: '北宇治字幕组' } });
    fireEvent.change(screen.getByLabelText('最多等待（分钟）'), { target: { value: 30 } });
    expect(saves()).toEqual([]);
    fireEvent.click(action);
    expect(await screen.findByText('已开启自动下载')).toBeInTheDocument();
    expect(saves()).toEqual([{
      url: series.url, include: '', exclude: '', enabled: true, resolution: '2160p', language: 'chs',
      group: '北宇治字幕组', waitMinutes: 30, backfill: true, preferMkv: true
    }]);
  });

  it('explains manual downloads before binding and can bind without enabling automatic submissions', async () => {
    const saves = setup([series]);
    await screen.findByRole('link', { name: series.title });
    const bind = screen.getByRole('button', { name: '仅手动下载' });
    expect(bind).toBeEnabled();
    expect(screen.getByText(/全部下载.*下载单集/)).toBeVisible();
    fireEvent.click(bind);
    expect(await screen.findByRole('button', { name: '全部下载' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '下载单集' })).toBeEnabled();
    expect(saves()).toEqual([expect.objectContaining({ enabled: false })]);
    expect(screen.getByRole('checkbox', { name: '自动下载新单集' })).not.toBeChecked();
  });

  it('allows choosing only future releases before subscribing', async () => {
    const saves = setup([series]);
    const toggle = await screen.findByLabelText('补齐所有未看集数');
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: '高级设置' }));
    fireEvent.click(screen.getByLabelText('优先 MKV'));
    fireEvent.click(await screen.findByRole('button', { name: '一键订阅' }));
    expect(await screen.findByText('已开启自动下载')).toBeInTheDocument();
    expect(saves()[0].backfill).toBe(false);
    expect(saves()[0].preferMkv).toBe(false);
  });

  it('requires explicit choice and confirmation and resets that confirmation if another candidate is selected', async () => {
    const saves = setup([{ ...series, verified: false }, { ...series, verified: false, id: 3, url: 'https://mikanani.me/Home/Bangumi/3' }]);
    const select = await screen.findByRole('combobox', { name: '选择蜜柑番组' });
    const action = screen.getByRole('button', { name: '一键订阅' });
    expect(action).toBeDisabled();
    fireEvent.change(select, { target: { value: String(series.id) } });
    expect(action).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '确认匹配' }));
    expect(action).toBeEnabled();
    fireEvent.change(select, { target: { value: '3' } });
    expect(action).toBeDisabled();
    expect(saves()).toEqual([]);
  });

  it('reports a missing Mikan entry, keeping the manual link empty and leaving subscriptions untouched', async () => {
    const saves = setup([]);
    await screen.findByText(/未在蜜柑找到匹配的番组/);
    expect(screen.getByLabelText('蜜柑番剧页或 RSS 链接')).toHaveValue('');
    expect(screen.getByRole('button', { name: '保存订阅规则' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: '一键订阅' })).toBeNull();
    expect(saves()).toEqual([]);
  });

  it('requires confirmation even for a single unlinked match and preserves manual entry', async () => {
    const saves = setup([{ ...series, verified: false }]);
    expect(await screen.findByRole('button', { name: '一键订阅' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '仅手动下载' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '手动指定链接' }));
    expect(screen.getByLabelText('蜜柑番剧页或 RSS 链接')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: '使用蜜柑候选' }));
    fireEvent.click(screen.getByRole('button', { name: '确认匹配' }));
    expect(screen.getByRole('button', { name: '一键订阅' })).toBeEnabled();
    expect(saves()).toEqual([]);
  });

  it('keeps manual binding available after a directory failure without enabling an automatic download', async () => {
    const saves = setup([], true);
    await screen.findByText(/蜜柑目录暂时不可用/);
    fireEvent.change(screen.getByLabelText('蜜柑番剧页或 RSS 链接'), { target: { value: series.url } });
    fireEvent.click(screen.getByRole('checkbox', { name: '自动下载新单集' }));
    fireEvent.click(screen.getByRole('button', { name: '保存订阅规则' }));
    expect(await screen.findByText('已暂停自动下载')).toBeInTheDocument();
    expect(saves()).toEqual([expect.objectContaining({ enabled: false, url: series.url })]);
  });

  it('does not displace a manual link when a slow directory lookup finishes', async () => {
    let finish!: (response: Response) => void;
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ available: true, binding: null, items: [] }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
    vi.stubGlobal('fetch', fetcher);
    render(<SubjectRssPanel subjectId={1} disabled={false} />);
    const input = await screen.findByLabelText('蜜柑番剧页或 RSS 链接');
    fireEvent.change(input, { target: { value: binding.url } });
    await act(async () => finish(Response.json({ candidates: [series] })));
    expect(screen.getByLabelText('蜜柑番剧页或 RSS 链接')).toHaveValue(binding.url);
    expect(screen.queryByRole('button', { name: '一键订阅' })).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
