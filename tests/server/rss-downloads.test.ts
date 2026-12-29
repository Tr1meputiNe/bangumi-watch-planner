import { mkdtemp, mkdir, rm, symlink, rename, realpath, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMediaLibrary } from '../../src/server/media.js';
import { createQbRssClient, createRssDownloads } from '../../src/server/rss-downloads.js';

const feed = 'https://mikanime.tv/RSS/Bangumi?bangumiId=3964';
const start = Date.parse('2026-12-26T03:10:00Z');
const release = (title: string, id: string, minute = 1) => ({
  id, title, date: new Date(start + minute * 60_000).toUTCString(),
  torrentURL: 'https://mikanani.me/Download/20261226/' + id + '.torrent'
});
const subscription = { url: feed, enabled: true, include: '', exclude: '' };
const preferred = { ...subscription, group: 'A', resolution: 'best', language: 'chs', waitMinutes: 60 };
const hash = 'a'.repeat(40);
const torrent = release('[A] [01]', hash).torrentURL;
const subject = {
  id: 40, name: 'Series', nameCn: '番剧', eps: 3, epStatus: 0, image: null, url: '',
  collectionType: 3 as const, plannerMode: 'seasonal' as const, seasonKey: null, seasonKind: null,
  airYear: null, totalEpisodesKnown: true, completedAt: null
};
function fixture(collectionType: 2 | 3 = 3) {
  let now = start, data: string | null = null;
  const rows = [1, 2, 3].map((ep) => ({
    id: 910 + ep, subjectId: 40, subjectName: '', subjectNameCn: '', subjectUrl: '', episodeType: 0,
    sort: 100 + ep, ep, name: '', nameCn: '', airdate: '', airTime: '', collectionType: 0,
    dismissedAt: null, snoozedUntil: null
  }));
  const repository = {
    getSetting: async () => data,
    setSetting: async (_key: string, value: string) => { data = value; },
    getSubject: async () => ({ ...subject, collectionType }),
    listSubjectProgressEpisodes: async () => rows
  };
  const articles: ReturnType<typeof release>[] = [];
  const feeds = [{ url: feed, articles }];
  const qb = {
    managed: true, items: async () => feeds,
    addFeed: vi.fn(async () => undefined), assertReady: vi.fn(async () => undefined),
    addTorrent: vi.fn<(url: string, target?: { subjectId: number; episodeId: number }) => Promise<void | 'pending'>>(async () => undefined)
  };
  const create = () => createRssDownloads(repository, qb, () => now);
  return { qb, feeds, articles, rows, repository, rss: create(), restart: create, advance: (mins: number) => { now = start + mins * 60_000; } };
}

describe('asynchronous download confirmation', () => {
  async function submitted() {
    const context = fixture();
    const { qb, articles, rss } = context;
    const occupied = new Set<number>();
    const verifyEmpty = vi.fn(async () => undefined);
    Object.assign(qb, { occupiedEpisodes: async () => occupied, verifyEmpty });
    articles.push(release('[A] [01] [CHS]', hash, -5), release('[B] [01] [CHS]', 'other', -5));
    await rss.save(40, { ...subscription, backfill: true });
    qb.addTorrent.mockResolvedValueOnce('pending');
    const result = await rss.downloadEpisode(40, feed, 911);
    return { ...context, occupied, verifyEmpty, result };
  }

  it.each([{ id: 922 }, { sort: 109 }])('keeps a receipt when the episode mapping changes to %o', async change => {
    const { rss, advance, rows, verifyEmpty } = await submitted();
    advance(10);
    Object.assign(rows[0], change);
    const episode = (await rss.get(40)).episodes![0];
    expect(episode.pending).toBe(true);
    expect(episode.recheckId).toBeUndefined();
    await expect(rss.recheck(40, feed, 911, hash)).rejects.toMatchObject({ statusCode: 409 });
    expect(verifyEmpty).not.toHaveBeenCalled();
    expect((await rss.get(40)).episodes![0].pending).toBe(true);
  });

  it('recognizes a confirmed task by hash without a managed directory but never infers removal', async () => {
    const { repository, qb } = await submitted();
    const info = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 204, headers: { 'set-cookie': 'SID=demo' } }))
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json([{
        hash: hash.toUpperCase(), save_path: 'other', content_path: 'other/1.mp4', tags: '',
        name: '1.mp4', size: 45, state: 'pausedDL', progress: 0.4
      }]));
    const client = createQbRssClient({ url: 'http://127.0.0.1:9183', username: '', password: '' }, info);
    const rss = createRssDownloads(repository, { ...client, items: qb.items }, () => start + 600_000);
    const before = await rss.get(40);
    expect(before).toMatchObject({ canVerifyFiles: false });
    expect(before.episodes![0]).toMatchObject({ pending: true, queued: false });
    expect(before.episodes![0].recheckId).toBeUndefined();
    const after = await rss.get(40);
    expect(after.episodes![0]).toMatchObject({ queued: true });
    expect(after.items[0]).toMatchObject({ queued: true });
    expect(info).toHaveBeenCalledTimes(3);
    expect(JSON.parse((await repository.getSetting())!)[40].jobs).toHaveLength(1);
  });

  it('requires a separate recheck and deliberate manual submission after a pending acknowledgement', async () => {
    const { rss, qb, advance, restart, result, verifyEmpty } = await submitted();
    expect(result).toMatchObject({ added: 0, existing: 0, pending: 1 });
    expect((await rss.get(40)).episodes?.[0]).toMatchObject({ queued: false, pending: true });
    expect((await rss.get(40)).episodes?.[0].recheckId).toBeUndefined();
    expect((await rss.get(40)).items.every(item => item.pending)).toBe(true);
    await expect(rss.recheck(40, feed, 911, hash)).rejects.toMatchObject({ statusCode: 409 });
    expect(verifyEmpty).not.toHaveBeenCalled();
    advance(7 * 1440);
    const next = restart();
    expect((await next.get(40)).episodes?.[0]).toMatchObject({ pending: true, recheckId: hash });
    expect((await next.downloadAll(40, feed)).pending).toBe(1);
    await expect(next.download(40, 'other')).rejects.toMatchObject({ statusCode: 409 });
    await next.poll();
    expect(qb.addTorrent).toHaveBeenCalledTimes(1);
    for (const [url, id, releaseId] of [[feed + '1', 911, hash], [feed, 912, hash], [feed, 911, 'other']] as const) {
      await expect(next.recheck(40, url, id, releaseId)).rejects.toMatchObject({ statusCode: 409 });
    }
    await next.recheck(40, feed, 911, hash);
    expect(verifyEmpty).toHaveBeenCalledExactlyOnceWith(torrent, { subjectId: 40, episodeId: 911 });
    await expect(next.recheck(40, feed, 911, hash)).rejects.toMatchObject({ statusCode: 409 });
    await restart().poll();
    expect(qb.addTorrent).toHaveBeenCalledTimes(1);
    const [first, repeat] = await Promise.all([next.downloadEpisode(40, feed, 911), next.downloadAll(40, feed)]);
    expect(first.added).toBe(1);
    expect(repeat.existing).toBe(1);
    expect(qb.addTorrent).toHaveBeenCalledTimes(2);
  });

  it('does not release late tasks, failed checks or confirmed responses', async () => {
    const { rss, advance, occupied, verifyEmpty, qb, restart } = await submitted();
    advance(10);
    occupied.add(911);
    expect((await rss.get(40)).episodes?.[0]).toMatchObject({ queued: true });
    expect((await rss.get(40)).episodes?.[0].recheckId).toBeUndefined();
    expect((await rss.downloadAll(40, feed)).existing).toBe(1);
    verifyEmpty.mockRejectedValueOnce(new Error('occupied')).mockRejectedValueOnce(new Error('offline'));
    await expect(rss.recheck(40, feed, 911, hash)).rejects.toThrow('occupied');
    occupied.clear();
    await expect(rss.recheck(40, feed, 911, hash)).rejects.toThrow('offline');
    await restart().poll();
    expect(qb.addTorrent).toHaveBeenCalledTimes(1);
    await rss.recheck(40, feed, 911, hash);
    await rss.download(40, hash);
    advance(30);
    await expect(rss.recheck(40, feed, 911, hash)).rejects.toMatchObject({ statusCode: 409 });
    expect(qb.addTorrent).toHaveBeenCalledTimes(2);
  });

  it('recovers an unconfirmed v2.0 reservation only after checking the original request', async () => {
    const { repository, restart, verifyEmpty, qb } = await submitted();
    const data = JSON.parse((await repository.getSetting())!);
    delete data[40].jobs[0].pendingSince;
    await repository.setSetting('', JSON.stringify(data));
    const next = restart();
    expect((await next.get(40)).episodes?.[0].recheckId).toBe(hash);
    await next.recheck(40, feed, 911, hash);
    expect(verifyEmpty).toHaveBeenCalledTimes(1);
    expect((await next.get(40)).episodes?.[0].queued).toBe(false);
    expect(qb.addTorrent).toHaveBeenCalledTimes(1);
  });
});

