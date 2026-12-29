// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MediaLibraryButton, MediaProvider, useMedia } from '../../src/client/Media.js';
import type { MediaFile } from '../../src/client/api.js';

const file: MediaFile = {
  id: 'library-id', subjectId: 12, episodeId: 102, episode: 2, title: '新番', ready: true,
  progress: 1, size: 1_500_000_000, filename: 'episode 02.mp4', watched: false
};
const root = '/api/media/library-id';
const episode = '/api/episodes/102';

function Fixture() {
  const media = useMedia();
  const next = media.find(12, 102);
  return <>
    <MediaLibraryButton />
    {next?.ready && <button onClick={() => media.play(next)}>开播</button>}
    <button onClick={() => media.manage(12)}>管理本番</button>
  </>;
}

function setup(files = [file], link = location.origin + '/api/media/library-id/stream?ticket=fake', canManage?: boolean) {
  const onWatched = vi.fn().mockResolvedValue(undefined);
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
    if (input === '/api/media') return Response.json({ available: true, online: true, files, canManage,
      webdav: { url: 'http://localhost:8787/', username: 'planner' } });
    if (input === root + '/link?series=1') return Response.json({ url: link.replace('/stream?', '/playlist.m3u?') });
    if (input === root + '/link') return Response.json({ url: link });
    if (input === root && init?.method === 'DELETE') files = files.filter(f => f.id !== 'library-id');
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal('fetch', fetcher);
  render(<MediaProvider onWatched={onWatched}><Fixture /></MediaProvider>);
  const calls = (path: string) => fetcher.mock.calls.filter(([input]) => input === path);
  return { calls, onWatched, link };
}

async function open() {
  fireEvent.click(await screen.findByRole('button', { name: '开播' }));
}

afterEach(() => vi.restoreAllMocks());

