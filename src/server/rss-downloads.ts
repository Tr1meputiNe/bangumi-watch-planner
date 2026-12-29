import { lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isValidDate, todayInShanghai } from '../shared/date.js';
import { episodeProgress } from '../shared/format.js';
import { readMediaIndex, rootIdentity, verifiedRootId } from './media-index.js';
import { readMikanData } from './mikan.js';
import { bindingSchema, chooseRelease, containsMkvFile, episodeNumber, hasChineseSubtitles, matchesTitle, withMetadata, type Article, type Release } from './rss-releases.js';
import { z } from 'zod';
import type { EpisodeRow, SyncRepository } from './types.js';

const feedHosts = new Set(['mikanime.tv', 'mikanani.me']);
const storageKey = 'mikan_rss_bindings';
const confirmationDelay = 5 * 60_000;
const jobSchema = z.object({
  id: z.string(),
  url: z.string(),
  episode: z.number().nullable(),
  episodeId: z.number().int().positive().optional(),
  auto: z.boolean(),
  sent: z.boolean(),
  pendingRoot: z.object({ path: z.string(), id: z.string() }).optional(),
  // A number is an asynchronous receipt, null is confirmed. Older records have no receipt type.
  pendingSince: z.number().nullable().optional()
});
const storedSchema = bindingSchema.extend({
  since: z.number(),
  baselinePending: z.boolean().optional(),
  baseline: z.array(z.string()),
  baselineEpisodes: z.array(z.number()).default([]),
  removedEpisodeIds: z.array(z.number().int().positive()).default([]),
  jobs: z.array(jobSchema)
});
type Stored = z.infer<typeof storedSchema>;
type Job = z.infer<typeof jobSchema>;
type Feed = { url: string; articles: Article[]; hasError?: boolean; isLoading?: boolean };

export type DownloadAllResult = { added: number; existing: number; missing: number; failed: number; pending?: number };
export type RssState = {
  available: boolean;
  canVerifyFiles?: boolean;
  binding: z.infer<typeof bindingSchema> | null;
  episodes?: Array<{
    id: number; episode: number; watched: boolean; queued: boolean; matched: boolean; pending?: boolean; recheckId?: string;
  }>;
  items: Array<{
    id: string; title: string; publishedAt: string; downloadable: boolean; episode: number | null; matches: boolean; queued: boolean; episodeQueued?: boolean; pending?: boolean; subtitleEligible?: boolean;
  }>;
};
export const unavailableRss: RssState = { available: false, binding: null, items: [] };

function failure(message: string, statusCode: number): Error {
  return Object.assign(new Error(message), { statusCode, expose: true });
}

function mikanUrl(input: string): URL | null {
  try {
    const url = new URL(input);
    return url.protocol === 'https:' && feedHosts.has(url.hostname) && !url.username && !url.password && !url.port
      ? url : null;
  } catch {
    return null;
  }
}

function canonicalFeed(input: string): string {
  const url = mikanUrl(input);
  const idFromPage = url?.pathname.match(/^\/Home\/Bangumi\/(\d{1,8})\/?$/i)?.[1];
  const idFromFeed = url?.pathname.toLowerCase() === '/rss/bangumi' ? url.searchParams.get('bangumiId') : null;
  const id = idFromPage ?? idFromFeed;
  if (!id || !/^[1-9]\d{0,7}$/.test(id)) throw failure('请输入蜜柑的单番页面或整番 RSS 链接。', 400);
  return 'https://mikanime.tv/RSS/Bangumi?bangumiId=' + id;
}

function torrentUrl(input: string | undefined): string | null {
  const url = input && mikanUrl(input);
  return url && !url.search && !url.hash && /^\/Download\/\d{8}\/[A-Za-z0-9_-]{1,128}\.torrent$/i.test(url.pathname) ? url.href : null;
}

function allFeeds(tree: unknown): Feed[] {
  if (!tree || typeof tree !== 'object' || Array.isArray(tree)) return [];
  const obj = tree as Record<string, unknown>;
  if (typeof obj.url === 'string') {
    const article = z.object({
      id: z.string().min(1).max(512), title: z.string().min(1).max(2048),
      date: z.string().default(''), torrentURL: z.string().optional()
    });
    const feed = z.object({
      url: z.string(), hasError: z.boolean().optional(), isLoading: z.boolean().optional(),
      articles: z.array(z.unknown()).default([])
    }).safeParse(obj);
    if (!feed.success) return [];
    return [{ ...feed.data, articles: feed.data.articles.flatMap((row) => {
      const parsed = article.safeParse(row);
      return parsed.success ? [parsed.data] : [];
    }) }];
  }
  return Object.values(obj).flatMap(allFeeds);
}