describe('release selection for the Mac library', () => {
  it('never submits a release without explicit Chinese subtitles, including manual selection and late fallback', async () => {
    const { rss, qb, articles, advance } = fixture();
    const unconfirmed = [
      '[字幕组] 第01集 [2160p MKV]', '[简体字幕组] 第01集 [2160p]', '[Nix-Raws] 第01集 [1080p]',
      '第01集 [无字幕] [简繁内封]', '第01集 [無中文字幕] [CHS]', '第01集 [CHS][NO SUBS]',
      '第01集 [中日双语配音]', '第01集 [国语音轨]', '第01集 [中文配音]', '第01集 [Dual Audio]',
      '第01集 [ENG SUB] 2.5 GB', '第01集 [日语] [生肉]', '第01集 中文字幕另行下载',
      '第01集 [字幕下载链接] [简体字幕另附]', '第01集 [字幕组招募] [CHS Audio]',
      '中文字幕组 极简日记 第01集', '第01集 [No Chinese Subtitles]', '第01集 [无简繁字幕]',
      '第01集 [日中双音轨]', '第01集 [无中字] [CHS]', '第01集 [无内封字幕] [CHS]'
    ];
    articles.push(...unconfirmed.map((title, i) => release(title, 'raw' + i, -360)));
    await rss.save(40, { ...preferred, language: 'any', backfill: true });
    await rss.poll();
    advance(1000);
    await rss.poll();
    expect(qb.addTorrent).not.toHaveBeenCalled();
    const { items } = await rss.get(40);
    expect(items).toHaveLength(unconfirmed.length);
    for (const item of items) {
      expect(item, item.title).toMatchObject({ subtitleEligible: false, downloadable: false, matches: false });
      await expect(rss.download(40, item.id)).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('中文字幕') });
    }
    expect(qb.addTorrent).not.toHaveBeenCalled();
    articles.push(release('[Nix-Raws] Series S01E01 [1080p][简繁内封]', 'subbed', 900));
    await rss.poll();
    expect(qb.addTorrent).toHaveBeenCalledExactlyOnceWith(articles.at(-1)!.torrentURL, { subjectId: 40, episodeId: 911 });
  });

  it('accepts common explicit Chinese text markers and keeps the wait timer relative to the first eligible version', async () => {
    const { rss, qb, articles, advance } = fixture();
    const markers = ['简体', '繁體', '中日双语', '簡日內嵌', '内封繁中', '简繁内封字幕', 'CHS', 'CHT', 'CHS_CHT',
      'zh-Hans', 'zh-Hant', 'GB_BIG5', '中文字幕', '简体外挂字幕', 'SC_TC',
      '日中字幕', '中字', '中文内嵌', '中日雙語字幕', '內封簡繁', 'CHS&JPN'];
    articles.push(release('第01话 [2160p MKV]', 'raw', -180),
      ...markers.map((marker, i) => release('[B] [01] [1080p][' + marker + ']', 'ok' + i)));
    const result = await rss.save(40, { ...preferred, backfill: true });
    for (const item of result.items.slice(1)) {
      expect(item, item.title).toMatchObject({ subtitleEligible: true, downloadable: true, matches: true });
    }
    advance(3);
    await rss.poll();
    expect(qb.addTorrent).not.toHaveBeenCalled();
    advance(62);
    await rss.poll();
    expect(qb.addTorrent).toHaveBeenCalledTimes(1);
  });

  it('rechecks a failed reservation against the current feed before retrying a download', async () => {
    const { rss, qb, articles, restart } = fixture();
    const releaseA = release('[A] [01] [简繁内封]', 'first', -10);
    articles.push(releaseA);
    await rss.save(40, { ...subscription, backfill: true });
    qb.addTorrent.mockRejectedValueOnce(new Error('timeout'));
    await expect(rss.poll()).rejects.toMatchObject({ statusCode: 502 });
    articles[0] = { ...releaseA, title: '[A] [01] 无字幕' };
    await restart().poll();
    articles[0] = { ...releaseA, title: '[A] [02] [简繁内封]' };
    await restart().poll();
    articles[0] = { ...releaseA, torrentURL: release('', 'other').torrentURL };
    await restart().poll();
    articles.length = 0;
    await restart().poll();
    expect(qb.addTorrent).toHaveBeenCalledTimes(1);
    articles.push(releaseA);
    await restart().poll();
    expect(qb.addTorrent).toHaveBeenCalledTimes(2);
  });

  it('checks updated keywords and occupied episodes before auto-retrying a reservation', async () => {
    const { rss, qb, articles, restart } = fixture();
    const occupied = new Set<number>();
    Object.assign(qb, { occupiedEpisodes: async () => occupied });
    articles.push(release('Series [01] [CHS] WEB', 'first', -10));
    await rss.save(40, { ...subscription, backfill: true });
    qb.addTorrent.mockRejectedValueOnce(new Error('timeout'));
    await expect(rss.poll()).rejects.toMatchObject({ statusCode: 502 });
    await rss.save(40, { ...subscription, backfill: true, exclude: 'WEB' });
    await restart().poll();
    expect(qb.addTorrent).toHaveBeenCalledTimes(1);
    occupied.add(911);
    await rss.save(40, { ...subscription, backfill: true });
    await restart().poll();
    expect(qb.addTorrent).toHaveBeenCalledTimes(1);
    occupied.clear();
    await restart().poll();
    expect(qb.addTorrent).toHaveBeenCalledTimes(2);
  });

  it('shares occupancy checks across an automatic poll and simultaneous manual requests', async () => {
    const { rss, qb, rows, articles } = fixture();
    const occupied = new Set([911]);
    Object.assign(qb, { occupiedEpisodes: async () => occupied });
    rows[2].collectionType = 2;
    articles.push(...[1, 2, 3].map(ep => release('[' + ep + '] [CHS] WEB', 'ep' + ep, -10)));
    await rss.save(40, { ...subscription, backfill: true });
    const [, all] = await Promise.all([rss.poll(), rss.downloadAll(40, feed), rss.download(40, 'ep2')]);
    expect(all).toEqual({ added: 1, existing: 2, missing: 0, failed: 0 });
    expect(qb.addTorrent.mock.calls.map(([, target]) => target?.episodeId)).toEqual([912, 913]);
    occupied.clear();
    await rss.poll();
    expect(qb.addTorrent.mock.calls.map(([, target]) => target?.episodeId)).toEqual([912, 913, 911]);
  });

  it('backfills unseen releases once per Bangumi episode across aliases, concurrent polls, restarts and manual clicks', async () => {
    const { qb, rss, articles, rows, restart } = fixture();
    rows[1].collectionType = 2;
    articles.push(release('[A] - 01 [1080p][简体]', 'one', -80), release('[B] [101] 720p [CHS]', 'same', -70),
      release('[A] [102] 简体 1080p', 'watched', -85), release('[A] [103] 1080p 简体', 'three', -60),
      release('[A] [01-03] 1080p 简体', 'batch', -90));
    await rss.save(40, preferred);
    await rss.poll();
    expect(qb.addTorrent).not.toHaveBeenCalled();
    await rss.save(40, { ...preferred, backfill: true });
    await Promise.all([rss.poll(), rss.poll()]);
    const again = restart();
    await again.poll();
    expect(qb.addTorrent.mock.calls.map(([, target]) => target?.episodeId).sort()).toEqual([911,913]);
    const { items } = await again.get(40);
    expect(items.filter(x => x.queued).map(x => x.id)).toEqual(['one', 'three']);
    expect(items.filter(x => x.episodeQueued).map(x => x.id)).toEqual(['same']);
    await expect(again.download(40, 'same')).rejects.toMatchObject({ statusCode: 409 });
    await again.forgetEpisode(40, 911);
    await again.save(40, { ...preferred, backfill: true, enabled: false });
    await again.save(40, { ...preferred, backfill: true });
    await restart().poll();
    expect(qb.addTorrent).toHaveBeenCalledTimes(2);
    await again.download(40, 'same');
    expect(qb.addTorrent).toHaveBeenCalledTimes(3);
  });

  it('handles a delayed initial RSS snapshot, prefers native over AI-upscaled releases and skips watched retries', async () => {
    const { rss, qb, feeds, articles, rows, restart } = fixture();
    const original = feeds.pop()!;
    await rss.save(40, { ...preferred, backfill: true });
    await rss.poll();
    feeds.push(original);
    articles.push(release('[A] [01] AI2160p 简体','upscaled',-15), release('[A] [101] 1080p 简体 WebRip', 'rip', -12),
      release('[A] [101] 1080p 简体 WEB-DL', 'native', -10),
      release('[A] [02] 1080p 简体','two',-8));
    qb.addTorrent.mockRejectedValueOnce(new Error('conflict'));
    await expect(rss.poll()).rejects.toMatchObject({ statusCode: 502 });
    expect(qb.addTorrent.mock.calls.map(([url]) => url)).toEqual([articles[2].torrentURL, articles[3].torrentURL]);
    rows[0].collectionType = 2;
    await restart().poll();
    expect(qb.addTorrent).toHaveBeenCalledTimes(2);
  });

  it('prefers MKV within a quality tier without replacing a queued release or dropping resolution', async () => {
    const { rss, articles, qb, advance } = fixture();
    await rss.save(40, { ...preferred, preferMkv: true });
    articles.push(release('[A] [01] WEB-DL 1080p 简体 MP4', 'mp4'), release('[A] [101] 1080p 简体.mkv', 'mkv', 2),
      release('[A] [02] 2160p 简体 MP4', '4k'), release('[A] [02] 1080p 简体 MKV', 'hd'));
    advance(3);
    await rss.poll();
    articles.push(release('[A] [02] 2160p 简体 MKV', 'later', 4));
    advance(6);
    await rss.poll();
    expect(qb.addTorrent.mock.calls.map(([url]) => url)).toEqual([articles[1].torrentURL, articles[2].torrentURL]);
  });

  it('waits for a preferred group, ranks original quality and maps both episode numbering schemes to the Bangumi id', async () => {
    const { rss, qb, articles, advance, restart } = fixture();
    await rss.save(40, preferred);
    articles.push(release('[B] [01] 1080p 简体', 'first'));
    advance(31);
    await rss.poll();
    expect(qb.addTorrent).not.toHaveBeenCalled();
    articles.push(release('[A] 第101話 [720p][CHS]', 'lower', 32), release('[A] Series S01E01 [3840x2160][简繁内封]', 'best', 33));
    advance(34);
    const restored = restart();
    expect((await restored.get(40)).binding).toEqual(preferred);
    await Promise.all([restored.poll(), restored.poll()]);
    expect(qb.addTorrent).toHaveBeenCalledExactlyOnceWith(articles[2].torrentURL, { subjectId: 40, episodeId: 911 });
    articles.push(release('[A] - 01 [2160p][CHS]', 'another', 36));
    advance(100);
    await rss.poll();
    expect(qb.addTorrent).toHaveBeenCalledTimes(1);
  });

  it('keeps low-resolution placeholders waiting and ignores qB refresh dates for old Mikan releases', async () => {
    const { rss, articles, qb, advance } = fixture();
    await rss.save(40, preferred);
    articles.push(release('[A] [01] 720p 简体', 'first'), {
      ...release('[A] [02] 2160p 简体', 'reimport'),
      torrentURL: 'https://mikanani.me/Download/20261205/reimport.torrent'
    });
    advance(15); await rss.poll();
    expect(qb.addTorrent).not.toHaveBeenCalled();
    articles.push(release('[A] [01] 1080p 简体', 'hq', 16));
    advance(20); await rss.poll();
    expect(qb.addTorrent).toHaveBeenCalledExactlyOnceWith(articles[2].torrentURL, { subjectId: 40, episodeId: 911 });
  });

  it('falls back only after waiting, and never relaxes required or excluded words', async () => {
    const { rss, qb, articles, advance } = fixture();
    await rss.save(40, { ...preferred, include: 'web', exclude: 'trailer test' });
    articles.push(release('[A] [01] 2160P 简体', 'missing'), release('[A] [01] WEB 2160P 简体 TEST', 'blocked'),
      release('[B] [01] WEB 1080P 繁体', 'fallback'), release('[C] [01] WEB 720P 繁体', 'lower'));
    advance(59); await rss.poll();
    expect(qb.addTorrent).not.toHaveBeenCalled();
    advance(62); await rss.poll();
    expect(qb.addTorrent).toHaveBeenCalledExactlyOnceWith(articles[2].torrentURL, { subjectId: 40, episodeId: 911 });
  });

  it('keeps an initial asynchronously added feed as baseline, including later releases of the same episode', async () => {
    const { rss, qb, feeds, articles, advance } = fixture();
    const original = feeds.pop()!;
    await rss.save(40, subscription);
    expect(qb.addFeed).toHaveBeenCalledTimes(1);
    feeds.push(original);
    articles.push(release('[A] [01] 1080P [CHS]', 'initial'));
    advance(6); await rss.poll();
    expect(qb.addTorrent).not.toHaveBeenCalled();
    articles.push(release('[B] [101] 1080P [CHS]', 'new-encode', 7), release('[B] [02] WEB [CHS]', 'new', 8));
    advance(12); await rss.poll();
    expect(qb.addTorrent).toHaveBeenCalledExactlyOnceWith(articles[2].torrentURL, { subjectId: 40, episodeId: 912 });
  });

  it('skips watched, ambiguous, special and batch releases, including before a retry', async () => {
    const { rss, rows, qb, articles, advance } = fixture();
    rows[0].collectionType = 2;
    await rss.save(40, subscription);
    for (const title of ['[01] watched', '[02-03]', '[02 + 03]', 'S01E02E03', 'S01E02 [03]', '第02话 SP', '[02] OVA', '第2.5话', '[02] [合集]', '[03] 预告']) {
      articles.push(release(title + ' [CHS]', 'item' + articles.length));
    }
    advance(10); await rss.poll();
    expect(qb.addTorrent).not.toHaveBeenCalled();
    await expect(rss.download(40, 'item1')).rejects.toMatchObject({ statusCode: 400 });
    qb.addTorrent.mockRejectedValueOnce(new Error('timeout'));
    articles.push(release('Series - 02 [1080P] [CHS]', 'allowed', 12));
    advance(15); await expect(rss.poll()).rejects.toMatchObject({ statusCode: 502 });
    rows[1].collectionType = 2;
    await rss.poll();
    expect(qb.addTorrent).toHaveBeenCalledTimes(1);
  });

  it('allows a manual retry after trash, but no automatic refill even after restart', async () => {
    const { rss, articles, qb, advance, restart } = fixture();
    await rss.save(40, subscription);
    articles.push(release('Series - 01 [1080p] [CHS]', 'a'), release('Series - 02 [1080p] [CHS]', 'b'));
    advance(10);
    await rss.poll();
    expect(qb.addTorrent).toHaveBeenCalledTimes(2);
    await rss.forgetEpisode(40, 911);
    articles.push(release('Series [101] [2160p] [CHS]', 'c', 11));
    const next = restart();
    advance(15); await next.poll();
    expect(qb.addTorrent).toHaveBeenCalledTimes(2);
    const state = await next.get(40);
    expect(state.items.map((item) => item.queued)).toEqual([false, true, false]);
    await next.download(40, 'a');
    expect(qb.addTorrent).toHaveBeenCalledTimes(3);
  });

  it('sorts qB articles before limiting to 100 when import timestamps are identical', async () => {
    const { qb, articles, rss } = fixture();
    await rss.save(40, preferred);
    for (let i=0; i<110; i++) articles.push({ ...release('[01]', 'old'+i), torrentURL: 'https://mikanani.me/Download/20261018/old'+i+'.torrent' });
    articles.push(release('[02]', 'later'), release('[02]', 'earlier'));
    Object.assign(qb, { metadata: async () => articles.map(a => a.id === 'later' || a.id === 'earlier'
      ? { ...a, publishedAt: a.id === 'later' ? '2026-12-26T03:09:32Z' : '2026-12-26T03:08:27Z' } : a) });
    const result = await rss.get(40);
    expect(result.items).toHaveLength(100);
    expect(result.items.slice(0, 2).map(item => item.id)).toEqual(['later','earlier']);
    expect(result.items[0].publishedAt).toBe('2026-12-26T03:09:32Z');
    Object.assign(qb, { metadata: async () => { throw new Error('offline'); } });
    expect((await rss.get(40)).items[0].id).toBe('later');
  });

  it('allows explicit choice of an old release, rejects duplicate feeds and malformed preferences', async () => {
    const { rss, qb, articles, rows } = fixture();
    rows[0].collectionType = 2;
    articles.push(release('[A] 第01话 720p [CHS]', 'old', -40));
    await rss.save(40, preferred);
    await expect(rss.save(41, { ...preferred, url: 'https://mikanani.me/Home/Bangumi/3964' })).rejects.toMatchObject({ statusCode: 409 });
    await expect(rss.save(40, { ...preferred, waitMinutes: -5 })).rejects.toMatchObject({ statusCode: 400 });
    await rss.download(40, 'old'); await rss.download(40, 'old');
    expect(qb.addTorrent).toHaveBeenCalledExactlyOnceWith(articles[0].torrentURL, { subjectId: 40, episodeId: 911 });
  });
});

