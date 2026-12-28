import { describe, expect, it, vi } from 'vitest';
import { createMikanLookup } from '../../src/server/mikan.js';
import type { SubjectRow } from '../../src/server/types.js';

const subject: SubjectRow = {
  id: 326895, name: 'サマータイムレンダ', nameCn: '夏日重现！', airDate: '2022-04-14',
  airYear: 2022, seasonKey: '2022Q2', seasonKind: 'continuing', plannerMode: 'backlog',
  eps: 25, epStatus: 0, image: null, url: '', collectionType: 3, totalEpisodesKnown: true, completedAt: null
};
const repo = { getSubject: async () => subject };
const row = { id: 2711, title: '夏日重现', titleOriginal: 'サマータイムレンダ' };
const detail = {
  ...row, bangumiUrl: 'http://bgm.tv/subject/326895', links: { rss: 'http://invalid.invalid/rss' },
  subtitleGroups: [{ name: ' 北宇治字幕组' }, { name: '北宇治字幕组' }]
};

describe('Mikan public metadata', () => {
  it('uses the premiere quarter, checks BGM ids and builds a local allowlisted HTTPS series URL', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ items: [row] })).mockResolvedValueOnce(Response.json(detail));
    const lookup = createMikanLookup(repo, send);
    const result = await lookup(subject.id);
    expect(result.candidates).toEqual([{
      id: 2711, title: '夏日重现', season: '2022春', url: 'https://mikanani.me/Home/Bangumi/2711',
      groups: ['北宇治字幕组'], verified: true
    }]);
    expect(send.mock.calls.map(([url]) => url)).toEqual([
      'https://mikanani.me/api/v1/bangumi?year=2022&season=%E6%98%A5', 'https://mikanani.me/api/v1/bangumi/2711'
    ]);
    for (const [, options] of send.mock.calls) expect(options).toMatchObject({ credentials: 'omit', redirect: 'error' });
  });

  it('caches and coalesces only the public data, including an optional second page', async () => {
    let now = 100;
    const send = vi.fn<typeof fetch>().mockImplementation(async (url) => Response.json(
      String(url).endsWith('/2711') ? detail : String(url).endsWith('page=2') ? { items: [row] } : { items: [], hasMore: true }
    ));
    const lookup = createMikanLookup(repo, send, () => now);
    const both = await Promise.all([lookup(subject.id), lookup(subject.id)]);
    expect(both[0].candidates).toHaveLength(1);
    expect(both[0]).toEqual(both[1]);
    await lookup(subject.id);
    expect(send).toHaveBeenCalledTimes(3);
    now += 31 * 60_000;
    await lookup(subject.id);
    expect(send).toHaveBeenCalledTimes(6);
  });

  it.each([
    { bangumiUrl: 'https://bangumi.tv/subject/9999' }, { bangumiUrl: 'https://bgm.tv.evil/subject/326895' },
    { id: 4 }, { title: '另一部作品', titleOriginal: null }, { bangumiUrl: null, title: '夏日重现 第二季', titleOriginal: null }
  ])('discards conflicting or invalid details %j', async (overrides) => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ items: [row] }))
      .mockResolvedValueOnce(Response.json({ ...detail, ...overrides }));
    expect((await createMikanLookup(repo, send)(subject.id)).candidates).toEqual([]);
  });

  it('preserves distinct season numbers, skips arbitrary ids and limits detail requests', async () => {
    const lookalikes = [
      { id: 99, title: '夏日重现 第二季' }, { id: '../api', title: '夏日重现' },
      ...[1, 1, 2, 3, 4].map((id) => ({ id, title: '夏日重现' }))
    ];
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ items: lookalikes }))
      .mockImplementation(async (url) => Response.json({ ...row, id: Number(String(url).split('/').pop()), bangumiUrl: null }));
    const result = await createMikanLookup({ getSubject: async () => ({ ...subject, airDate: null, seasonKey: '2022Q3' }) }, send)(subject.id);
    expect(result.candidates.map((candidate) => [candidate.id, candidate.verified, candidate.season]))
      .toEqual([[1, false, '2022夏'], [2, false, '2022夏'], [3, false, '2022夏']]);
    expect(send).toHaveBeenCalledTimes(4);
  });

  it.each(['2027Q1', null])('checks both sides of an early winter premiere (stored season %s) and deduplicates ids', async seasonKey => {
    const early = { ...subject, id: 718694, name: 'スピリットサークル', nameCn: '魂环',
      plannerMode: 'seasonal' as const, airDate: '2026-12-27', seasonKey };
    const shared = { id: 1, title: '魂环' };
    const winter = { id: 2, title: '魂環', titleOriginal: 'スピリット・サークル' };
    const send = vi.fn<typeof fetch>(async url => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/1')) return Response.json({ ...shared, bangumiUrl: 'https://bgm.tv/subject/9' });
      if (u.pathname.endsWith('/2')) return Response.json({ ...winter, bangumiUrl: 'https://bangumi.tv/subject/718694/' });
      if (u.searchParams.get('year') === '2026') return Response.json({ items: [shared, { id: 3, title: '魂环 第二季' }] });
      return Response.json(u.searchParams.has('page') ? { items: [shared, winter] } : { items: [shared], hasMore: true });
    });
    const lookup = createMikanLookup({ getSubject: async () => early }, send);
    const result = await lookup(early.id);
    expect(result.candidates).toEqual([expect.objectContaining({ id: 2, season: '2027冬', verified: true })]);
    expect(await lookup(early.id)).toEqual(result);
    const requests = send.mock.calls.map(([url]) => decodeURIComponent(String(url).split('/bangumi').pop()!));
    expect(requests.sort()).toEqual(['/1', '/2', '?year=2026&season=秋', '?year=2027&season=冬', '?year=2027&season=冬&page=2'].sort());
  });

  it('keeps one manual candidate across seasons and never substitutes the Bangumi id for a missing Mikan id', async () => {
    const send = vi.fn<typeof fetch>(async url => Response.json(String(url).endsWith('/2711')
      ? { ...row, bangumiUrl: null } : { items: [row] }));
    const lookup = createMikanLookup({ getSubject: async () => ({ ...subject, seasonKey: '2022Q3' }) }, send);
    expect((await lookup(subject.id)).candidates).toEqual([expect.objectContaining({ id: 2711, verified: false })]);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['2026-12-17', null, 'seasonal', 1], ['2026-12-18', null, 'seasonal', 2],
    ['2026-12-27', null, 'backlog', 1], ['2026-12-27', '2026Q4', 'seasonal', 1],
    ['2026-13-99', '2027Q1', 'seasonal', 1], ['2026-11-01', '2026Q9', 'seasonal', 1]
  ] as const)('returns no candidates without guessing ids for %s / %s / %s', async (airDate, seasonKey, plannerMode, count) => {
    const send = vi.fn<typeof fetch>(async () => Response.json({ items: [] }));
    const lookup = createMikanLookup({ getSubject: async () => ({ ...subject, airDate, seasonKey, plannerMode }) }, send);
    expect(await lookup(subject.id)).toEqual({ candidates: [] });
    expect(send).toHaveBeenCalledTimes(count);
    expect(send.mock.calls.every(([url]) => String(url).includes('?year='))).toBe(true);
  });

  it('uses valid matches from one season during a partial outage and does not report a false miss', async () => {
    const send = vi.fn<typeof fetch>(async url => {
      if (String(url).endsWith('/2711')) return Response.json(detail);
      if (new URL(String(url)).searchParams.get('season') === '夏') return new Response(null, { status: 503 });
      return Response.json({ items: [row] });
    });
    const lookup = createMikanLookup({ getSubject: async id => ({ ...subject, id, seasonKey: '2022Q3' }) }, send);
    expect((await lookup(subject.id)).candidates).toMatchObject([{ id: 2711, verified: true }]);
    await expect(lookup(123)).rejects.toMatchObject({ statusCode: 503 });
  });

  it('declines to guess the season or send unknown subjects upstream', async () => {
    const send = vi.fn<typeof fetch>();
    const lookup = createMikanLookup({ getSubject: async () => ({ ...subject, airDate: '', seasonKey: null }) }, send);
    expect(await lookup(1)).toEqual({ candidates: [] });
    await expect(createMikanLookup({ getSubject: async () => null }, send)(1)).rejects.toMatchObject({ statusCode: 404 });
    expect(send).not.toHaveBeenCalled();
  });

  it('bounds invalid feeds and recovers after upstream errors', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ rows: [] }))
      .mockResolvedValueOnce(Response.json({ items: [], extra: 'x'.repeat(1024 * 1024) }))
      .mockResolvedValueOnce(Response.json({ items: [] }));
    const lookup = createMikanLookup(repo, send);
    for (let i = 0; i < 3; ++i) await expect(lookup(1)).rejects.toMatchObject({ statusCode: 503, expose: true });
    expect(await lookup(1)).toEqual({ candidates: [] });
  });
});
