import { mkdtemp, realpath, mkdir, writeFile, readFile, readdir, link, symlink, rm, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, vi, expect, afterEach } from 'vitest';
import { buildApp } from '../../src/server/app.js';
import { createMediaLibrary } from '../../src/server/media.js';
import type { EpisodeRow, OAuthManager, DashboardService } from '../../src/server/types.js';
import type { RssDownloads } from '../../src/server/rss-downloads.js';

const headers = { cookie: 'bwp_token=fixture' };
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

async function fixture(mkv = false) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'media-test-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, '1', '22');
  const path = join(folder, mkv ? '简体 测试.mkv' : 'sample movie.mp4');
  const trashDir = join(root, 'Trash');
  await mkdir(folder, { recursive: true });
  await mkdir(trashDir);
  await writeFile(path, '0123456789');
  const settings = new Map<string, string>();
  const repo = {
    getSetting: async (k: string) => settings.get(k) ?? null,
    setSetting: async (k: string, v: string) => { settings.set(k, v); },
    listSubjectProgressEpisodes: async () => [
      { subjectId: 1, id: 22, subjectNameCn: '片单测试', sort: 3, episodeType: 0, collectionType: 1 } as EpisodeRow
    ]
  };
  const task = { hash: 'a'.repeat(40), name: 'movie.mp4', size: 10, savePath: folder, contentPath: path, progress: 1, state: 'stalledUP' };
  const qb = { tasks: vi.fn(async () => [task]), detach: vi.fn(async () => {}) };
  const forgetEpisode = vi.fn(async () => {});
  const media = createMediaLibrary(repo, qb, { root, trashDir, forgetEpisode });
  const app = buildApp({
    staticRoot: null, dashboard: {} as DashboardService, auth: {} as OAuthManager, apiToken: 'fixture',
    managementClients: ['127.0.0.1', '127.0.0.2'],
    rss: { media, downloads: {} as RssDownloads, lookup: async () => ({ candidates: [] }) }
  });
  cleanup.push(async () => app.close());
  const list = await app.inject({ url: '/api/media', headers });
  expect(list.statusCode).toBe(200);
  expect(list.body).not.toContain(root);
  const id = list.json().files[0].id;
  return { app, path, root, folder, task, qb, media, id, repo, trashDir, forgetEpisode, url: '/api/media/' + id };
}