describe('manual download by episode', () => {
  it('lists full-feed matches in episode order and submits only the selected watched episode even when paused', async () => {
    const { rss, qb, rows, articles, restart } = fixture(2);
    rows[1].collectionType = 2;
    rows.reverse();
    for (let i = 0; i < 100; i++) articles.push(release('[01] WEB 2160p 无字幕', 'raw' + i));
    articles.push(release('[01] CHS', 'keyword'), release('[02] WEB 简体 1080p MP4', 'mp4'),
      release('[102] WEB 简体 1080p MKV', 'mkv'), release('[03] WEB CHS', 'third'));
    const binding = { ...preferred, include: 'WEB', enabled: false, preferMkv: true };
    const saved = await rss.save(40, binding);
    expect(saved.items).toHaveLength(100);
    expect(saved.episodes).toEqual([
      { id: 911, episode: 1, watched: false, queued: false, matched: false },
      { id: 912, episode: 2, watched: true, queued: false, matched: true },
      { id: 913, episode: 3, watched: false, queued: false, matched: true }
    ]);
    await rss.forgetEpisode(40, 912);
    expect((await rss.get(40)).episodes).toEqual(saved.episodes);
    const results = await Promise.all([rss.downloadEpisode(40, feed, 912), rss.downloadEpisode(40, feed, 912)]);
    expect(results).toEqual([{ added: 1, existing: 0, missing: 0, failed: 0 }, { added: 0, existing: 1, missing: 0, failed: 0 }]);
    expect(await restart().downloadEpisode(40, feed, 911)).toEqual({ added: 0, existing: 0, missing: 1, failed: 0 });
    expect(qb.addTorrent).toHaveBeenCalledExactlyOnceWith(release('', 'mkv').torrentURL, { subjectId: 40, episodeId: 912 });
    const next = await restart().get(40);
    expect(next.episodes?.map(ep => ep.queued)).toEqual([false, true, false]);
    expect(next.binding).toEqual(binding);
  });

  it('rejects invalid, unknown, cross-subject, special, future and stale episode requests without expanding the scope', async () => {
    const { rss, qb, rows, articles } = fixture();
    rows[1].airdate = '2027-01-01';
    rows[2].subjectId = 41;
    rows.push({ ...rows[0], episodeType: 1, id: 914, ep: 4, sort: 104 });
    articles.push(...[1, 2, 3, 4].map(n => release('[' + n + '] CHS', 'ep' + n)));
    await rss.save(40, subscription);
    expect((await rss.get(40)).episodes?.map(ep => ep.id)).toEqual([911]);
    for (const id of [undefined, null, 'all', 0, 2.5, '911']) {
      await expect(rss.downloadEpisode(40, feed, id)).rejects.toMatchObject({ statusCode: 400 });
    }
    for (const id of [1, 912, 913, 914, 999]) await expect(rss.downloadEpisode(40, feed, id)).rejects.toThrow();
    await expect(rss.downloadEpisode(40, feed + '1', 911)).rejects.toMatchObject({ statusCode: 409 });
    expect(qb.addTorrent).not.toHaveBeenCalled();
  });

  it('rechecks files and pending tasks before each manual submission and shares the queue with automatic and full downloads', async () => {
    const { rss, qb, articles } = fixture();
    const occupied = new Set([911]);
    Object.assign(qb, { occupiedEpisodes: async () => occupied });
    articles.push(...[1, 2, 3].map(n => release('[' + n + '] CHS', 'ep' + n, -30)));
    await rss.save(40, { ...subscription, backfill: true });
    const state = await rss.get(40);
    expect(state.episodes?.map(ep => ep.queued)).toEqual([true, false, false]);
    expect(state.items[0].episodeQueued).toBe(true);
    occupied.add(912);
    await expect(rss.download(40, 'ep2')).rejects.toMatchObject({ statusCode: 409 });
    expect(await rss.downloadEpisode(40, feed, 912)).toEqual({ added: 0, existing: 1, missing: 0, failed: 0 });
    const [single, , all] = await Promise.all([rss.downloadEpisode(40, feed, 913), rss.poll(), rss.downloadAll(40, feed)]);
    expect(single.added).toBe(1);
    expect(all.existing).toBe(3);
    expect(qb.addTorrent).toHaveBeenCalledExactlyOnceWith(articles[2].torrentURL, { subjectId: 40, episodeId: 913 });
  });

  it('never switches to another release after a timeout or retries the manual choice automatically', async () => {
    const { rss, qb, articles, restart } = fixture();
    articles.push(release('[01] CHS 720p', 'wanted', -30));
    await rss.save(40, { ...subscription, backfill: true });
    qb.addTorrent.mockRejectedValueOnce(new Error('timeout'));
    const failed = { added: 0, existing: 0, missing: 0, failed: 1 };
    expect(await rss.downloadEpisode(40, feed, 911)).toEqual(failed);
    const [wanted] = articles.splice(0, 1, release('[01] CHS 1080p', 'alternate', -60));
    await restart().poll();
    expect((await restart().get(40)).episodes?.[0]).toMatchObject({ queued: false, matched: false });
    expect(await restart().downloadEpisode(40, feed, 911)).toEqual(failed);
    expect(qb.addTorrent).toHaveBeenCalledTimes(1);
    articles.push(wanted);
    expect((await restart().downloadEpisode(40, feed, 911)).added).toBe(1);
    expect(qb.addTorrent.mock.calls.map(([url]) => url)).toEqual([wanted.torrentURL, wanted.torrentURL]);
  });
});

