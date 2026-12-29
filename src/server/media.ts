import { createHash, randomBytes } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir, realpath, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { displaySubjectName, episodeProgress } from '../shared/format.js';
import type { MediaFile, MediaLibrary } from '../shared/media.js';
import { createVlcLibrary } from './vlc-library.js';
import type { QbTask } from './rss-downloads.js';
import type { SyncRepository } from './types.js';

type Store = Pick<SyncRepository, 'getSetting' | 'setSetting' | 'listSubjectProgressEpisodes'>;
type Client = { tasks(): Promise<QbTask[]>; detach(hash: string): Promise<void> };
type Options = {
  root: string;
  trashDir?: string;
  vlcRoot?: string;
  webdav?: MediaLibrary['webdav'];
  forgetEpisode?: (subjectId: number, episodeId: number) => Promise<void>;
};
type Entry = { path: string; hash: string; file: MediaFile };
const videoTypes: Record<string, string> = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska', '.webm': 'video/webm', '.ts': 'video/mp2t', '.avi': 'video/x-msvideo'
};
const taskLabels = new Map([
  ['error', '出错'], ['missingFiles', '文件缺失'], ['pausedDL', '已暂停'], ['stoppedDL', '已暂停'],
  ['checkingUP', '校验中'], ['checkingDL', '校验中'], ['checkingResumeData', '校验中'],
  ['queuedDL', '排队中'], ['downloading', '下载中'], ['forcedDL', '下载中'], ['stalledDL', '等待资源'],
  ['metaDL', '获取元数据'], ['forcedMetaDL', '获取元数据'], ['moving', '移动中'], ['allocating', '分配空间']
]);
const completed = z.array(z.object({
  id: z.string(), hash: z.string(), path: z.string(), subjectId: z.number().int().positive(), episodeId: z.number().int().positive()
}));
type RecordRow = z.infer<typeof completed>[number];
const indexKey = 'planner_media_v1';
const unavailable = () => Object.assign(new Error('文件不存在、已更换或尚未下载完成。'), { statusCode: 404 });
const conflict = (message: string) => Object.assign(new Error(message), { statusCode: 409 });
const mime = (path: string) => videoTypes[extname(path).toLowerCase()];
function identity(path: string, stat: Stats) {
  return createHash('sha256').update(JSON.stringify([path, stat.dev, stat.ino, stat.size, stat.mtimeMs])).digest('hex');
}

function completeTask(task: QbTask) {
  return task.progress >= 1 && /^(uploading|stoppedUP|pausedUP|queuedUP|stalledUP|forcedUP)$/i.test(task.state);
}

function ownsPath(task: QbTask, folder: string, path: string) {
  return task.savePath === folder && (path === task.contentPath || path.startsWith(task.contentPath + sep));
}

// An unmounted volume can leave an empty directory. Check only previously indexed subjects.
async function hasIndexedFolder(root: string, saved: RecordRow[]) {
  for (const id of new Set(saved.map(row => row.subjectId))) {
    const path = join(root, String(id));
    if (await realpath(path).catch(() => '') === path && (await lstat(path).catch(() => null))?.isDirectory()) return true;
  }
  return false;
}

async function inspect(path: string, base: string) {
  if (!path.startsWith(base + sep) || resolve(path) !== path || !mime(path)) return;
  const info = await lstat(path).catch(() => null);
  if (!info?.isFile() || info.nlink !== 1 || info.size <= 0 || await realpath(path).catch(() => '') !== path) return;
  return { id: identity(path, info), size: info.size };
}

// Only descend inside the single tagged task, never scan a user's downloads folder.
async function videos(path: string, base: string, depth = 0): Promise<string[]> {
  if (depth > 3 || !path.startsWith(base + sep) || await realpath(path).catch(() => '') !== path) return [];
  const info = await lstat(path).catch(() => null);
  if (info?.isFile()) return mime(path) ? [path] : [];
  if (!info?.isDirectory()) return [];
  const children = await readdir(path, { withFileTypes: true });
  const found: string[] = [];
  for (const item of children.slice(0, 256)) {
    if (item.name.startsWith('.') || /^(sample|预览)(?:\.|$)/i.test(item.name)) continue;
    const child = join(path, item.name);
    if (item.isFile() && mime(child)) found.push(child);
    if (item.isDirectory()) found.push(...await videos(child, base, depth + 1));
    if (found.length > 1) break;
  }
  return found;
}

