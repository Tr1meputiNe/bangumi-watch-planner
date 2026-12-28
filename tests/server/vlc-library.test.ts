import { mkdtemp, mkdir, realpath, readFile, writeFile, rm, stat, readdir, symlink, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVlcLibrary } from '../../src/server/vlc-library.js';
import type { MediaFile } from '../../src/shared/media.js';

describe.skipIf(process.platform !== 'darwin')('VLC directory on APFS', () => {
  let base: string, root: string, source: string, folder: string, target: string;
  const file: MediaFile = { id: 'episode', ready: true, title: '测试', episode: 1, episodeId: 473, subjectId: 42,
    filename: 'original.mkv', size: 4, progress: 1, watched: false };
  const settings = new Map<string, string>();
  const repo = {
    getSetting: async (key: string) => settings.get(key) ?? null,
    setSetting: vi.fn(async (key: string, value: string) => { settings.set(key, value); })
  };
  function sync(...files: MediaFile[]) {
    return createVlcLibrary(root, repo).sync(files.map(file => ({ path: source, file })));
  }
  beforeEach(async () => {
    base = await mkdtemp(join(await realpath(tmpdir()), 'bwp-clones-'));
    root = join(base, 'VLC');
    source = join(base, 'original.mkv');
    folder = join(root, '测试');
    target = join(folder, '第 01 集.mkv');
    await mkdir(root, { mode: 0o700 });
    await writeFile(source, 'film');
    settings.clear();
    repo.setSetting.mockClear();
  });
  afterEach(async () => { await rm(base, { recursive: true, force: true }); });

  it('creates a distinct clone only once, handles restarts and cleans up when the source leaves', async () => {
    await sync({ ...file, ready: false });
    expect(await readdir(root)).toEqual([]);
    await sync(file);
    const dst = await stat(target);
    expect(dst.ino).not.toBe((await stat(source)).ino);
    expect(await readFile(target, 'utf8')).toBe('film');
    const writes = repo.setSetting.mock.calls.length;
    await sync(file);
    expect((await stat(target)).ino).toBe(dst.ino);
    expect(repo.setSetting.mock.calls.length).toBe(writes);
    await sync();
    expect(await readdir(root)).toEqual([]);
    expect(await readFile(source, 'utf8')).toBe('film');
  });

  async function legacyFolder() {
    const old = join(root, '测试 [42]');
    const name = '第 01 集.mkv';
    await mkdir(old);
    await writeFile(join(old, name), 'film');
    const s = await stat(join(old, name), { bigint: true });
    // Keep all timestamp digits, just as the pre-migration Python manifest does.
    const signature = [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(',');
    settings.set('planner_vlc_clones_v1',
      '[{"id":"episode","folder":"测试 [42]","name":"第 01 集.mkv","signature":[' + signature + '],"ownedFolder":true}]');
    return old;
  }

  it('migrates a managed numbered folder, preserving matching subtitles and the original video', async () => {
    const old = await legacyFolder();
    const subtitle = '第 01 集.zh-Hans.ass';
    await writeFile(join(old, subtitle), 'sub');
    const paths = await sync(file);
    expect(paths.get(file.id)).toBe('测试/第 01 集.mkv');
    expect(await readdir(root)).toEqual(['测试']);
    expect(await readFile(join(folder, subtitle), 'utf8')).toBe('sub');
    expect(await readFile(target, 'utf8')).toBe('film');
    expect(await readFile(source, 'utf8')).toBe('film');
    const writes = repo.setSetting.mock.calls.length;
    expect(await sync(file)).toEqual(paths);
    expect(repo.setSetting.mock.calls.length).toBe(writes);
    await sync();
    expect(await readdir(folder)).toEqual([subtitle]);
  });

  it('never replaces an existing destination during migration and keeps new episodes in the same folder', async () => {
    const old = await legacyFolder();
    const ino = (await stat(join(old, '第 01 集.mkv'))).ino;
    await mkdir(folder);
    const next = { ...file, id: 'next', episode: 2 };
    const paths = await sync(file, next);
    expect(paths.get(file.id)).toBe('测试 (2)/第 01 集.mkv');
    expect(paths.get(next.id)).toBe('测试 (2)/第 02 集.mkv');
    expect((await stat(join(root, paths.get(file.id)!))).ino).toBe(ino);
    expect(await readdir(folder)).toEqual([]);
    await sync();
    expect(await readdir(root)).toEqual(['测试']);
  });

  it('leaves unknown content in place and retires only verified old clones after a successful export', async () => {
    const old = await legacyFolder();
    await writeFile(join(old, 'note'), 'mine');
    const subtitle = '第 01 集.srt';
    await writeFile(join(old, subtitle), 'sub');
    await mkdir(folder);
    await writeFile(target, 'user');
    await sync({ ...file, size: 99 });
    expect(await readFile(join(old, '第 01 集.mkv'), 'utf8')).toBe('film');
    const paths = await sync(file);
    expect(paths.get(file.id)).toBe('测试 (2)/第 01 集.mkv');
    expect(await readFile(join(root, paths.get(file.id)!), 'utf8')).toBe('film');
    expect(await readFile(target, 'utf8')).toBe('user');
    expect(await readFile(join(root, '测试 (2)', subtitle), 'utf8')).toBe('sub');
    expect(await readFile(join(old, subtitle), 'utf8')).toBe('sub');
    expect(await readdir(old)).toEqual(['note', subtitle]);
  });

  it('retains the playable old path when the subtitle destination is occupied', async () => {
    const next = { ...file, id: 'next', episode: 2 };
    await sync(next);
    const key = 'planner_vlc_clones_v1';
    const current = settings.get(key)!;
    const old = await legacyFolder();
    settings.set(key, current.slice(0, -1) + ',' + settings.get(key)!.slice(1));
    const subtitle = '第 01 集.srt';
    await writeFile(join(old, subtitle), 'original');
    await writeFile(join(folder, subtitle), 'user');
    const paths = await sync(file, next);
    expect(paths.get(file.id)).toBe('测试 [42]/第 01 集.mkv');
    expect(await readFile(join(root, paths.get(file.id)!), 'utf8')).toBe('film');
    expect(await readFile(join(old, subtitle), 'utf8')).toBe('original');
    expect(await readFile(join(folder, subtitle), 'utf8')).toBe('user');
    expect(await readdir(folder)).not.toContain('第 01 集.mkv');
  });

  it('assigns stable, distinct names across equal titles, repeated episodes, rescans and restarts', async () => {
    const second = { ...file, id: 'extra' };
    const other = { ...file, id: 'other', subjectId: 99 };
    const paths = await sync(other, second, file);
    expect(paths.get(file.id)).toBe('测试/第 01 集.mkv');
    expect(paths.get(second.id)).toBe('测试/第 01 集 (2).mkv');
    expect(paths.get(other.id)).toBe('测试 (2)/第 01 集.mkv');
    expect(await sync(file, second, other)).toEqual(paths);
    expect((await sync(other)).get(other.id)).toBe(paths.get(other.id));
    const next = { ...other, id: 'new', episode: 2 };
    expect((await sync(next, other)).get(next.id)).toBe('测试 (2)/第 02 集.mkv');
    await sync();
    expect(await readdir(root)).toEqual([]);
  });

  it('leaves user additions, edits and replacement files alone', async () => {
    await sync(file, { ...file, id: 'other', episode: 2 });
    await writeFile(target, 'edit');
    await writeFile(join(base, 'new'), 'user');
    await rename(join(base, 'new'), join(folder, '第 02 集.mkv'));
    await writeFile(join(folder, 'note'), 'note');
    await sync(file);
    await sync();
    expect(await readFile(target, 'utf8')).toBe('edit');
    expect(await readFile(join(folder, '第 02 集.mkv'), 'utf8')).toBe('user');
    expect(await readFile(join(folder, 'note'), 'utf8')).toBe('note');
  });

  it('recreates missing clones and will not follow a substituted directory on cleanup', async () => {
    await sync(file);
    await rm(target);
    await sync(file);
    expect(await readFile(target, 'utf8')).toBe('film');
    const displaced = join(base, 'moved');
    await rename(folder, displaced);
    await symlink(displaced, folder);
    await sync();
    expect(await readFile(join(displaced, '第 01 集.mkv'), 'utf8')).toBe('film');
  });

  it('never adopts a preexisting file or removes a user-created folder', async () => {
    await mkdir(folder);
    await writeFile(target, 'mine');
    await sync(file, { ...file, id: 'next', episode: 2 });
    await sync();
    expect(await readFile(target, 'utf8')).toBe('mine');
    expect(await readdir(folder)).toEqual(['第 01 集.mkv']);
  });

  it('ignores conflicting symlinks and cannot escape via a title, directory, or source', async () => {
    const outside = join(base, 'outside');
    await mkdir(outside);
    await symlink(outside, folder);
    await sync(file);
    expect(await readdir(outside)).toEqual([]);
    await sync({ ...file, title: '../../outside/..', subjectId: 100 });
    expect(await readdir(outside)).toEqual([]);
    await rename(source, source + '.original');
    await symlink(source + '.original', source);
    expect((await sync({ ...file, id: 'unsafe', subjectId: 101 })).size).toBe(0);
    expect(await readdir(root)).toEqual(['测试']);
    await rename(root, root + '.original');
    await symlink(outside, root);
    await expect(sync(file)).rejects.toThrow();
    expect(await readdir(outside)).toEqual([]);
  });
});