describe('MediaProvider', () => {
  it('keeps playback and playlists available without media management or WebDAV controls', async () => {
    const { calls } = setup([file, { ...file, id: 'first', episode: 1 }], undefined, false);
    fireEvent.click(screen.getByText('本地文件'));
    fireEvent.click(await screen.findByRole('button', { name: /新番/ }));
    expect(screen.queryByRole('button', { name: /下载|移除|zFuse/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '播放新番 · 第 2 集' }));
    expect(await screen.findByRole('link', { name: '用 IINA 打开' })).toBeVisible();
    expect(screen.queryByText('保存原文件')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '整番连播' }));
    await waitFor(() => expect(calls(root + '/link?series=1')).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    await act(async () => { fireEvent.click(screen.getByText('管理本番')); });
    expect(screen.getAllByRole('article')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /下载|移除|zFuse/ })).toBeNull();
    expect(calls('/api/subjects/12/rss')).toHaveLength(0);
  });

  it.each(['iPhone', 'Android'])('uses a stream ticket on %s without exposing WebDAV credentials', async agent => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(agent);
    const { link } = setup([file], undefined, false);
    await open();
    expect(await screen.findByRole('link', { name: '在浏览器中打开' })).toHaveAttribute('href', link);
    expect(screen.getByRole('button', { name: '复制临时链接' })).toBeEnabled();
    expect(screen.queryByText(/zFuse|WebDAV|IINA|PotPlayer|保存原文件/)).toBeNull();
  });

  it('keeps paused and missing tasks out of the active download count and playback actions', async () => {
    setup([{ ...file, ready: false, taskStatus: '文件缺失' },
      { ...file, id: 'second', episode: 3, episodeId: 103, ready: false, progress: 0.47, taskStatus: '已暂停' }]);
    fireEvent.click(screen.getByText('本地文件'));
    const toggle = await screen.findByRole('button', { name: /新番/ });
    expect(toggle).toHaveTextContent('2 个未就绪');
    fireEvent.click(toggle);
    expect(screen.getByText(/文件缺失 100%/)).toBeInTheDocument();
    expect(screen.getByText(/已暂停 47%/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /播放|移除/ })).toBeNull();
  });

  it('collapses series by subject id and sorts each group by episode, including downloads and duplicate versions', async () => {
    const { calls } = setup([
      { ...file, id: 'ten', episode: 10, episodeId: 110 },
      { ...file, id: 'other', subjectId: 99, episode: 8 },
      { ...file, id: 'downloading', episode: 1, episodeId: 101, ready: false, progress: 0.4 },
      file,
      { ...file, id: 'other2', subjectId: 99, episode: 9 },
      { ...file, id: 'alternate', filename: 'alternate.mkv' }
    ]);
    fireEvent.click(screen.getByText('本地文件'));
    const toggles = await screen.findAllByRole('button', { name: /新番/ });
    expect(toggles).toHaveLength(2);
    expect(toggles[0]).toHaveAttribute('aria-expanded', 'false');
    expect(toggles[0]).toHaveTextContent('3 集');
    expect(toggles[0]).toHaveTextContent(/1 个下载中/);
    expect(screen.queryByRole('article')).not.toBeInTheDocument();
    fireEvent.click(toggles[0]);
    const rows = screen.getAllByRole('article');
    expect(rows.map(row => within(row).getByRole('heading').textContent)).toEqual(['第 1 集', '第 2 集', '第 2 集', '第 10 集']);
    expect(within(rows[0]).getByRole('progressbar')).toHaveAttribute('value', '0.4');
    expect(within(rows[0]).queryByRole('button')).not.toBeInTheDocument();
    expect(toggles[1]).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(calls('/api/media').length).toBeGreaterThan(2));
    expect(toggles[0]).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggles[0]);
    expect(screen.queryByRole('article')).not.toBeInTheDocument();
  });

  it.each([1, 2])('opens downloads from a global library group of %i without touching playback or progress', async count => {
    const { calls } = setup([file, { ...file, id: 'first', episode: 1 }].slice(0, count));
    fireEvent.click(screen.getByText('本地文件'));
    if (count > 1) fireEvent.click(await screen.findByRole('button', { name: /新番/ }));
    const action = await screen.findByRole('button', { name: '下载与订阅' });
    expect(calls('/api/subjects/12/rss')).toHaveLength(0);
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ available: true, items: [], episodes: [],
      binding: { url: 'https://mikanime.tv/RSS/Bangumi?bangumiId=4106', enabled: false, include: '', exclude: '' } }));
    fireEvent.click(action);
    expect(await screen.findByRole('button', { name: '全部下载' })).toBeVisible();
    expect(screen.getByRole('button', { name: '下载单集' })).toBeVisible();
    expect(calls('/api/subjects/12/rss')).toHaveLength(1);
    expect(calls(root + '/link')).toHaveLength(0);
    expect(calls(episode + '/watched')).toHaveLength(0);
  });

  it('keeps the expanded group when returning from playback and cancelling a removal', async () => {
    const { calls } = setup([file, { ...file, id: 'first', episode: 1, episodeId: 101 }]);
    fireEvent.click(screen.getByText('本地文件'));
    fireEvent.click(await screen.findByRole('button', { name: /新番/ }));
    fireEvent.click(screen.getByRole('button', { name: '播放新番 · 第 2 集' }));
    expect(screen.getByRole('dialog', { name: '新番 · 第 2 集' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '返回本地文件' }));
    fireEvent.click(screen.getByRole('button', { name: '移除新番 · 第 2 集' }));
    expect(screen.getByText(file.filename)).toBeInTheDocument();
    fireEvent.click(screen.getByText('取消'));
    expect(screen.getAllByRole('article')).toHaveLength(2);
    expect(calls(root)).toHaveLength(0);
  });

  it('shows a sorted list immediately when opened from one series', async () => {
    setup([{ ...file, id: 'ten', episode: 10, episodeId: 110 }, file, { ...file, id: 'first', episode: 1, episodeId: 101 }]);
    fireEvent.click(screen.getByText('管理本番'));
    const rows = await screen.findAllByRole('article');
    expect(screen.getByRole('dialog')).toHaveAccessibleName('新番 · 本地文件');
    expect(rows.map(row => within(row).getByRole('heading').textContent)).toEqual(['第 1 集', '第 2 集', '第 10 集']);
    expect(screen.getByRole('button', { name: /移除本番/ })).toBeEnabled();
  });

  it('does not expose unfinished files for playback or deletion', async () => {
    setup([{ ...file, ready: false, progress: 0.4 }]);
    fireEvent.click(screen.getByText('本地文件'));
    expect(await screen.findByRole('progressbar')).toHaveAttribute('value', '0.4');
    expect(screen.queryByRole('button', { name: /开播|播放|移除/ })).toBeNull();
  });

  it('filters by subject, asks for confirmation and removes only the selected file', async () => {
    const { calls } = setup([file, { ...file, id: 'other', subjectId: 50, title: '另一部' }]);
    fireEvent.click(screen.getByText('管理本番'));
    fireEvent.click(await screen.findByRole('button', { name: /移除新番/ }));
    expect(screen.queryByText(/另一部/)).toBeNull();
    expect(screen.getByText(/1.50 GB/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('取消'));
    expect(calls(root)).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: /移除新番/ }));
    fireEvent.click(screen.getByText('确认移到废纸篓'));
    expect(await screen.findByRole('status')).toHaveTextContent('已移到废纸篓');
    expect(calls(root)).toEqual([[root, { method: 'DELETE' }]]);
    expect(calls(episode + '/unwatched')).toHaveLength(0);
  });

  it('confirms a snapshot of only completed files of the current series, and reports partial failures', async () => {
    const { calls } = setup([file, { ...file, id: 'second', episode: 3, filename: 'third.mp4' },
      { ...file, id: 'other', subjectId: 90 }, { ...file, id: 'incoming', ready: false }]);
    fireEvent.click(screen.getByText('管理本番'));
    fireEvent.click(await screen.findByRole('button', { name: /移除本番/ }));
    expect(screen.getByText('third.mp4')).toBeInTheDocument();
    expect(calls(root)).toHaveLength(0);
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ error: '文件已变更' }, { status: 409 }));
    fireEvent.click(screen.getByText('确认移到废纸篓'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/已移除 1.*文件已变更/);
    expect(calls(root)).toHaveLength(1);
    expect(calls('/api/media/second')).toHaveLength(1);
    expect(calls('/api/media/other')).toHaveLength(0);
    expect(calls('/api/media/incoming')).toHaveLength(0);
    expect(calls(episode + '/unwatched')).toHaveLength(0);
  });

  it.each([
    ['Macintosh', 'IINA'], ['Windows NT 10.0', 'PotPlayer']
  ])('offers the original by external link on %s and leaves progress manual', async (agent, player) => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(agent);
    const { calls, link, onWatched } = setup([{ ...file, filename: '原片.mkv' }]);
    await screen.findByText('开播');
    expect(calls(root + '/link')).toHaveLength(0);
    await open();
    const main = await screen.findByRole('link', { name: '用 ' + player + ' 打开' });
    expect(main).toHaveAttribute('href', player === 'IINA' ? 'iina://weblink?url=' + encodeURIComponent(link) : 'potplayer://' + link);
    expect(calls(root + '/link')).toHaveLength(1);
    expect(screen.getByText('保存原文件')).toHaveAttribute('href', root + '/stream?download=1');
    expect(screen.getByText('保存原文件')).toHaveAttribute('download', '原片.mkv');
    expect(document.querySelector('video,track')).toBeNull();
    expect(screen.queryByText('保存 MP4')).toBeNull();
    expect(calls(root + '/prepare')).toHaveLength(0);
    expect(calls(episode + '/watched')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: '已看' }));
    fireEvent.click(await screen.findByRole('button', { name: '取消已看' }));
    await waitFor(() => expect(onWatched).toHaveBeenCalledTimes(2));
    expect(calls(episode + '/watched')).toHaveLength(1);
    expect(calls(episode + '/unwatched')).toHaveLength(1);
    expect(calls(root + '/position')).toHaveLength(0);
  });

  it('shows the exact exported path for duplicate titles and versions on iPhone', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('iPhone');
    const webdavPath = '新番 (2)/第 02 集 (2).mkv';
    const { calls } = setup([{ ...file, webdavPath }]);
    await open();
    expect(screen.getByText(webdavPath)).toBeInTheDocument();
    expect(calls(root + '/link')).toHaveLength(0);
  });

  it('offers direct WebDAV access on iPhone without a stream ticket or automatic progress changes', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone) CriOS');
    const { calls } = setup();
    await open();
    expect(screen.getByRole('link', { name: '打开 zFuse' })).toHaveAttribute('href', 'splive://');
    expect(screen.getByText(/第 02 集/)).toBeInTheDocument();
    expect(screen.queryByText(/PotPlayer|IINA/)).toBeNull();
    fireEvent.click(screen.getByText('zFuse 连接'));
    expect(screen.getByLabelText('WebDAV 地址')).toHaveValue('http://localhost:8787/');
    expect(calls(root + '/link')).toHaveLength(0);
    expect(calls(root + '/prepare')).toHaveLength(0);
    expect(calls(episode + '/watched')).toHaveLength(0);
  });

  it('selects the link for manual copying without clipboard access', async () => {
    const { link } = setup();
    await open();
    fireEvent.click(await screen.findByText('复制临时链接'));
    expect(await screen.findByRole('status')).toHaveTextContent('手动复制');
    expect(screen.getByLabelText('临时播放链接')).toHaveFocus();
    expect(screen.getByLabelText('临时播放链接')).toHaveValue(link);
  });

  it('offers zFuse WebDAV setup without issuing a ticket or preparing an MP4', async () => {
    const { calls } = setup([{ ...file, filename: 'test.mkv' }]);
    fireEvent.click(screen.getByText('本地文件'));
    fireEvent.click(await screen.findByText('zFuse 连接'));
    expect(screen.getByLabelText('WebDAV 地址')).toHaveValue('http://localhost:8787/');
    expect(screen.getByRole('link', { name: '打开 zFuse' })).toHaveAttribute('href', 'splive://');
    expect(screen.getByText(/planner/)).toBeInTheDocument();
    expect(calls(root + '/prepare')).toHaveLength(0);
    expect(calls(root + '/link')).toHaveLength(0);
  });

  it('keeps series playback separate from sharing a single episode', async () => {
    const { calls, link } = setup([file, { ...file, id: 'another', episode: 3 }]);
    await open();
    const player = () => screen.getByRole('link', { name: /用 IINA 打开/ });
    expect(await screen.findByRole('link', { name: '用 IINA 打开' })).toHaveAttribute('href', 'iina://weblink?url=' + encodeURIComponent(link));
    expect(calls(root + '/link?series=1')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: '整番连播' }));
    await waitFor(() => expect(player().getAttribute('href')).toContain('playlist.m3u'));
    expect(calls(root + '/link?series=1')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '单集' }));
    await waitFor(() => expect(player().getAttribute('href')).toContain('stream'));
  });

  it('refuses a link from another origin while keeping original download and retry available', async () => {
    setup([file], 'https://example.org/untrusted');
    await open();
    expect(await screen.findByRole('alert')).toHaveTextContent('无法生成临时链接');
    expect(screen.queryByRole('link', { name: /用 IINA 打开/ })).toBeNull();
    expect(screen.getByText('重试')).toBeEnabled();
    expect(screen.getByText('保存原文件')).toBeInTheDocument();
  });
});