export function createMediaLibrary(repo: Store, qb: Client, options: Options) {
  const root = resolve(options.root);
  if (root === sep || options.root !== root) throw new Error('请配置独立的媒体绝对目录。');
  const entries = new Map<string, Entry>();
  const vlc = options.vlcRoot ? createVlcLibrary(options.vlcRoot, repo) : null;
  let webdavPaths = new Map<string, string>();
  let lastExport = '';
  let nextCheck = 0;
  async function updateVlc(retained: string[] = []) {
    if (!vlc) return;
    const snapshot = JSON.stringify([retained, [...entries.values()].map(({ file }) => [file.id, file.title, file.episode]).sort()]);
    if (snapshot === lastExport && Date.now() < nextCheck) return;
    try {
      webdavPaths = await vlc.sync(entries.values(), { retained });
      lastExport = snapshot;
      nextCheck = Date.now() + 5 * 60_000;
    } catch {
      process.stderr.write('Watch Planner: 共享目录同步失败，将自动重试。\n');
    }
  }
  const base = (s: number, e: number) => join(root, String(s), String(e));
  let pending = Promise.resolve();
  function locked<T>(fn: () => Promise<T>) {
    const result = pending.then(fn);
    pending = result.then(() => undefined, () => undefined);
    return result;
  }
  async function scan(): Promise<MediaLibrary> {
    const tasks = await qb.tasks().catch(() => null);
    const stored = (await repo.getSetting(indexKey)) ?? '[]';
    const saved = completed.parse(JSON.parse(stored));
    const records: RecordRow[] = [];
    const next = new Map<string, Entry>();
    const files: MediaFile[] = [];
    const episodes = new Map<number, Awaited<ReturnType<Store['listSubjectProgressEpisodes']>>>();
    async function info(subjectId: number, episodeId: number) {
      if (!episodes.has(subjectId)) episodes.set(subjectId, await repo.listSubjectProgressEpisodes(subjectId));
      const ep = episodes.get(subjectId)?.find(row => row.subjectId === subjectId && row.id === episodeId && row.episodeType === 0);
      if (!ep) return;
      return { subjectId, episodeId, title: displaySubjectName(ep.subjectName, ep.subjectNameCn),
        episode: episodeProgress(ep), watched: ep.collectionType === 2 };
    }
    async function add(row: RecordRow) {
      const { path, hash, subjectId, episodeId } = row;
      const checked = await inspect(path, base(subjectId, episodeId));
      if (!checked || (row.id && row.id !== checked.id) || next.has(checked.id)) return;
      const details = await info(subjectId, episodeId);
      if (!details) return;
      const file: MediaFile = { ...details, ...checked, filename: basename(path), ready: true, progress: 1 };
      next.set(file.id, { hash, path, file });
      records.push({ ...row, id: file.id });
      files.push(file);
    }
    const active = new Map(tasks?.map(task => [task.hash, task]));
    for (const row of saved) if (!active.has(row.hash)) await add(row);
    for (const task of tasks ?? []) {
      const ids = relative(root, task.savePath).split(sep);
      if (ids.length !== 2 || !ids.every(n => /^[1-9]\d*$/.test(n) && Number.isSafeInteger(+n))) continue;
      const [subjectId, episodeId] = ids.map(Number);
      if (task.savePath !== base(subjectId, episodeId)) continue;
      const details = await info(subjectId, episodeId);
      if (!details) continue;
      if (!completeTask(task)) {
        files.push({ ...details, id: 'task-' + task.hash, ready: false, progress: task.progress, size: task.size,
          filename: basename(task.name), taskStatus: taskLabels.get(task.state) ?? '未就绪' });
        continue;
      }
      const candidates = await videos(task.contentPath, task.savePath);
      if (candidates.length === 1) await add({ id: '', hash: task.hash, subjectId, episodeId, path: candidates[0] });
    }
    // Preserve the index and verified clones during a root outage. Only freshly inspected files enter the player.
    const rootOffline = !records.length && saved.length > 0 && !await hasIndexedFolder(root, saved);
    if (rootOffline) {
      for (const row of saved) {
        const task = active.get(row.hash);
        const folder = base(row.subjectId, row.episodeId);
        if (!row.path.startsWith(folder + sep) || resolve(row.path) !== row.path) continue;
        if (task) {
          const missing = task.state === 'missingFiles' && task.progress === 1;
          if (!ownsPath(task, folder, row.path) || (!completeTask(task) && !missing)) continue;
        }
        if (await info(row.subjectId, row.episodeId)) records.push(row);
      }
    }
    const serialized = rootOffline && records.length === saved.length ? stored : JSON.stringify(records);
    if (tasks && serialized !== stored) await repo.setSetting(indexKey, serialized);
    entries.clear();
    for (const [key, value] of next) entries.set(key, value);
    if (tasks) {
      await updateVlc(rootOffline ? records.map(row => row.id) : []);
    } else if (vlc && options.webdav) {
      lastExport = '';
      webdavPaths = entries.size
        ? await vlc.sync(entries.values(), { readOnly: true }).catch(() => new Map())
        : new Map();
    }
    if (options.webdav) {
      for (const file of files) {
        const path = webdavPaths.get(file.id);
        if (path) file.webdavPath = path;
      }
    }
    // qB returns tasks in arbitrary order. A completed download must stay in its episode slot.
    files.sort((a, b) => a.subjectId - b.subjectId || a.episode - b.episode
      || Number(b.ready) - Number(a.ready) || a.filename.localeCompare(b.filename) || a.id.localeCompare(b.id));
    return { available: true, online: tasks !== null, webdav: vlc ? options.webdav : undefined, files };
  }
  async function find(id: string) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw unavailable();
    if (!entries.has(id)) await locked(scan);
    const entry = entries.get(id);
    if (!entry || (await inspect(entry.path, base(entry.file.subjectId, entry.file.episodeId)))?.id !== id) throw unavailable();
    return entry;
  }
  return {
    list: () => locked(scan),
    async open(id: string) {
      const { path, file } = await find(id);
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => { throw unavailable(); });
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.nlink !== 1 || identity(path, info) !== id) throw unavailable();
        return { handle, size: info.size, filename: file.filename, type: mime(path) };
      } catch (error) {
        await handle.close();
        throw error;
      }
    },
    async trash(id: string) {
      const selected = await find(id);
      return locked(async () => {
        const library = await scan();
        if (!library.online) throw conflict('移除前需要连接 qBittorrent 确认任务状态。');
        const entry = entries.get(id);
        if (!entry || selected.hash !== entry.hash) throw unavailable();
        const { path, file, hash } = entry;
        const trash = options.trashDir ?? join(homedir(), '.Trash');
        if (await realpath(trash).catch(() => '') !== trash) throw conflict('无法访问废纸篓，文件已保留。');
        const task = (await qb.tasks()).find(row => row.hash === hash);
        if (task) {
          if (task.progress < 1 || !ownsPath(task, base(file.subjectId, file.episodeId), path)) {
            throw conflict('下载任务发生变化，请刷新。');
          }
          await qb.detach(hash);
        }
        if ((await inspect(path, base(file.subjectId, file.episodeId)))?.id !== id) throw unavailable();
        const dest = join(trash, randomBytes(8).toString('hex') + '-' + file.filename.slice(-64));
        await rename(path, dest).catch(() => { throw conflict('移动失败，原文件已保留。请检查 Mac 废纸篓权限。'); });
        entries.delete(id);
        await updateVlc();
        if (!library.files.some(other => other.id !== id && other.episodeId === file.episodeId)) {
          await options.forgetEpisode?.(file.subjectId, file.episodeId);
        }
      });
    }
  };
}

export type MediaService = ReturnType<typeof createMediaLibrary>;