describe('one-shot download of all episodes', () => {
  it('includes watched and removed episodes from a paused completed show beyond the visible 100 releases', async () => {
    const { rss, rows, qb, articles, restart } = fixture(2);
    for (const row of rows) row.collectionType = 2;
    for (let i = 0; i < 100; i++) articles.push(release('[01] 2160p 无字幕', 'raw' + i));
    articles.push(release('[A] [101] 1080p 简体 MP4', 'mp4'), release('[A] [01] 1080p 简体 MKV', 'mkv'),
      release('[B] [02] 720p 繁体', 'fallback', -1), release('[A] [103] 2160p CHS', 'third', -90));
    const binding = { ...preferred, enabled: false, backfill: false, preferMkv: true };
    await rss.save(40, binding);
    await rss.forgetEpisode(40, 911);
    const results = await Promise.all([rss.downloadAll(40, feed), rss.downloadAll(40, feed)]);
    expect(results).toEqual([{ added: 3, existing: 0, missing: 0, failed: 0 }, { added: 0, existing: 3, missing: 0, failed: 0 }]);
    expect(qb.addTorrent.mock.calls).toEqual(['mkv', 'fallback', 'third'].map((id, i) =>
      [release('', id).torrentURL, { subjectId: 40, episodeId: 911 + i }]));
    expect((await restart().get(40)).binding).toEqual(binding);
    await restart().downloadAll(40, feed);
    expect(qb.addTorrent).toHaveBeenCalledTimes(3);
  });

  it('respects subtitle, keyword, episode, and date checks without counting future episodes as missing', async () => {
    const { rss, rows, qb, articles } = fixture();
    rows[0].airdate = rows[1].airdate = '2026-12-26';
    rows[2].airdate = '2027-01-15';
    articles.push(...['[01] WEB 无字幕 CHS', '[01] WEB CHS test', '[01] CHS', '[01-02] WEB CHS',
      '[01] [02] WEB CHS', '[01] WEB CHS SP', '[02] WEB CHS'].map((title, i) => release(title, 'r' + i)));
    await rss.save(40, { ...subscription, include: 'WEB', exclude: 'test' });
    expect(await rss.downloadAll(40, feed)).toEqual({ added: 1, existing: 0, missing: 1, failed: 0 });
    expect(qb.addTorrent).toHaveBeenCalledExactlyOnceWith(articles.at(-1)!.torrentURL, { subjectId: 40, episodeId: 912 });
  });

  it('skips occupied episodes and reserves a failed release for explicit retry without automatic refill', async () => {
    const { rss, qb, articles, restart, advance } = fixture();
    Object.assign(qb, { occupiedEpisodes: async () => new Set([912]) });
    await rss.save(40, subscription);
    articles.push(...[1, 2, 3].map(ep => release('[' + ep + '] CHS 1080p', 'ep' + ep)));
    advance(5);
    qb.addTorrent.mockRejectedValueOnce(new Error('timeout'));
    expect(await rss.downloadAll(40, feed)).toEqual({ added: 1, existing: 1, missing: 0, failed: 1 });
    const first = articles[0];
    articles[0] = release('[01] CHS 2160p', 'alternative');
    articles.splice(1, 1);
    await restart().poll();
    expect(await restart().downloadAll(40, feed)).toMatchObject({ added: 0, failed: 1 });
    expect(qb.addTorrent).toHaveBeenCalledTimes(2);
    articles.push(first);
    expect(await restart().downloadAll(40, feed)).toEqual({ added: 1, existing: 2, missing: 0, failed: 0 });
    expect(qb.addTorrent.mock.calls.map(([url]) => url)).toEqual([first.torrentURL, articles[1].torrentURL, first.torrentURL]);
  });

  it('never reuses an old article ID for a different episode or counts a skipped release as added', async () => {
    const { rss, qb, articles } = fixture();
    articles.push(release('[01] CHS WEB', 'first'));
    await rss.save(40, { ...subscription, include: 'WEB' });
    await rss.download(40, 'first');
    articles[0] = release('[02] CHS WEB', 'first');
    articles.push(release('[03] CHS', 'filtered'));
    expect(await rss.downloadAll(40, feed)).toEqual({ added: 0, existing: 1, missing: 1, failed: 1 });
    expect(qb.addTorrent).toHaveBeenCalledTimes(1);
  });

  it('rejects an unbound, changed, unavailable, loading or failed feed before submission', async () => {
    const { rss, qb, articles, feeds } = fixture();
    articles.push(release('[01] CHS', 'one'));
    await expect(rss.downloadAll(40, feed)).rejects.toMatchObject({ statusCode: 404 });
    await rss.save(40, subscription);
    await expect(rss.downloadAll(40, feed + '1')).rejects.toMatchObject({ statusCode: 409 });
    const source = feeds.pop()!;
    await expect(rss.downloadAll(40, feed)).rejects.toMatchObject({ statusCode: 409 });
    feeds.push(Object.assign(source, { isLoading: true }));
    await expect(rss.downloadAll(40, feed)).rejects.toMatchObject({ statusCode: 409 });
    Object.assign(source, { isLoading: false, hasError: true });
    await expect(rss.downloadAll(40, feed)).rejects.toMatchObject({ statusCode: 502 });
    expect(qb.addTorrent).not.toHaveBeenCalled();
  });
});