describe('managed media', () => {
  it('keeps season episode order across ready and downloading tasks, refreshes and series links', async () => {
    const { app, url, root, repo, qb, task } = await fixture();
    const tasks = [task];
    const rows = await repo.listSubjectProgressEpisodes();
    for (const ep of [10, 2, 1]) {
      const savePath = join(root, '1', String(100 + ep));
      const contentPath = join(savePath, `E${48 + ep}.mkv`);
      await mkdir(savePath);
      await writeFile(contentPath, 'test');
      tasks.push({ ...task, hash: ep.toString(16).padStart(40, '0'), savePath, contentPath, progress: ep === 2 ? 0.4 : 1 });
      rows.push({ ...rows[0], id: 100 + ep, ep, sort: 48 + ep });
    }
    vi.spyOn(repo, 'listSubjectProgressEpisodes').mockResolvedValue(rows);
    qb.tasks.mockResolvedValue(tasks);
    const order = async () => (await app.inject({ url: '/api/media', headers })).json().files.map((file: {episode: number}) => file.episode);
    expect(await order()).toEqual([1, 2, 3, 10]);
    tasks.reverse();
    expect(await order()).toEqual([1, 2, 3, 10]);
    const playlist = new URL((await app.inject({ method: 'POST', url: url + '/link?series=1', headers })).json().url);
    const text = (await app.inject(playlist.pathname + playlist.search)).body;
    expect(text.match(/第 \d+ 集/g)).toEqual(['第 1 集', '第 3 集', '第 10 集']);
  });

  it.skipIf(process.platform !== 'darwin')('reports the same exported WebDAV path after a cached refresh and distinguishes versions', async () => {
    const { root, qb, task, repo, folder } = await fixture();
    const vlcRoot = join(root, 'shared');
    await mkdir(vlcRoot, { mode: 0o700 });
    const contentPath = join(folder, 'other.mp4');
    await writeFile(contentPath, 'alternate');
    qb.tasks.mockResolvedValue([task, { ...task, hash: 'b'.repeat(40), contentPath }]);
    const media = createMediaLibrary(repo, qb, { root, vlcRoot, webdav: { url: 'http://localhost:8787/', username: 'planner' } });
    const files = (await media.list()).files;
    expect(files.map(f => f.webdavPath).sort()).toEqual(['片单测试/第 03 集 (2).mp4', '片单测试/第 03 集.mp4']);
    expect((await media.list()).files).toEqual(files);
    expect(await readFile(join(vlcRoot, files[0].webdavPath!), 'utf8')).toBe('alternate');
  });

  it('streams original bytes and supports HEAD, seeking and bounded suffix requests', async () => {
    const { app, url } = await fixture();
    const stream = url + '/stream';
    const head = await app.inject({ method: 'HEAD', url: stream, headers });
    expect(head.headers['content-length']).toBe('10');
    expect(head.body).toBe('');
    const full = await app.inject({ url: stream, headers });
    expect(full.headers['content-type']).toContain('video/mp4');
    expect(full.body).toBe('0123456789');
    for (const [range, expected] of [['bytes=2-5','2345'], ['bytes=7-','789'], ['bytes=-3','789'], ['bytes=9-99','9']]) {
      const part = await app.inject({ url: stream, headers: { ...headers, range } });
      expect(part.statusCode).toBe(206);
      expect(part.body).toBe(expected);
      expect(part.headers['content-length']).toBe(String(expected.length));
    }
    for (const range of ['bytes=0-1,4-5','bytes=-0','bytes=10-','bytes=5-3','bytes=-','abc']) {
      const bad = await app.inject({ url: stream, headers: { ...headers, range } });
      expect(bad.statusCode).toBe(416);
      expect(bad.headers['content-range']).toBe('bytes */10');
    }
  });

  it('sends explicit download headers and keeps the authenticated original stream inline', async () => {
    const { app, url } = await fixture();
    const download = await app.inject({ url: url + '/stream?download=1', headers });
    expect(download.headers['content-disposition']).toContain('attachment');
    expect(download.headers['content-disposition']).toContain('sample%20movie.mp4');
    expect((await app.inject({ url: url + '/stream', headers })).headers['content-disposition']).toBeUndefined();
  });

  it('serves the original MKV for saving and external players without offering web conversion', async () => {
    const { app, url } = await fixture(true);
    const stream = url + '/stream';
    for (const method of ['GET', 'HEAD'] as const) {
      expect((await app.inject({ method, url: stream })).statusCode).toBe(403);
      for (const format of ['mp4', 'vtt', 'unknown']) {
        expect((await app.inject({ method, url: stream + '?format=' + format, headers })).statusCode).toBe(400);
      }
    }
    const save = await app.inject({ url: stream + '?download=1', headers });
    expect(save.body).toBe('0123456789');
    expect(save.headers['content-type']).toContain('video/x-matroska');
    expect(save.headers['content-disposition']).toContain(encodeURIComponent('简体 测试.mkv'));
    const link = new URL((await app.inject({ method: 'POST', url: url + '/link', headers })).json().url);
    const target = link.pathname + link.search;
    expect(link.pathname).toBe(stream);
    const head = await app.inject({ method: 'HEAD', url: target });
    expect(head.statusCode).toBe(200);
    expect(head.headers['content-length']).toBe('10');
    expect(head.headers['content-type']).toContain('video/x-matroska');
    expect((await app.inject({ url: target, headers: { range: 'bytes=4-' } })).body).toBe('456789');
    expect((await app.inject(target + '&format=mp4')).statusCode).toBe(400);
    expect((await app.inject({ method: 'DELETE', url, headers })).statusCode).toBe(204);
    expect((await app.inject(target)).statusCode).toBe(403);
  });

  it('lets a device outside the management allowlist play ready files without exposing downloads or WebDAV', async () => {
    const { app, media, id, url, qb } = await fixture();
    const viewer = { remoteAddress: '100.64.1.8', headers };
    const library = await media.list();
    const ready = { ...library.files[0], webdavPath: 'private/episode.mp4' };
    vi.spyOn(media, 'list').mockResolvedValue({
      ...library, webdav: { username: 'private', url: 'https://private.test/' },
      files: [ready, { ...ready, id: 'task-private', ready: false }]
    });
    const response = await app.inject({ url: '/api/media', ...viewer });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ available: true, canManage: false, files: [{ id, ready: true }] });
    expect(response.body).not.toContain('private');
    const owner = (await app.inject({ url: '/api/media', headers })).json();
    expect(owner).toMatchObject({ canManage: true, webdav: { username: 'private' } });
    expect(owner.files).toHaveLength(2);
    expect(owner.files[0].webdavPath).toBe(ready.webdavPath);
    expect((await app.inject({ method: 'DELETE', url, ...viewer })).statusCode).toBe(403);
    expect((await app.inject({ url: url + '/stream?download=1', ...viewer })).statusCode).toBe(403);
    expect((await app.inject({ url: '/api/subjects/1/mikan', ...viewer })).statusCode).toBe(403);
    expect(qb.detach).not.toHaveBeenCalled();
  });

  it('allows a viewer to play and seek single files and playlists with device-bound tickets', async () => {
    const { app, url } = await fixture();
    const remoteAddress = '100.64.1.8';
    const stream = url + '/stream';
    expect((await app.inject({ url: stream, remoteAddress })).statusCode).toBe(403);
    expect((await app.inject({ url: stream, remoteAddress, headers })).body).toBe('0123456789');
    for (const series of [false, true]) {
      const issued = await app.inject({ method: 'POST', url: url + '/link' + (series ? '?series=1' : ''), headers, remoteAddress });
      expect(issued.statusCode).toBe(200);
      const link = new URL(issued.json().url);
      if (series) {
        const playlist = await app.inject({ url: link.pathname + link.search, remoteAddress });
        expect(playlist.body).toContain(stream + link.search);
      }
      const target = stream + link.search;
      expect((await app.inject({ method: 'HEAD', url: target, remoteAddress })).headers['content-length']).toBe('10');
      const part = await app.inject({ url: target, remoteAddress, headers: { range: 'bytes=2-5' } });
      expect(part.statusCode).toBe(206);
      expect(part.body).toBe('2345');
      expect((await app.inject({ url: target })).statusCode).toBe(403);
      expect((await app.inject({ url: target + '&download=1', remoteAddress })).statusCode).toBe(403);
    }
  });

  it('restricts external links by time, IP, item and method, and rejects cross-site writes', async () => {
    const { app, url } = await fixture();
    expect((await app.inject('/api/media')).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: url + '/link' })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: url + '/link?series=1' })).statusCode).toBe(403);
    expect((await app.inject({ url: '/api/media', remoteAddress: '127.0.0.9' })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url, headers: { ...headers, origin: 'https://other.test' } })).statusCode).toBe(403);
    const result = await app.inject({ method: 'POST', url: url + '/link', headers });
    expect(result.statusCode).toBe(200);
    const link = new URL(result.json().url);
    const target = link.pathname + link.search;
    expect((await app.inject(target)).statusCode).toBe(200);
    expect((await app.inject({ url: target, remoteAddress: '127.0.0.2' })).statusCode).toBe(403);
    expect((await app.inject(target.replace(url, '/api/media/fake'))).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: url + link.search })).statusCode).toBe(403);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 3600_000);
    expect((await app.inject(target)).statusCode).toBe(403);
    expect((await app.inject({ url: '/api/subjects/1/mikan', headers })).json()).toEqual({ candidates: [] });
    expect((await app.inject({ url: '/api/subjects/1/mikan', remoteAddress: '127.0.0.9' })).statusCode).toBe(403);
  });

  it('plays each episode once and keeps the selected version in a series playlist', async () => {
    const { app, url, folder, qb, task, media } = await fixture();
    const contentPath = join(folder, 'another version.mp4');
    await writeFile(contentPath, 'other version');
    qb.tasks.mockResolvedValue([task, { ...task, hash: 'b'.repeat(40), contentPath }]);
    const { files } = await media.list();
    expect(files).toHaveLength(2);
    for (const file of files) {
      const link = new URL((await app.inject({
        method: 'POST', url: '/api/media/' + file.id + '/link?series=1', headers
      })).json().url);
      const playlist = (await app.inject(link.pathname + link.search)).body;
      expect(playlist.match(/#EXTINF/g)).toHaveLength(1);
      expect(playlist).toContain('/api/media/' + file.id + '/stream');
      if (url !== '/api/media/' + file.id) expect(playlist).not.toContain(url);
    }
  });

  it('issues a read-only, IP-scoped media playlist only for an explicit series request', async () => {
    const { app, url } = await fixture();
    const link = async (suffix: string) => new URL((await app.inject({
      method: 'POST', url: url + '/link' + suffix, headers
    })).json().url);
    const single = await link('');
    expect((await app.inject(url + '/playlist.m3u' + single.search)).statusCode).toBe(403);
    const playlist = await link('?series=1');
    expect(playlist.pathname).toEqual(url + '/playlist.m3u');
    const path = playlist.pathname + playlist.search;
    expect((await app.inject({ url: path, remoteAddress: '127.0.0.2' })).statusCode).toBe(403);
    const response = await app.inject(path);
    expect(response.headers['content-type']).toContain('audio/x-mpegurl');
    const [head, info, href] = response.body.trim().split('\n');
    expect(head).toBe('#EXTM3U');
    expect(info).toContain('第 3 集');
    const stream = new URL(href);
    expect(stream.pathname).toBe(url + '/stream');
    expect(stream.search).toBe(playlist.search);
    expect((await app.inject(stream.pathname + stream.search)).body).toBe('0123456789');
    expect((await app.inject({ url: stream.pathname + stream.search, remoteAddress: '127.0.0.2' })).statusCode).toBe(403);
    expect((await app.inject({ url, method: 'DELETE', headers })).statusCode).toBe(204);
    expect((await app.inject(path)).statusCode).toBe(403);
  });

  it('removes browser preparation and progress endpoints without reading or changing old resume data', async () => {
    const { app, repo, id, url } = await fixture();
    const key = 'playback:' + id;
    const old = JSON.stringify({ duration: 600, position: 120, revision: 1, played: [[0,120]] });
    await repo.setSetting(key, old);
    const get = vi.spyOn(repo, 'getSetting');
    expect((await app.inject({ method: 'POST', url: url + '/prepare', headers })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PUT', url: url + '/position', headers,
      payload: { revision: 1, position: 250, duration: 600 } })).statusCode).toBe(404);
    const file = (await app.inject({ url: '/api/media', headers })).json().files[0];
    expect(file).toMatchObject({ id, ready: true, watched: false, progress: 1 });
    for (const field of ['position', 'duration', 'revision', 'played']) expect(file).not.toHaveProperty(field);
    expect(get).not.toHaveBeenCalledWith(key);
    expect(await repo.getSetting(key)).toBe(old);
  });

  it('retains the local file index across restarts when qB is offline', async () => {
    const { app, url, repo, qb, root } = await fixture();
    qb.tasks.mockRejectedValue(new Error('offline'));
    const fresh = createMediaLibrary(repo, qb, { root });
    expect(await fresh.list()).toMatchObject({ online: false, files: [
      { ready: true, progress: 1, watched: false, episode: 3 }
    ] });
    expect((await app.inject({ method: 'DELETE', url, headers })).statusCode).toBe(409);
    expect(qb.detach).not.toHaveBeenCalled();
  });

  it.each(['missing', 'empty', 'not-directory', 'missingFiles'])('recovers a cached file after a root outage (%s)', async mode => {
    const { root, media, repo, qb, task, id, app, url } = await fixture();
    const index = await repo.getSetting('planner_media_v1');
    const link = new URL((await app.inject({ method: 'POST', url: url + '/link', headers })).json().url);
    qb.tasks.mockResolvedValue(mode === 'missingFiles' ? [{ ...task, state: 'missingFiles' }] : []);
    await rename(root, root + '-detached');
    try {
      if (mode === 'empty') await mkdir(root);
      if (mode === 'not-directory') await writeFile(root, 'unavailable');
      expect((await media.list()).files.filter(file => file.ready)).toEqual([]);
      expect((await app.inject(link.pathname + link.search)).statusCode).toBe(404);
      expect((await app.inject({ method: 'DELETE', url, headers })).statusCode).toBe(404);
      expect(await repo.getSetting('planner_media_v1')).toBe(index);
      expect(qb.detach).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
      await rename(root + '-detached', root);
    }
    qb.tasks.mockRejectedValue(new Error('offline'));
    expect((await createMediaLibrary(repo, qb, { root }).list()).files).toMatchObject([{ id, ready: true }]);
  });

  it.skipIf(process.platform !== 'darwin')('preserves only authorized WebDAV clones across an empty mount and restart', async () => {
    const { root, qb, repo, task } = await fixture();
    const vlcRoot = root + '-shared';
    cleanup.push(() => rm(vlcRoot, { recursive: true, force: true }));
    await mkdir(vlcRoot, { mode: 0o700 });
    const options = { root, vlcRoot, webdav: { url: 'https://dav.invalid/', username: 'demo' } };
    const folder = join(root, '1', '23');
    const path = join(folder, 'second.mp4');
    await mkdir(folder);
    await writeFile(path, 'second');
    const [row] = await repo.listSubjectProgressEpisodes();
    const rows = vi.spyOn(repo, 'listSubjectProgressEpisodes').mockResolvedValue([row, { ...row, id: 23, sort: 4 }]);
    qb.tasks.mockResolvedValue([task, { ...task, hash: 'b'.repeat(40), savePath: folder, contentPath: path }]);
    const [kept, revoked] = (await createMediaLibrary(repo, qb, options).list()).files;
    const old = root + '-unmounted';
    await rename(root, old);
    try {
      await mkdir(root);
      await writeFile(join(root, '.DS_Store'), 'mount placeholder');
      qb.tasks.mockResolvedValue([]);
      rows.mockResolvedValue([row]);
      const fresh = createMediaLibrary(repo, qb, options);
      expect((await fresh.list()).files).toEqual([]);
      await expect(fresh.open(kept.id)).rejects.toMatchObject({ statusCode: 404 });
      expect(await readFile(join(vlcRoot, kept.webdavPath!), 'utf8')).toBe('0123456789');
      await expect(readFile(join(vlcRoot, revoked.webdavPath!))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(root, { recursive: true, force: true });
      await rename(old, root);
    }
    const restored = createMediaLibrary(repo, qb, options);
    expect((await restored.list()).files).toEqual([kept]);
    await expect(restored.open(revoked.id)).rejects.toMatchObject({ statusCode: 404 });
  });

  it.each(['indexed', 'legacy'])('ignores replacement content and new episode folders after a root swap (%s)', async format => {
    const { root, folder, path, repo, qb, id } = await fixture();
    const key = 'planner_media_v1';
    if (format === 'legacy') {
      const rows = JSON.parse((await repo.getSetting(key))!);
      delete rows[0].rootId;
      await repo.setSetting(key, JSON.stringify(rows));
    }
    const before = await repo.getSetting(key);
    const old = root + '-detached';
    await rename(root, old);
    try {
      await mkdir(join(root, '1', '102'), { recursive: true });
      const fresh = createMediaLibrary(repo, qb, { root });
      expect((await fresh.list()).files).toEqual([]);
      expect(await repo.getSetting(key)).toBe(before);
      await mkdir(folder, { recursive: true });
      await writeFile(path, 'other disk');
      expect((await fresh.list()).files).toEqual([]);
      await expect(fresh.open(id)).rejects.toMatchObject({ statusCode: 404 });
      expect(await repo.getSetting(key)).toBe(before);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rename(old, root);
    }
    qb.tasks.mockResolvedValue([]);
    expect((await createMediaLibrary(repo, qb, { root }).list()).files).toMatchObject([{ id, ready: true }]);
    expect(JSON.parse((await repo.getSetting(key))!)[0].rootId).toBeTruthy();
  });

  it('adopts a moved original by file identity and drops an individually removed file on the known root', async () => {
    const { root, path, repo, qb, id } = await fixture();
    const old = root + '-previous';
    cleanup.push(() => rm(old, { recursive: true, force: true }));
    await rename(root, old);
    await mkdir(root);
    await rename(join(old, '1'), join(root, '1'));
    qb.tasks.mockResolvedValue([]);
    const fresh = createMediaLibrary(repo, qb, { root });
    expect((await fresh.list()).files).toMatchObject([{ id, ready: true }]);
    await rm(path);
    expect((await fresh.list()).files).toEqual([]);
    expect(await repo.getSetting('planner_media_v1')).toBe('[]');
  });

  it('does not resurrect a previously finished task that became partial while the root was unavailable', async () => {
    const { root, media, repo, qb, task, id } = await fixture();
    const old = root + '-detached';
    await rename(root, old);
    try {
      task.progress = 0.2;
      task.state = 'downloading';
      expect((await media.list()).files).toMatchObject([{ ready: false, progress: 0.2 }]);
    } finally {
      await rename(old, root);
    }
    qb.tasks.mockRejectedValue(new Error('offline'));
    const fresh = createMediaLibrary(repo, qb, { root });
    expect((await fresh.list()).files).toEqual([]);
    await expect(fresh.open(id)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('shows download status only to managers and never offers incomplete tasks for playback', async () => {
    const { media, task, app, id } = await fixture();
    for (const [state, taskStatus] of [
      ['error', '出错'], ['missingFiles', '文件缺失'], ['pausedDL', '已暂停'], ['stoppedDL', '已暂停'],
      ['checkingUP', '校验中'], ['checkingDL', '校验中'], ['queuedDL', '排队中'], ['downloading', '下载中'],
      ['stalledDL', '等待资源'], ['metaDL', '获取元数据'], ['unknown', '未就绪']
    ]) {
      task.state = state;
      expect((await media.list()).files).toMatchObject([{ ready: false, taskStatus }]);
      await expect(media.open(id)).rejects.toMatchObject({ statusCode: 404 });
      const viewer = await app.inject({ url: '/api/media', remoteAddress: '192.0.2.4', headers });
      expect(viewer.json().files).toEqual([]);
    }
    task.state = 'stoppedUP';
    expect((await media.list()).files).toMatchObject([{ id, ready: true }]);
  });

  it.skipIf(process.platform !== 'darwin')('revalidates exact WebDAV paths offline without recreating or modifying exports', async () => {
    const { root, folder, qb, task, repo } = await fixture();
    const vlcRoot = join(root, 'shared');
    await mkdir(vlcRoot, { mode: 0o700 });
    const options = { root, vlcRoot, webdav: { url: 'https://dav.invalid/', username: 'demo' } };
    const contentPath = join(folder, 'another.mp4');
    await writeFile(contentPath, 'another');
    qb.tasks.mockResolvedValue([task, { ...task, hash: 'b'.repeat(40), contentPath }]);
    const exported = (await createMediaLibrary(repo, qb, options).list()).files;
    const originals = exported.map(file => join(vlcRoot, file.webdavPath!));
    const write = vi.spyOn(repo, 'setSetting');
    qb.tasks.mockRejectedValue(new Error('offline'));
    const fresh = createMediaLibrary(repo, qb, options);
    expect(await fresh.list()).toMatchObject({ online: false, files: exported });
    await rm(originals[0]);
    await writeFile(originals[1], 'unowned');
    const offline = await fresh.list();
    expect(offline.files).toHaveLength(2);
    expect(offline.files.every(file => !file.webdavPath)).toBe(true);
    await expect(readFile(originals[0])).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(originals[1], 'utf8')).toBe('unowned');
    expect(write).not.toHaveBeenCalled();
  });

  it('never serves a partial file, changed inode, symbolic link, hard link or ambiguous pack', async () => {
    const { media, id, path, folder, root, task, qb } = await fixture();
    task.progress = 0.5;
    expect((await media.list()).files[0]).toMatchObject({ ready: false, progress: 0.5, watched: false });
    await expect(media.open(id)).rejects.toMatchObject({ statusCode: 404 });
    task.progress = 1;
    const other = join(root, 'secret.mp4');
    await rename(path, other);
    await symlink(other, path);
    expect((await media.list()).files).toHaveLength(0);
    await rm(path);
    await link(other, path);
    expect((await media.list()).files).toHaveLength(0);
    await rm(path);
    await writeFile(path, 'abcdefghij');
    await expect(media.open(id)).rejects.toMatchObject({ statusCode: 404 });
    task.contentPath = join(folder, 'pack');
    await mkdir(task.contentPath);
    await writeFile(join(task.contentPath,'movie.mkv'), 'test');
    expect((await media.list()).files[0].filename).toBe('movie.mkv');
    await writeFile(join(task.contentPath,'movie2.mkv'), 'test');
    expect((await media.list()).files).toHaveLength(0);
    task.contentPath = other;
    expect((await media.list()).files).toHaveLength(0);
    expect(qb.detach).not.toHaveBeenCalled();
  });

  it('detaches only the managed task and moves just the selected video into the trash', async () => {
    const { app, qb, url, folder, trashDir, forgetEpisode } = await fixture();
    await writeFile(join(folder,'sub.ass'), 'subtitle');
    const result = await app.inject({ method: 'DELETE', url, headers });
    expect(result.statusCode).toBe(204);
    expect(qb.detach).toHaveBeenCalledExactlyOnceWith('a'.repeat(40));
    expect(forgetEpisode).toHaveBeenCalledExactlyOnceWith(1,22);
    expect(await readdir(folder)).toEqual(['sub.ass']);
    expect(await readFile(join(trashDir, (await readdir(trashDir))[0]), 'utf8')).toBe('0123456789');
    expect((await app.inject({ url: url + '/stream', headers })).statusCode).toBe(404);
  });
});