type QbConfig = { url: string; username: string; password: string; mediaRoot?: string };
type Target = { subjectId: number; episodeId: number; rootId?: string };
type QbApi = {
  readonly mediaRoot?: string;
  managed?: boolean;
  occupiedEpisodes?(subjectId: number, jobs?: Job[]): Promise<Set<number>>;
  items(): Promise<Feed[]>;
  assertReady(url: string): Promise<void>;
  addFeed(url: string, subjectId: number): Promise<void>;
  addTorrent(url: string, target?: Target): Promise<void | 'pending'>;
  verifyEmpty?(url: string, target: Target): Promise<void>;
  hasMkv?(url: string): Promise<boolean>;
  metadata?(url: string, articles: Article[]): Promise<Article[]>;
};
export type QbTask = {
  hash: string; savePath: string; contentPath: string; name: string; progress: number; size: number; state: string;
};
const plannerTag = 'BangumiWatchPlanner';
const hashPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

function torrentHash(url: string) {
  const hash = torrentUrl(url)?.split('/').pop()?.split('.')[0];
  return hash && hashPattern.test(hash) ? hash.toLowerCase() : undefined;
}

const taskSchema = z.object({
  hash: z.string().regex(hashPattern), save_path: z.string(), content_path: z.string(),
  tags: z.string().default(''), name: z.string(), progress: z.number().min(0).max(1),
  size: z.number().nonnegative(), state: z.string()
});
type TaskRow = z.infer<typeof taskSchema>;

function sameFeed(a: string, b: string) {
  // The two official hosts redirect to one another. Do not equate filtered feeds with full feeds.
  return a === b || a.replace('https://mikanani.me/', 'https://mikanime.tv/') === b;
}

async function hasContents(folder: string) {
  return (await readdir(folder, { withFileTypes: true })).some((entry) => entry.name !== '.DS_Store' || !entry.isFile());
}