describe('qBittorrent 5.2 WebUI', () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(await realpath(tmpdir()), 'bwp-qb-')); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });
  it('checks only Mikan metadata for unlabelled MKV file names and ignores oversized data', async () => {
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('d4:infod4:name7:one.mkvee'))
      .mockResolvedValueOnce(new Response('d4:infod5:filesld4:pathl3:dir7:two.MKVeeeee'))
      .mockResolvedValueOnce(new Response('d4:infod4:name7:one.mp46:pieces7:one.mkvee'))
      .mockResolvedValueOnce(new Response('4:name7:one.mkv', { headers: { 'Content-Length': '9999999' } }));
    const client = createQbRssClient({ url: 'http://localhost:8082', username: '', password: '', mediaRoot: root }, send);
    expect(await client.hasMkv!(torrent)).toBe(true);
    expect(await client.hasMkv!(torrent)).toBe(true);
    expect(await client.hasMkv!(torrent)).toBe(false);
    expect(await client.hasMkv!(torrent)).toBe(false);
    expect(await client.hasMkv!('https://example.com/Download/20261226/' + hash + '.torrent')).toBe(false);
    expect(send).toHaveBeenCalledTimes(4);
    expect(send.mock.calls[0][1]).toMatchObject({ credentials: 'omit', redirect: 'error' });
  });

  function api(accepted = true) {
    const calls: { path: string; params: URLSearchParams }[] = [];
    const savePath = join(root, '40', '911');
    const task = { hash, name: 'episode.mp4', progress: 0.42, size: 1200, state: 'downloading', tags: 'BangumiWatchPlanner',
      save_path: savePath, content_path: join(savePath, 'episode.mp4') };
    const tasks: typeof task[] = [];
    const send = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe('http://127.0.0.1:9183');
      const path = url.pathname.split('/api/v2/')[1];
      calls.push({ path, params: new URLSearchParams(init?.body?.toString()) });
      if (path === 'auth/login') return new Response(null, { status: 204, headers: { 'set-cookie': 'QBT_SID_9183=secret; HttpOnly' } });
      expect(new Headers(init?.headers).get('cookie')).toBe('QBT_SID_9183=secret');
      if (path === 'app/version') return new Response('v5.2.3');
      if (path === 'torrents/info') return Response.json(tasks);
      if (path === 'torrents/add') return Response.json({
        success_count: 0, pending_count: accepted ? 1 : 0, failure_count: accepted ? 0 : 1
      }, { status: accepted ? 202 : 200 });
      if (path === 'torrents/delete') return new Response(null, { status: 204 });
      if (path === 'rss/items') return Response.json({ root: { group: { url: feed, articles: [release('Example [01]', hash), {}] } } });
      throw new Error('unexpected request');
    });
    const qb = createQbRssClient({ url: 'http://127.0.0.1:9183', username: 'demo', password: 'demo', mediaRoot: root }, send);
    return { calls, qb, task, tasks, savePath };
  }
  function managedFeed() {
    const { qb, task, tasks, calls, savePath } = api();
    const { repository } = fixture();
    const settings = new Map<string, string>();
    const repo = { ...repository, getSetting: async (k: string) => settings.get(k) ?? null,
      setSetting: async (k: string, v: string) => { settings.set(k, v); } };
    const article = release('Example [02] [CHS]', 'b'.repeat(40), -5);
    qb.items = async () => [{ url: feed, articles: [article] }];
    qb.assertReady = async () => {};
    qb.metadata = undefined;
    const restart = (minutes = 0) => createRssDownloads(repo, qb, () => start + minutes * 60_000);
    const adds = () => calls.filter(c => c.path === 'torrents/add').length;
    return { qb, task, tasks, savePath, repo, restart, article, adds };
  }

  it('cannot recreate an unavailable indexed root from a poll or send a new episode to a replacement directory', async () => {
    const { qb, task, tasks, savePath, repo, restart, article, adds } = managedFeed();
    await mkdir(savePath, { recursive: true });
    await writeFile(task.content_path, 'original');
    tasks.push({ ...task, state: 'stalledUP', progress: 1 });
    const media = createMediaLibrary(repo, qb, { root });
    const [original] = (await media.list()).files;
    tasks.length = 0;
    await restart().save(40, { ...subscription, backfill: true });
    const old = root + '-detached';
    await rename(root, old);
    try {
      await expect(restart().poll()).rejects.toMatchObject({ statusCode: 502 });
      await expect(readdir(root)).rejects.toMatchObject({ code: 'ENOENT' });
      await mkdir(join(root, '40', '912'), { recursive: true });
      await expect(restart().download(40, article.id)).rejects.toMatchObject({ statusCode: 409 });
      expect((await media.list()).files).toEqual([]);
      expect(adds()).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rename(old, root);
    }
    expect((await createMediaLibrary(repo, qb, { root }).list()).files).toEqual([original]);
    expect(await restart().download(40, article.id)).toBe('pending');
    expect(adds()).toBe(1);
  });

  it('creates a fresh root once but never clears a pending reservation against a same-path replacement', async () => {
    const { qb, restart, article, adds } = managedFeed();
    await rm(root, { recursive: true });
    await restart().save(40, { ...subscription, enabled: false });
    expect(await restart().download(40, article.id)).toBe('pending');
    const old = root + '-original';
    await rename(root, old);
    try {
      qb.items = async () => [{ url: feed, articles: [article, release('Example [01] CHS', hash, -5)] }];
      await expect(restart().download(40, hash)).rejects.toMatchObject({ statusCode: 409 });
      await expect(readdir(root)).rejects.toMatchObject({ code: 'ENOENT' });
      await mkdir(join(root, '40', '912'), { recursive: true });
      await expect(restart().download(40, hash)).rejects.toMatchObject({ statusCode: 409 });
      await expect(restart(10).recheck(40, feed, 912, article.id)).rejects.toMatchObject({ statusCode: 409 });
    } finally {
      await rm(root, { recursive: true, force: true });
      await rename(old, root);
    }
    await restart(10).recheck(40, feed, 912, article.id);
    expect(adds()).toBe(1);
  });

  it('binds official group names and timestamps by Mikan id and hash without sending the WebUI cookie', async () => {
    const get = vi.fn<typeof fetch>(async (input, init) => {
      expect(input).toBe('https://mikanani.me/api/v1/bangumi/3964/episodes');
      expect(new Headers(init?.headers).has('Cookie')).toBe(false);
      expect(init?.credentials).toBe('omit');
      return Response.json({ items: [
        { bangumiId: 3964, hash, publishedAt: '2026-12-26T03:22:34.004908', subtitleGroupName: 'Real Group' },
        { bangumiId: 9000, hash, publishedAt: '2026-12-27T03:22:34.004908', subtitleGroupName: 'Wrong' }
      ] });
    });
    const qb = createQbRssClient({ url: 'http://127.0.0.1:9183', username: 'local', password: 'secret', mediaRoot: root }, get);
    const result = await qb.metadata!(feed, [release('[Alias] Episode [01]', hash)]);
    expect(result[0]).toMatchObject({ group: 'Real Group', publishedAt: '2026-12-26T03:22:34.004908Z', torrentURL: torrent });
  });

  it('uses explicit episode directories, disables automatic paths and accepts an async submission', async () => {
    const { calls, qb, savePath } = api();
    expect(await qb.health()).toBe('v5.2.3');
    expect((await qb.items())[0].articles).toHaveLength(1);
    expect(await qb.addTorrent(torrent, { subjectId: 40, episodeId: 911 })).toBe('pending');
    const form = calls.find(({ path }) => path === 'torrents/add')!.params;
    expect(Object.fromEntries(form)).toMatchObject({
      urls: torrent, savepath: savePath, autoTMM: 'false', useDownloadPath: 'false', tags: 'BangumiWatchPlanner'
    });
  });
  it('verifies task identity and an existing empty folder without creating paths or adding a torrent', async () => {
    const { qb, tasks, task, savePath, calls } = api();
    const check = () => qb.verifyEmpty!(torrent, { subjectId: 40, episodeId: 911 });
    await expect(check()).rejects.toThrow();
    await mkdir(savePath, { recursive: true });
    await check();
    tasks.push({ ...task, save_path: join(root, 'other') });
    await expect(check()).rejects.toThrow();
    tasks[0] = { ...task, hash: 'b'.repeat(40) };
    await expect(check()).rejects.toThrow();
    tasks[0] = { ...task, hash: 'invalid', save_path: 'unknown' };
    await expect(check()).rejects.toThrow();
    tasks.length = 0;
    await mkdir(join(savePath, 'content'));
    await expect(check()).rejects.toThrow();
    expect(calls.some(call => call.path === 'torrents/add')).toBe(false);
  });
  it('finds an occupied directory or active task without creating missing folders', async () => {
    const { qb, tasks, task, calls } = api();
    tasks.push(task);
    await mkdir(join(root, '40', '912', 'content'), { recursive: true });
    await mkdir(join(root, '40', '913'));
    expect(await qb.occupiedEpisodes!(40)).toEqual(new Set([911, 912]));
    expect(await qb.occupiedEpisodes!(41)).toEqual(new Set());
    expect(calls.filter(({ path }) => path === 'torrents/add')).toEqual([]);
  });
  it('does not mark a rejected submission as sent on an HTTP 200 response', async () => {
    await expect(api(false).qb.addTorrent(torrent, { subjectId: 40, episodeId: 911 })).rejects.toMatchObject({ statusCode: 502 });
  });
  it('will not submit to another directory, trust unowned tasks or follow symlinked episode paths', async () => {
    const { calls, qb, tasks, task } = api();
    const target = { subjectId: 40, episodeId: 911 };
    await expect(qb.addTorrent(torrent)).rejects.toThrow();
    await expect(qb.addTorrent('https://example.com/file.torrent', target)).rejects.toThrow();
    tasks.push({ ...task, save_path: join(root, '40', '999') });
    await expect(qb.addTorrent(torrent, target)).rejects.toThrow();
    tasks.length = 0;
    await mkdir(join(root, '40'), { recursive: true });
    await mkdir(join(root, '40', '912', 'other'), { recursive: true });
    await expect(qb.addTorrent(torrent, { subjectId: 40, episodeId: 912 })).rejects.toThrow();
    await symlink(root, join(root, '40', '911'));
    await expect(qb.addTorrent(torrent, target)).rejects.toThrow();
    await expect(qb.addTorrent(torrent, { ...target, episodeId: 0 })).rejects.toThrow();
    expect(calls.filter(({ path }) => path === 'torrents/add')).toEqual([]);
  });
  it('only lists exact tagged jobs rooted at two positive IDs and detaches without deleting any files', async () => {
    const { calls, qb, tasks, task, savePath } = api();
    await mkdir(savePath, { recursive: true });
    tasks.push(task, { ...task, tags: 'another', hash: 'b'.repeat(40) },
      { ...task, content_path: '/outside.mp4', hash: 'c'.repeat(40) },
      { ...task, save_path: savePath + '/extra', hash: 'd'.repeat(40) });
    expect(await qb.tasks()).toEqual([{
      hash, savePath, contentPath: task.content_path, name: task.name, state: task.state, progress: 0.42, size: 1200
    }]);
    await expect(qb.detach('all')).rejects.toThrow();
    await expect(qb.detach('b'.repeat(40))).rejects.toThrow();
    await qb.detach(hash);
    const removals = calls.filter(({ path }) => path === 'torrents/delete');
    expect(removals).toHaveLength(1);
    expect(Object.fromEntries(removals[0].params)).toEqual({ hashes: hash, deleteFiles: 'false' });
  });
});