async function checkDirectory(root: string, target: Target, create = true) {
  const parts = [target.subjectId, target.episodeId];
  if (!parts.every((id) => Number.isSafeInteger(id) && id > 0)) throw failure('缺少有效单集编号。', 400);
  let folder = root;
  const rootId = await rootIdentity(root);
  if (!rootId || (target.rootId && rootId !== target.rootId)) throw failure('媒体目录不可用或已更换。', 409);
  for (const id of parts) {
    folder = join(folder, String(id));
    if (create) await mkdir(folder, { mode: 0o700 }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    if (!(await lstat(folder)).isDirectory() || await realpath(folder) !== folder) {
      throw failure('下载目录与配置不一致。', 409);
    }
  }
  if (await hasContents(folder)) {
    throw failure('该集目录已有文件，为避免覆盖请先核对。', 409);
  }
  return folder;
}

export function createQbRssClient(config: QbConfig, send: typeof fetch = fetch): QbApi & {
  health(): Promise<string>;
  tasks(): Promise<QbTask[]>;
  detach(hash: string): Promise<void>;
} {
  const root = config.mediaRoot && resolve(config.mediaRoot);
  if (config.mediaRoot !== undefined && (!root || !isAbsolute(config.mediaRoot) || root === sep)) {
    throw new Error('请指定独立的媒体目录绝对路径。');
  }
  const base = new URL(config.url);
  if (!['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname)
      || base.protocol !== 'http:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
    throw new Error('BWP_QB_RSS_URL 必须指向本机的 HTTP 转发端口。');
  }
  let cookie = '';
  let loginPending: Promise<string> | undefined;
  async function request(path: string, form?: Record<string, string>, session = '') {
    try {
      return await send(new URL('/api/v2/' + path, base), {
        method: form ? 'POST' : 'GET', body: form ? new URLSearchParams(form) : undefined,
        headers: { Referer: base.origin + '/', ...(session && { Cookie: session }) },
        redirect: 'error', signal: AbortSignal.timeout(8_000)
      });
    } catch {
      throw failure('暂时无法连接 qBittorrent。', 503);
    }
  }
  async function login() {
    if (cookie) return cookie;
    loginPending ??= (async () => {
      const response = await request('auth/login', { username: config.username, password: config.password });
      const session = response.headers.getSetCookie().find((value) => /^(?:SID|QBT_SID_\d+)=/.test(value));
      if (!response.ok || !session) throw failure('qBittorrent 登录失败，请检查服务端配置。', 503);
      cookie = session.split(';', 1)[0];
      return cookie;
    })().finally(() => { loginPending = undefined; });
    return loginPending;
  }

  async function call(path: string, form?: Record<string, string>): Promise<Response> {
    const session = await login();
    let response = await request(path, form, session);
    if (response.status === 403 || response.status === 401) {
      if (cookie === session) cookie = '';
      response = await request(path, form, await login());
    }
    if (!response.ok) throw failure('qBittorrent 请求失败，请稍后重试。', 502);
    return response;
  }

  function owned(row: TaskRow): boolean {
    if (!root || !row.tags.split(',').some((tag) => tag.trim() === plannerTag)) return false;
    const ids = relative(root, row.save_path).split(sep);
    if (ids.length !== 2 || !ids.every((id) => /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)))) return false;
    const save = join(root, ...ids);
    return row.save_path.replace(/\/$/, '') === save && row.content_path.startsWith(save + sep)
      && resolve(row.content_path) === row.content_path;
  }
  async function taskRows(strict = false): Promise<TaskRow[]> {
    const rows = await (await call('torrents/info')).json();
    if (!Array.isArray(rows)) throw failure('无法确认下载任务。', 502);
    return rows.flatMap((row) => {
      const parsed = taskSchema.safeParse(row);
      if (strict && !parsed.success) throw failure('无法确认下载任务。', 502);
      return parsed.success ? [parsed.data] : [];
    });
  }

  // Without a managed folder only an exact hash proves a submission succeeded.
  // An absent task cannot establish that files are absent.
  async function confirmedEpisodes(jobs: Job[] = []) {
    const receipts = jobs.flatMap(job => {
      const hash = job.sent && job.pendingSince != null && torrentHash(job.url);
      return hash && job.episodeId ? [{ hash, id: job.episodeId }] : [];
    });
    if (!receipts.length) return new Set<number>();
    const hashes = new Set((await taskRows()).map(row => row.hash.toLowerCase()));
    return new Set(receipts.filter(receipt => hashes.has(receipt.hash)).map(receipt => receipt.id));
  }

  async function checkTasks(destination: string, url: string) {
    const hash = torrentHash(url);
    if (!hash) throw failure('缺少可验证的种子编号。', 400);
    for (const row of await taskRows(true)) {
      const here = resolve(row.save_path) === destination;
      if (row.hash.toLowerCase() === hash) {
        if (here && owned(row)) return true;
        throw failure('该资源已在其他位置下载，未更改现有任务。', 409);
      }
      if (here) throw failure('该集已有下载任务，请先核对本地文件。', 409);
    }
    return false;
  }

  return {
    managed: Boolean(root),
    mediaRoot: root,
    verifyEmpty: root ? async (url, target) => {
      const folder = await checkDirectory(root, target, false).catch(() => {
        throw failure('无法确认原下载目录为空，已保留记录。', 409);
      });
      if (await checkTasks(folder, url)) throw failure('已找到下载任务，请刷新条目。', 409);
      if (target.rootId && await rootIdentity(root) !== target.rootId) throw failure('媒体目录发生变化，已保留记录。', 409);
    } : undefined,
    occupiedEpisodes: root ? async (subjectId) => {
      const folder = join(root, String(subjectId));
      const occupied = new Set<number>();
      for (const task of await taskRows()) {
        const id = relative(folder, task.save_path);
        if (/^[1-9]\d*$/.test(id)) occupied.add(Number(id));
      }
      // Check existing files even after qB has forgotten a task. Never create a
      // directory or follow a symlink during this read-only inventory.
      try {
        if (!(await lstat(root)).isDirectory() || !(await lstat(folder)).isDirectory()) {
          throw failure('下载目录与配置不一致。', 409);
        }
        for (const entry of await readdir(folder, { withFileTypes: true })) {
          if (entry.isDirectory() && /^[1-9]\d*$/.test(entry.name) && await hasContents(join(folder, entry.name))) {
            occupied.add(Number(entry.name));
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      return occupied;
    } : (_subjectId, jobs) => confirmedEpisodes(jobs),
    hasMkv: root ? async (url) => {
      const source = torrentUrl(url);
      if (!source || !/\/[a-f0-9]{40}\.torrent$/i.test(source)) return false;
      const data = await readMikanData(send, source, 'application/x-bittorrent', 256 * 1024, 2500).catch(() => null);
      return data !== null && containsMkvFile(data);
    } : undefined,
    metadata: root ? (url, articles) => withMetadata(send, url, articles) : undefined,
    async health() {
      const version = (await (await call('app/version')).text()).trim();
      if (!/^v?\d+\.\d+/.test(version)) throw failure('无法确认 qBittorrent 版本。', 502);
      return version;
    },
    async tasks() {
      if (!root) return [];
      return (await taskRows()).filter(owned).map(({ hash, save_path, content_path, name, progress, size, state }) =>
        ({ hash, savePath: resolve(save_path), contentPath: content_path, name, progress, size, state }));
    },
    async detach(hash) {
      if (!hashPattern.test(hash) || !(await taskRows()).some((row) => row.hash === hash && owned(row))) {
        throw failure('不能移除未受管的任务。', 403);
      }
      await call('torrents/delete', { hashes: hash, deleteFiles: 'false' });
    },
    async items() {
      const response = await call('rss/items?withData=true');
      return allFeeds(await response.json());
    },
    async assertReady(url) {
      const settings = await (await call('app/preferences')).json() as { rss_processing_enabled?: boolean };
      if (!settings.rss_processing_enabled) throw failure('请在 qBittorrent 启用 RSS 读取。', 409);
      const rules = await (await call('rss/rules')).json() as Record<string, { enabled?: boolean; affectedFeeds?: string[] }>;
      if (Object.values(rules).some((rule) => rule.enabled && rule.affectedFeeds?.some((feed) => sameFeed(feed, url)))) {
        throw failure('这个 RSS 已有启用的 qBittorrent 下载规则，请先暂停该规则。', 409);
      }
    },
    async addFeed(url, subjectId) {
      const id = new URL(url).searchParams.get('bangumiId');
      await call('rss/addFeed', { url: url.replace('https://mikanime.tv/', 'https://mikanani.me/'), path: 'Watch Planner ' + subjectId + ' - Mikan ' + id });
    },
    async addTorrent(url, target) {
      const urls = torrentUrl(url);
      if (!urls) throw failure('无效的单番种子来源。', 400);
      const form: Record<string, string> = { urls };
      if (root) {
        if (!target) throw failure('缺少单集下载目标。', 400);
        const destination = join(root, String(target.subjectId), String(target.episodeId));
        if (await checkTasks(destination, urls)) return;
        form.savepath = await checkDirectory(root, target);
        if (target.rootId && await rootIdentity(root) !== target.rootId) throw failure('媒体目录发生变化，请刷新。', 409);
        Object.assign(form, { tags: plannerTag, autoTMM: 'false', useDownloadPath: 'false', stopped: 'false', contentLayout: 'Original' });
      }
      const response = await call('torrents/add', form);
      const result = (await response.text()).trim();
      if (result.startsWith('{')) {
        const outcome = JSON.parse(result) as { success_count?: number; pending_count?: number; failure_count?: number };
        if (outcome.success_count === 1) return;
        if (outcome.pending_count === 1 && !outcome.failure_count) return 'pending';
      } else if (!result || /^Ok[.!]?$/i.test(result)) {
        return response.status === 202 ? 'pending' : undefined;
      }
      throw failure('qBittorrent 未接受这个种子。', 502);
    }
  };
}

export function createRssDownloads(
  repository: Pick<SyncRepository, 'getSetting' | 'setSetting' | 'getSubject' | 'listSubjectProgressEpisodes'>,
  qb: QbApi,
  clock = Date.now
) {
  let queue = Promise.resolve();
  function serialize<T>(fn: () => Promise<T>): Promise<T> {
    const work = queue.then(fn);
    queue = work.then(() => undefined, () => undefined);
    return work;
  }
  async function read() {
    const raw = await repository.getSetting(storageKey);
    return z.record(z.string(), storedSchema).parse(JSON.parse(raw ?? '{}'));
  }
  async function write(bindings: Record<string, Stored>) {
    await repository.setSetting(storageKey, JSON.stringify(bindings));
  }
  async function knownEpisodes(subjectId: number) {
    const numbers = new Map<number, EpisodeRow | null>();
    for (const row of await repository.listSubjectProgressEpisodes(subjectId)) {
      if (row.episodeType !== 0 || row.subjectId !== subjectId || !Number.isInteger(row.sort)) continue;
      for (const number of [row.sort, row.ep]) {
        if (number === null || !Number.isInteger(number) || number < 1) continue;
        numbers.set(number, !numbers.has(number) || numbers.get(number)?.id === row.id ? row : null);
      }
    }
    return numbers;
  }

  function knownEpisode(title: string, known: Map<number, EpisodeRow | null>) {
    const numbered = episodeNumber(title);
    return numbered === null ? null : known.get(numbered) ?? null;
  }

  function oldEpisodes(articles: Article[], known: Map<number, EpisodeRow | null>) {
    return articles.map(({ title }) => knownEpisode(title, known)?.sort ?? null).filter((value): value is number => value !== null);
  }
  function itemsForFeed(feeds: Feed[], url: string) {
    const feed = feeds.find((f) => sameFeed(f.url, url));
    if (feed?.hasError) throw failure('qBittorrent 暂时无法刷新这条蜜柑 RSS。', 502);
    return feed?.articles ?? [];
  }
  function sameEpisode(job: Job, row: EpisodeRow) {
    return job.episodeId === row.id || job.episode === row.sort;
  }

  // The version picker is capped at 100 entries. Both episode selection and
  // submission must see the full feed, including aliases for the same episode.
  function manualOptions(binding: Stored, known: Map<number, EpisodeRow | null>, articles: Article[], now: number) {
    const today = todayInShanghai(new Date(now));
    const candidates = new Map<EpisodeRow, Release[]>();
    for (const article of articles) {
      const row = knownEpisode(article.title, known);
      if (!row) continue;
      const options = candidates.get(row) ?? [];
      if (torrentUrl(article.torrentURL) && matchesTitle(article.title, binding) && hasChineseSubtitles(article.title)) {
        options.push({ article, date: Math.min(now, Date.parse(article.publishedAt ?? article.date) || now) });
      }
      candidates.set(row, options);
    }

    const rows = [...new Set(known.values())].filter((row): row is EpisodeRow => row !== null);
    return rows.flatMap(row => {
      const dated = isValidDate(row.airdate);
      if (dated && row.airdate > today) return [];
      const job = binding.jobs.find(job => sameEpisode(job, row));
      let options = candidates.get(row) ?? [];
      if (job) {
        // After a timeout only the same release is safe to resubmit.
        options = options.filter(({ article }) => article.id === job.id && torrentUrl(article.torrentURL) === job.url
          && job.episode === row.sort && (!job.episodeId || job.episodeId === row.id));
      }
      return [{ row, job, options, aired: dated || row.collectionType === 2 || candidates.has(row) }];
    });
  }

  function isPending(job: Job | undefined, occupied: boolean | undefined) {
    if (!job?.sent || occupied || job.pendingSince === null) return false;
    return job.pendingSince !== undefined || (occupied === false && !!qb.verifyEmpty);
  }

  function canRecheck(job: Job, row: EpisodeRow) {
    return !!qb.verifyEmpty && job.episodeId === row.id && job.episode === row.sort && job.sent && job.pendingSince !== null &&
      (job.pendingSince === undefined || clock() - job.pendingSince >= confirmationDelay);
  }

  async function state(subjectId: number, value: Stored, articles: Article[], known: Map<number, EpisodeRow | null>): Promise<RssState> {
    const rows = manualOptions(value, known, articles, clock());
    // The task list is advisory while displaying the picker. Recheck it before
    // submitting so a stale view or failed inventory cannot cause a duplicate.
    const occupied = rows.some(({ job }) => !job?.sent || job.pendingSince !== null)
      ? await qb.occupiedEpisodes?.(subjectId, value.jobs).catch(() => undefined) : undefined;
    const episodes = rows.flatMap(({ row, job, options, aired }) => {
      const present = occupied?.has(row.id);
      if (!aired && !job?.sent && !present) return [];
      const pending = isPending(job, present);
      return [{
        id: row.id, episode: episodeProgress(row), watched: row.collectionType === 2,
        queued: !pending && (!!job?.sent || !!present), matched: options.length > 0,
        ...(pending && { pending: true, recheckId: job && occupied && canRecheck(job, row) ? job.id : undefined })
      }];
    }).sort((a, b) => a.episode - b.episode);
    return {
      available: true,
      canVerifyFiles: !!qb.verifyEmpty,
      binding: bindingSchema.parse(value),
      episodes,
      items: articles.slice(0, 100).map(({ id, title, date, publishedAt, torrentURL }) => {
        const row = knownEpisode(title, known);
        const episode = row?.ep || row?.sort || episodeNumber(title);
        const subtitleEligible = hasChineseSubtitles(title);
        const downloadable = subtitleEligible && !!torrentUrl(torrentURL) && row !== null;
        const job = value.jobs.find(job => job.sent && (job.id === id || (row && sameEpisode(job, row))));
        const present = row ? occupied?.has(row.id) : undefined;
        const pending = isPending(job, present);
        return {
          id, title, publishedAt: publishedAt ?? date, downloadable, episode, subtitleEligible,
          matches: downloadable && matchesTitle(title, value),
          queued: !pending && job?.id === id, episodeQueued: !pending && (job ? job.id !== id : !!present),
          ...(pending && { pending: true })
        };
      })
    };
  }
  async function destination(bindings: Record<string, Stored>, subjectId: number, episodeId: number, recheck?: Job): Promise<Target> {
    const root = qb.mediaRoot;
    if (!root) return { subjectId, episodeId };
    const { saved } = await readMediaIndex(repository);
    // Before the first completed file, another pending receipt can still identify this mount.
    const expected = recheck?.pendingRoot?.id ?? (!saved.length
      ? Object.values(bindings).flatMap(b => b.jobs).find(job => job.pendingRoot?.path === root)?.pendingRoot?.id : undefined);
    const rootId = await verifiedRootId(root, saved, !recheck && !expected);
    if (!rootId || (expected && rootId !== expected)) throw failure('媒体目录不可用或已更换，请连接原磁盘后重试。', 409);
    return { subjectId, episodeId, rootId };
  }
  async function send(bindings: Record<string, Stored>, job: Job, row: EpisodeRow) {
    const target = qb.managed ? await destination(bindings, row.subjectId, row.id) : undefined;
    const receipt = target ? await qb.addTorrent(job.url, target) : await qb.addTorrent(job.url);
    if (receipt === 'pending' && target?.rootId && qb.mediaRoot) job.pendingRoot = { path: qb.mediaRoot, id: target.rootId };
    job.sent = true;
    job.pendingSince = receipt === 'pending' ? clock() : null;
    await write(bindings);
    return receipt;
  }
  async function submitManual(bindings: Record<string, Stored>, articleId: string, row: EpisodeRow, url: string) {
    const binding = bindings[row.subjectId];
    let job = binding.jobs.find(({ id }) => id === articleId);
    if (job && (job.url !== url || !sameEpisode(job, row) || (job.episodeId && job.episodeId !== row.id))) {
      throw failure('条目已变化，请刷新后重试。', 409);
    }
    if (job?.sent) return job.pendingSince != null ? 'pending' : undefined;
    if (binding.jobs.some(other => other.id !== articleId && sameEpisode(other, row))) {
      throw failure('本集已有下载任务，不会重复下载其他版本。', 409);
    }
    if (!job) {
      job = { id: articleId, episode: row.sort, episodeId: row.id, url, auto: false, sent: false };
      binding.jobs.push(job);
    } else {
      job.auto = false;
    }
    await write(bindings);
    return send(bindings, job, row);
  }

  function downloadByRule(subjectId: number, expectedUrl: string, target: number | 'all'): Promise<DownloadAllResult> {
    return serialize(async () => {
      const bindings = await read();
      const binding = bindings[subjectId];
      if (!binding) throw failure('请先绑定一条 RSS。', 404);
      if (binding.url !== expectedUrl) throw failure('RSS 已更换，请刷新后重试。', 409);
      if (!await repository.getSubject(subjectId)) throw failure('找不到这部番。', 404);
      await qb.assertReady(binding.url);
      const feed = (await qb.items()).find(({ url }) => sameFeed(url, binding.url));
      if (feed?.hasError) throw failure('qBittorrent 暂时无法刷新这条蜜柑 RSS。', 502);
      if (!feed || feed.isLoading) throw failure('RSS 尚未就绪，请稍后重试。', 409);
      const known = await knownEpisodes(subjectId);
      const occupied = await qb.occupiedEpisodes?.(subjectId, binding.jobs);
      const articles = qb.metadata && binding.group && feed.articles.length
        ? await qb.metadata(binding.url, feed.articles).catch(() => feed.articles) : feed.articles;
      const now = clock();
      const rows = manualOptions(binding, known, articles, now);
      const selected = target === 'all' ? rows.sort((a, b) => a.row.sort - b.row.sort) : rows.filter(({ row }) => row.id === target);
      if (target !== 'all' && !selected.length) throw failure('找不到已播的指定正片，请刷新条目。', 404);

      // Explicit one-shot requests bypass progress and wait times, without
      // changing the subscription, its baseline, or enabling auto-retries.
      const result: DownloadAllResult = { added: 0, existing: 0, missing: 0, failed: 0 };
      const pending = () => { result.pending = (result.pending ?? 0) + 1; };
      for (const { row, job, options, aired } of selected) {
        if (isPending(job, occupied?.has(row.id))) {
          pending();
          continue;
        }
        if (job?.sent || occupied?.has(row.id)) {
          result.existing++;
          continue;
        }
        const article = await chooseRelease(options, { ...binding, waitMinutes: 0 }, now, qb.hasMkv);
        if (!article) {
          if (job) result.failed++;
          else if (aired || target !== 'all') result.missing++;
          continue;
        }
        try {
          const receipt = await submitManual(bindings, article.id, row, torrentUrl(article.torrentURL)!);
          if (receipt === 'pending') pending();
          else result.added++;
        } catch {
          result.failed++;
        }
      }
      return result;
    });
  }

  function releaseEpisode(binding: Stored, episodeId: number, sort?: number | null) {
    if (!binding.removedEpisodeIds.includes(episodeId)) binding.removedEpisodeIds.push(episodeId);
    const baseline = new Set(binding.baselineEpisodes);
    if (sort != null) baseline.add(sort);
    binding.jobs = binding.jobs.filter((job) => {
      const remove = job.episodeId ? job.episodeId === episodeId : sort != null && job.episode === sort;
      if (remove && job.episode !== null) baseline.add(job.episode);
      return !remove;
    });
    binding.baselineEpisodes = [...baseline];
  }

  return {
    async get(subjectId: number): Promise<RssState> {
      const binding = (await read())[subjectId];
      if (!binding) return { available: true, binding: null, items: [] };
      const articles = itemsForFeed(await qb.items(), binding.url);
      if (!qb.metadata || !articles.length) return state(subjectId, binding, articles, await knownEpisodes(subjectId));
      // qB can give every imported item the same timestamp and return them in arbitrary order.
      // The API covers the latest releases. Older entries still have a dated RSS download URL.
      const enriched = await qb.metadata(binding.url, articles).catch(() => articles);
      const time = (article: Article) => {
        const day = article.torrentURL?.match(/\/Download\/(\d{4})(\d\d)(\d\d)\//i);
        const fallback = day ? day[1] + '-' + day[2] + '-' + day[3] + 'T00:00:00+08:00' : article.date;
        return Date.parse(article.publishedAt ?? fallback) || 0;
      };
      return state(subjectId, binding, [...enriched].sort((a,b) => time(b) - time(a)), await knownEpisodes(subjectId));
    },
    save(subjectId: number, input: unknown) {
      return serialize(async () => {
        const parsed = bindingSchema.safeParse(input);
        if (!parsed.success) throw failure('RSS 绑定或筛选条件不正确。', 400);
        if (!await repository.getSubject(subjectId)) throw failure('找不到这部番。', 404);
        const binding = { ...parsed.data, url: canonicalFeed(parsed.data.url) };
        const bindings = await read();
        const previous = bindings[subjectId];
        if (Object.entries(bindings).some(([id, other]) => id !== String(subjectId) && other.url === binding.url)) {
          throw failure('这条整番 RSS 已绑定到另一部番。', 409);
        }
        await qb.assertReady(binding.url);
        const feeds = await qb.items();
        const feed = feeds.find(({ url }) => sameFeed(url, binding.url));
        if (!feed) await qb.addFeed(binding.url, subjectId);
        const articles = itemsForFeed(feeds, binding.url);
        const known = await knownEpisodes(subjectId);
        const reset = !previous || previous.url !== binding.url || (!previous.enabled && binding.enabled)
          || Boolean(previous.backfill) !== Boolean(binding.backfill);
        const next: Stored = {
          ...binding,
          since: reset ? clock() : previous.since,
          baselinePending: reset ? !!binding.backfill || !feed || !!feed.isLoading : previous.baselinePending,
          baseline: binding.backfill ? [] : reset ? articles.map(({ id }) => id) : previous.baseline,
          baselineEpisodes: binding.backfill ? [] : reset ? [...new Set(oldEpisodes(articles, known))] : previous.baselineEpisodes,
          removedEpisodeIds: previous?.removedEpisodeIds ?? [],
          jobs: previous?.jobs.map((job) => reset && !job.sent ? { ...job, auto: false } : job) ?? []
        };
        bindings[subjectId] = next;
        await write(bindings);
        return state(subjectId, next, articles, known);
      });
    },
    download(subjectId: number, articleId: unknown) {
      return serialize(async () => {
        if (typeof articleId !== 'string' || !articleId || articleId.length > 512) throw failure('RSS 条目不正确。', 400);
        const bindings = await read();
        const binding = bindings[subjectId];
        if (!binding) throw failure('请先绑定一条 RSS。', 404);
        const article = itemsForFeed(await qb.items(), binding.url).find(({ id }) => id === articleId);
        const url = torrentUrl(article?.torrentURL);
        if (!article || !url) throw failure('这个条目已过期或没有可下载的蜜柑种子。', 404);
        if (!hasChineseSubtitles(article.title)) throw failure('未确认包含中文字幕，已跳过这个版本。', 400);
        const row = knownEpisode(article.title, await knownEpisodes(subjectId));
        if (!row) throw failure('无法确认唯一的正篇集数，未提交下载。', 400);
        if (!binding.jobs.some(job => job.id === articleId && job.sent) && (await qb.occupiedEpisodes?.(subjectId))?.has(row.id)) {
          throw failure('本集已有文件或下载任务，请刷新条目。', 409);
        }
        return submitManual(bindings, articleId, row, url);
      });
    },
    downloadAll(subjectId: number, expectedUrl: string) {
      return downloadByRule(subjectId, expectedUrl, 'all');
    },
    async downloadEpisode(subjectId: number, expectedUrl: string, episodeId: unknown) {
      if (typeof episodeId !== 'number' || !Number.isSafeInteger(episodeId) || episodeId <= 0) {
        throw failure('请选择有效的正片集数。', 400);
      }
      return downloadByRule(subjectId, expectedUrl, episodeId);
    },
    recheck(subjectId: number, expectedUrl: string, episodeId: unknown, articleId: unknown) {
      return serialize(async () => {
        const bindings = await read();
        const binding = bindings[subjectId];
        const job = binding?.jobs.find(item => item.episodeId === episodeId && item.id === articleId);
        const rows = await knownEpisodes(subjectId);
        const current = [...rows.values()].find(row => row?.id === episodeId);
        if (!job || !current || binding.url !== expectedUrl || !qb.verifyEmpty || !canRecheck(job, current)) {
          throw failure('待确认记录已变化或仍在等待，请稍后刷新条目。', 409);
        }
        // This action never adds a torrent. Like a deliberate removal, it also blocks automatic backfill.
        await qb.verifyEmpty(job.url, await destination(bindings, subjectId, current.id, job));
        releaseEpisode(binding, current.id, current.sort);
        await write(bindings);
      });
    },
    forgetEpisode(subjectId: number, episodeId: number) {
      return serialize(async () => {
        const bindings = await read();
        const binding = bindings[subjectId];
        if (!binding) return;
        const row = (await repository.listSubjectProgressEpisodes(subjectId))
          .find((item) => item.id === episodeId && item.subjectId === subjectId);
        releaseEpisode(binding, episodeId, row?.sort);
        await write(bindings);
      });
    },
    poll(onlySubjectId?: number) {
      return serialize(async () => {
        const bindings = await read();
        const enabled = Object.entries(bindings).filter(([id, binding]) =>
          binding.enabled && (onlySubjectId === undefined || Number(id) === onlySubjectId));
        if (!enabled.length) return;
        const feeds = await qb.items();
        let failures = 0;
        for (const [id, binding] of enabled) {
          try {
            const subject = await repository.getSubject(Number(id));
            if (!subject || subject.collectionType !== 3) continue;
            const feed = feeds.find(({ url }) => sameFeed(url, binding.url));
            if (!feed || feed.hasError || feed.isLoading || (binding.baselinePending && !feed.articles.length)) continue;
            const known = await knownEpisodes(Number(id));
            const removed = new Set(binding.removedEpisodeIds);
            // Inventory at most once per subject, only when a release could be submitted.
            let occupied: Set<number> | undefined;
            const isOccupied = async (episodeId: number) => {
              occupied ??= await qb.occupiedEpisodes?.(Number(id));
              return occupied?.has(episodeId);
            };
            // A conflicting directory or rejected torrent must not block other episodes.
            const submit = async (job: Job, row: EpisodeRow) => {
              try { await send(bindings, job, row); }
              catch { failures++; }
            };
            // Reserve the same release after an uncertain submission, but never
            // retry a different episode after a numbering or collection change.
            for (const job of binding.jobs.filter(({ auto, sent }) => auto && !sent)) {
              const article = feed.articles.find(item => item.id === job.id && torrentUrl(item.torrentURL) === job.url);
              if (!article || !hasChineseSubtitles(article.title) || !matchesTitle(article.title, binding)) continue;
              const row = knownEpisode(article.title, known);
              if (!row || row.sort !== job.episode || (job.episodeId && job.episodeId !== row.id)) continue;
              if (row.collectionType !== 2 && !removed.has(row.id) && !await isOccupied(row.id)) await submit(job, row);
            }

            // qB can substitute the first refresh time for an absent RSS date.
            // Confirm release times on the initial asynchronous snapshot. If
            // metadata is unavailable, keep that snapshot as baseline only.
            let articles = feed.articles;
            if (qb.metadata && (binding.baselinePending || binding.group) &&
              articles.some((item) => !binding.baseline.includes(item.id) && !binding.jobs.some((job) => job.id === item.id))) {
              articles = await qb.metadata(binding.url, articles).catch(() => articles);
            }
            const baseline = new Set(binding.backfill ? [] : binding.baselineEpisodes);
            const activationDay = todayInShanghai(new Date(binding.since)).replaceAll('-', '');
            const candidates = new Map<EpisodeRow, Release[]>();
            for (const article of articles) {
              let date = Date.parse(article.publishedAt ?? article.date);
              const row = knownEpisode(article.title, known);
              const initial = !binding.backfill && binding.baselinePending && !article.publishedAt;
              if (initial && !binding.baseline.includes(article.id)) binding.baseline.push(article.id);
              if (!row) continue;
              const releaseDay = article.torrentURL?.match(/\/Download\/(\d{8})\//i)?.[1];
              if (binding.backfill && !article.publishedAt && releaseDay && releaseDay < activationDay) {
                // Older entries can have today's import timestamp instead of the original release time.
                date = Date.parse(releaseDay.replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3T00:00:00+08:00'));
              }
              if (!binding.backfill && (initial || date <= binding.since || (releaseDay && releaseDay < activationDay) || binding.baseline.includes(article.id))) {
                baseline.add(row.sort);
                continue;
              }
              if (!Number.isFinite(date) || row.collectionType === 2 || removed.has(row.id) || !torrentUrl(article.torrentURL)
                || !matchesTitle(article.title, binding)
                || binding.jobs.some((job) => job.id === article.id || sameEpisode(job, row))) continue;
              const options = candidates.get(row) ?? [];
              options.push({ article, date });
              candidates.set(row, options);
            }
            if (binding.baselinePending || baseline.size !== binding.baselineEpisodes.length) {
              binding.baselinePending = false;
              binding.baselineEpisodes = [...baseline];
              await write(bindings);
            }
            for (const [row, options] of [...candidates].sort(([a], [b]) => a.sort - b.sort)) {
              if (baseline.has(row.sort) || await isOccupied(row.id)) continue;
              const article = await chooseRelease(options, binding, clock(), qb.hasMkv);
              if (!article) continue;
              const job: Job = { id: article.id, episode: row.sort, episodeId: row.id, url: article.torrentURL!, auto: true, sent: false };
              binding.jobs.push(job);
              await write(bindings);
              await submit(job, row);
            }
          } catch {
            failures += 1;
          }
        }
        if (failures) throw failure(failures + ' 项订阅或下载本轮处理失败。', 502);
      });
    }
  };
}

type Downloads = ReturnType<typeof createRssDownloads>;
export type RssDownloads = Omit<Downloads, 'forgetEpisode'> & Partial<Pick<Downloads, 'forgetEpisode'>>;
