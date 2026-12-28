import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchBroadcastCatalog,
  fetchBroadcastTimes,
  fetchYucUpcomingCatalog,
  parseYucUpcomingSeason,
  parseYucWikiSeason
} from '../../src/server/broadcast-schedule.js';
import { buildSeasonWindow } from '../../src/server/season-window.js';

afterEach(() => {
  vi.useRealTimers();
});

type YucEntryFixture = {
  weekday: string;
  time?: string;
  title: string;
  cover: string;
  jp?: string;
  premiere?: string;
};

function yucPage(entries: YucEntryFixture[]): string {
  const schedule = entries.map((entry) => `
    <table class="date_"><tr><td class="date2">${entry.weekday}</td></tr></table>
    <div style="float:left"><div class="div_date"><p class="${entry.time ? 'imgtext4' : 'imgtext2'}">${entry.time ? `${entry.time}~` : '完结'}</p>
      <img data-src="${entry.cover}"></div><div><table><tr><td class="date_title_">${entry.title}</td></tr></table></div></div>
  `).join('');
  const details = entries.filter((entry) => entry.jp).map((entry) => `
    <div style="float:left"><img width="180px" data-src="${entry.cover}"></div><div><table>
      <tr><td><p class="title_cn_r">${entry.title}</p><p class="title_jp_r">${entry.jp}</p></td></tr>
      <tr><td><p class="broadcast_r">${entry.premiere ?? ''}</p></td></tr>
    </table></div>
  `).join('');
  return `${schedule}${details}`;
}

function dataItem(id: number, title: string, translatedTitles: string[], begin: string) {
  return {
    title,
    titleTranslate: { 'zh-Hans': translatedTitles },
    begin,
    broadcast: `R/${begin}/P7D`,
    sites: [{ site: 'bangumi', id: String(id) }]
  };
}

function bangumiData(items: ReturnType<typeof dataItem>[]) {
  return { items };
}

const upcomingCard = '<div style="float:left"><div class="future_div"><p class="future_type_a">原创</p><p class="future_date">2026秋</p><img data-src="501.jpg"></div><div><table class="future_table"><tr><td class="future_title_">新番一</td></tr></table></div></div>';

describe('broadcast schedule', () => {
  const winterDetails = `<div style="float:left"><img data-src="winter.jpg"></div><div><table>
    <tr><td><p class="title_cn_r2">冬季<br>新作</p><p class="title_jp_r1">Winter Series</p></td>
    <td class="type_b_r">漫画改编</td><td><p class="broadcast_r">12/31周四深夜</p></td></tr>
  </table></div>`;

  it('shows winter details without a weekly grid or an ID after the station moves to spring', async () => {
    const fetcher: typeof fetch = async (url) => {
      if (String(url).includes('202701')) return new Response(winterDetails);
      if (String(url).includes('/new/')) return new Response(upcomingCard.replace('2026秋', '2027春'));
      return new Response('', { status: 503 });
    };
    const catalog = await fetchYucUpcomingCatalog(fetcher, 'test', '2027Q1');
    expect(catalog.entries.size).toBe(0);
    expect(catalog.previews).toEqual([expect.objectContaining({
      name: 'Winter Series', nameCn: '冬季 新作', sourceType: '漫画改编', image: 'winter.jpg',
      normalPremiereDate: '2026-12-31', airWeekday: 4, airTime: ''
    })]);
  });

  it('keeps supplementary shorts separate and excludes other season labels and placeholders', () => {
    const short = upcomingCard.replace('2026秋', '泡面番');
    const catalog = parseYucUpcomingSeason('', '2027Q1', {}, winterDetails + short + upcomingCard.replace('新番一', '另季'));
    expect(catalog.previews).toHaveLength(2);
    expect(catalog.previews?.[1]).toMatchObject({ nameCn: '新番一', extra: true, sourceType: '泡面番' });
  });

  it('matches a January title by its original name without the station and rejects an older namesake', async () => {
    const fetcher: typeof fetch = async (url) => {
      if (String(url).includes('202701')) return new Response(winterDetails);
      if (String(url).includes('unpkg.com')) return Response.json(bangumiData([
        dataItem(91, 'Winter Series', [], '2024-01-05T12:00:00Z'),
        dataItem(92, 'Winter Series', [], '2027-01-07T12:00:00Z')
      ]));
      return new Response('', { status: 404 });
    };
    const catalog = await fetchYucUpcomingCatalog(fetcher, 'test', '2027Q1');
    expect([...catalog.entries.keys()]).toEqual([92]);
    expect(catalog.entries.get(92)).toMatchObject({
      normalPremiereDate: '2026-12-31', airWeekday: 4, airTime: '20:00'
    });
    expect(catalog.available).toBe(true);
  });

  it('deduplicates the station and detail cards, keeps other announcements and excludes comments', async () => {
    const station = upcomingCard.replace('2026秋', '2027冬');
    const fetcher: typeof fetch = async (url) => {
      if (String(url).includes('202701')) return new Response(winterDetails + '<!--' + winterDetails.replace('winter.jpg','hidden.jpg').replace('冬季','隐藏') + '-->');
      if (String(url).includes('/new/')) return new Response(station + station.replace('新番一', '冬季新作').replace('501.jpg','alt.jpg'));
      return new Response('', { status: 404 });
    };
    const catalog = await fetchYucUpcomingCatalog(fetcher, 'test', '2027Q1');
    expect(catalog.previews?.map((item) => item.nameCn)).toEqual(['冬季 新作', '新番一']);
  });
  it.each(['headers', 'body'] as const)('bounds optional metadata requests that stall while reading %s', async (phase) => {
    const controllers: AbortController[] = [];
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      const controller = new AbortController();
      controllers.push(controller);
      return controller.signal;
    });
    const fetcher = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.signal) return Promise.reject(new Error('missing metadata timeout'));
      const signal = init.signal;
      if (phase === 'headers') return new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      return Promise.resolve(new Response(new ReadableStream({
        start(stream) {
          signal.addEventListener('abort', () => stream.error(signal.reason), { once: true });
        }
      })));
    });
    try {
      const pending = fetchBroadcastCatalog(fetcher, 'test', new Date('2026-07-18T00:00:00Z'));
      expect(fetcher.mock.calls.every(([, init]) => init?.signal instanceof AbortSignal)).toBe(true);
      await Promise.resolve();
      controllers.slice().forEach((controller) => controller.abort(new DOMException('timed out', 'TimeoutError')));
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(10));
      controllers.slice(5).forEach((controller) => controller.abort(new DOMException('timed out', 'TimeoutError')));
      expect((await pending).seasonWindow.authoritative).toBe(false);
      expect(timeout).toHaveBeenCalledWith(5_000);
    } finally { timeout.mockRestore(); }
  });

  it('retries transient metadata HTTP errors once and does not retry a missing quarter', async () => {
    let currentAttempts = 0;
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('unpkg.com')) return Response.json(bangumiData([dataItem(101, 'Current', ['本季作品'], '2026-07-04T12:00:00Z')]));
      if (url === 'https://yuc.wiki/202607/') return ++currentAttempts === 1
        ? new Response('', { status: 503 })
        : new Response(yucPage([{ weekday: '周六', time: '21:00', title: '本季作品', jp: 'Current', cover: 'current.jpg', premiere: '7/4周六晚间' }]));
      return new Response('', { status: 404 });
    });
    const catalog = await fetchBroadcastCatalog(fetcher, 'test', new Date('2026-07-18T00:00:00Z'));
    expect(catalog.seasonWindow.authoritative).toBe(true);
    expect(currentAttempts).toBe(2);
    expect(fetcher.mock.calls.filter(([url]) => url === 'https://yuc.wiki/202610/')).toHaveLength(1);
  });

  it('maps Yuc titles to Bangumi IDs and normalizes Chinese 30-hour times', () => {
    const catalog = parseYucWikiSeason(yucPage([
      { weekday: '周六', time: '25:30', title: '花织同学转生后还是想干架', jp: '花織さんは転生しても喧嘩がしたい', cover: 'new.jpg', premiere: '7/11周六深夜' },
      { weekday: '周一', time: '24:00', title: '跨季续播', cover: 'continuing.jpg' },
      { weekday: '周二', time: '22:00', title: '没有 Bangumi ID', cover: 'missing.jpg' }
    ]), '2026Q3', bangumiData([
      dataItem(101, '花織さんは転生しても喧嘩がしたい', ['花织同学转生后还是想干架'], '2026-07-11T17:00:00.000Z'),
      dataItem(202, '跨季續播', ['跨季续播'], '2026-04-06T15:00:00.000Z')
    ]));

    expect(catalog.entries.get(101)).toEqual({
      subjectId: 101,
      name: '花織さんは転生しても喧嘩がしたい',
      nameCn: '花织同学转生后还是想干架',
      image: 'new.jpg',
      seasonKey: '2026Q3',
      seasonKind: 'new',
      normalPremiereDate: '2026-07-12',
      airTime: '01:30',
      dayOffset: 1,
      scheduleSource: 'Yuc Wiki'
    });
    expect(catalog.entries.get(202)).toEqual({
      subjectId: 202,
      name: '跨季續播',
      nameCn: '跨季续播',
      image: 'continuing.jpg',
      seasonKey: '2026Q3',
      seasonKind: 'continuing',
      normalPremiereDate: '2026-04-07',
      airTime: '00:00',
      dayOffset: 1,
      scheduleSource: 'Yuc Wiki'
    });
    expect(catalog.entries.has(303)).toBe(false);
  });

  it.each([
    ['00:30', '00:30', 0, '2026-07-05'],
    ['22:56', '22:56', 0, '2026-07-05'],
    ['24:00', '00:00', 1, '2026-07-06'],
    ['25:30', '01:30', 1, '2026-07-06'],
    ['30:00', '06:00', 1, '2026-07-06']
  ])('keeps Yuc time %s in China time and rolls over only after 24:00', (time, airTime, dayOffset, normalPremiereDate) => {
    const catalog = parseYucWikiSeason(yucPage([
      { weekday: '周日', time, title: '测试作品', jp: 'テスト', cover: 'test.jpg', premiere: '7/5周日' }
    ]), '2026Q3', bangumiData([
      dataItem(101, 'テスト', ['测试作品'], '2026-07-05T12:00:00.000Z')
    ]));

    expect(catalog.entries.get(101)).toMatchObject({ airTime, dayOffset, normalPremiereDate });
  });

  it('filters the Yuc new-anime station to the requested quarter and keeps only Bangumi matches', () => {
    const html = `
      ${upcomingCard}
      <div style="float:left"><div class="future_div"><p class="future_type_b">漫改</p><p class="future_date_">2026秋</p><img data-src="missing.jpg"></div><div><table class="future_table"><tr><td class="future_title__">尚未收录</td></tr></table></div></div>
      <div style="float:left"><div class="future_div"><p class="future_type_c">小说改</p><p class="future_date">2027冬</p><img data-src="future.jpg"></div><div><table class="future_table"><tr><td class="future_title_">更远季度</td></tr></table></div></div>
    `;

    const catalog = parseYucUpcomingSeason(html, '2026Q4', bangumiData([
      dataItem(501, 'Title 501', ['新番一'], '2026-10-03T12:00:00.000Z'),
      dataItem(502, 'Old title', ['尚未收录'], '2018-10-03T12:00:00.000Z'),
      dataItem(503, 'Future', ['更远季度'], '2027-01-03T12:00:00.000Z')
    ]));

    expect(catalog.available).toBe(true);
    expect([...catalog.entries.values()]).toEqual([{
      subjectId: 501,
      name: 'Title 501',
      nameCn: '新番一',
      image: '501.jpg',
      seasonKey: '2026Q4',
      sourceType: '原创',
      normalPremiereDate: '2026-10-03',
      airTime: '20:00',
      airWeekday: 6
    }]);
  });

  it.each(['2026-10-12', '2026-10-12T00:00:00.000Z', '2026-10-12T21:00:00'])(
    'keeps the day without inventing a Shanghai clock from %s', (begin) => {
      const item = dataItem(501, 'Upcoming One', ['新番一'], begin);
      const catalog = parseYucUpcomingSeason(upcomingCard, '2026Q4', { items: [{ ...item, broadcast: undefined }] });
      expect(catalog.entries.get(501)).toMatchObject({
        normalPremiereDate: '2026-10-12', airWeekday: 1, airTime: ''
      });
    }
  );

  it('takes the Shanghai premiere day from begin and the regular clock from broadcast', () => {
    const item = dataItem(501, 'Upcoming One', ['新番一'], '2026-10-12T16:15:00Z');
    item.broadcast = 'R/2026-10-20T02:30:00+09:00/P7D';
    const catalog = parseYucUpcomingSeason(upcomingCard, '2026Q4', { items: [item] });
    expect(catalog.entries.get(501)).toMatchObject({
      normalPremiereDate: '2026-10-13', airWeekday: 2, airTime: '01:30'
    });
  });

  it('does not guess the first weekday of the quarter or roll an already converted day forward twice', () => {
    const quarter = yucPage([{ weekday: '周一', time: '25:30', title: '新番一', jp: 'Upcoming One', cover: '501.jpg' }]);
    const preview = parseYucUpcomingSeason('', '2026Q4', {}, quarter);
    expect(preview.previews?.[0]).toMatchObject({ normalPremiereDate: '', airWeekday: null, airTime: '01:30' });
    const item = dataItem(501, 'Upcoming One', ['新番一'], '2026-10-12T17:00:00Z');
    const catalog = parseYucUpcomingSeason('', '2026Q4', { items: [item] }, quarter);
    expect(catalog.entries.get(501)).toMatchObject({
      normalPremiereDate: '2026-10-13', airWeekday: 2, airTime: '01:30'
    });
  });

  it('skips old, invalid and ambiguous namesakes for new entries in both the preview and the weekly schedule', () => {
    const quarter = yucPage([{ weekday: '周一', time: '21:00', title: '新番一', jp: 'Upcoming One', cover: '501.jpg', premiere: '10/5周一' }]);
    const old = dataItem(500, 'Upcoming One', ['新番一'], '2013-10-07T13:00:00Z');
    const invalid = dataItem(501, 'Upcoming One', ['新番一'], '2026-11-31T13:00:00Z');
    const first = dataItem(502, 'Upcoming One', ['新番一'], '2026-10-05T13:00:00Z');
    const second = dataItem(503, 'Other', ['新番一'], '2026-10-12T13:00:00Z');
    for (const items of [[old], [invalid], [first, second], [second, first]]) {
      expect(parseYucUpcomingSeason('', '2026Q4', { items }, quarter).entries.size).toBe(0);
      expect(parseYucWikiSeason(quarter, '2026Q4', { items }).entries.size).toBe(0);
    }
    const early = dataItem(504, 'Upcoming One', ['新番一'], '2026-09-28T13:00:00Z');
    expect([...parseYucWikiSeason(quarter, '2026Q4', { items: [old, early] }).entries.keys()]).toEqual([504]);
  });

  it('prefers an exact index match over an unrelated title and never guesses between namesakes', () => {
    const items = [
      dataItem(502, 'Unrelated', ['其他作品'], '2026-10-06T12:00:00Z'),
      dataItem(501, 'Upcoming One', ['新番一'], '2026-10-06T12:00:00Z')
    ];
    const catalog = parseYucUpcomingSeason(upcomingCard, '2026Q4', { items });
    expect([...catalog.entries.keys()]).toEqual([501]);
    items.push(dataItem(503, 'Namesake', ['新番一'], '2026-10-07T12:00:00Z'));
    const ambiguous = parseYucUpcomingSeason(upcomingCard, '2026Q4', { items });
    expect(ambiguous.entries.size).toBe(0);
    expect(ambiguous.previews).toHaveLength(1);
  });

  it('uses the dedicated Yuc station for candidates and the quarterly page for weekly slots', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
      if (url === 'https://unpkg.com/bangumi-data@0.3/dist/data.json') {
        return Response.json(bangumiData([dataItem(501, 'Upcoming One', ['新番一（Bangumi）'], '2026-10-06T12:00:00Z')]));
      }
      if (url === 'https://yuc.wiki/new/') return new Response(upcomingCard);
      if (url === 'https://yuc.wiki/202610/') {
        return new Response(yucPage([
          { weekday: '周一', time: '25:30', title: '新番一', jp: 'Upcoming One', cover: '501.jpg', premiere: '10/5周一深夜' }
        ]));
      }
      return new Response(null, { status: 404 });
    });

    const catalog = await fetchYucUpcomingCatalog(
      fetch,
      'tester/bangumi-watch-planner',
      '2026Q4'
    );

    const urls = fetch.mock.calls.map(([url]) => url);
    expect(urls).toContain('https://yuc.wiki/new/');
    expect(urls).toContain('https://yuc.wiki/202610/');
    expect(catalog.entries.get(501)).toMatchObject({
      normalPremiereDate: '2026-10-06',
      airTime: '01:30',
      airWeekday: 2
    });
  });

  it('uses the normal weekly slot instead of an early first broadcast for the season anchor', () => {
    const current = parseYucWikiSeason(yucPage([
      { weekday: '周一', time: '21:00', title: '提前放送', jp: '先行放送', cover: 'early.jpg', premiere: '#1=7/4晚间 #2~周一晚间' },
      { weekday: '周六', time: '21:00', title: '正常放送', jp: '通常放送', cover: 'normal.jpg', premiere: '7/4周六晚间' },
      { weekday: '周五', time: '21:00', title: '跨季续播', cover: 'continuing.jpg' }
    ]), '2026Q3', bangumiData([
      dataItem(101, '先行放送', ['提前放送'], '2026-07-04T12:00:00.000Z'),
      dataItem(202, '通常放送', ['正常放送'], '2026-07-04T12:00:00.000Z'),
      dataItem(303, '跨季續播', ['跨季续播'], '2026-04-03T12:00:00.000Z')
    ]));

    expect(current.entries.get(101)?.normalPremiereDate).toBe('2026-07-06');
    expect(current.entries.get(303)?.seasonKind).toBe('continuing');
    expect([...current.entries.keys()]).toEqual([101, 202, 303]);
    expect(buildSeasonWindow('2026-07-01', current, {
      seasonKey: '2026Q2',
      entries: new Map()
    }).anchorDate).toBe('2026-07-04');
  });

  it('ignores a dated advance release when Yuc also provides the normal premiere date', () => {
    const catalog = parseYucWikiSeason(yucPage([
      { weekday: '周四', time: '22:56', title: '在超市后门吸烟的二人', jp: 'スーパーの裏でヤニ吸うふたり', cover: 'smoking.jpg', premiere: '6/3先行6话 7/9周四深夜' }
    ]), '2026Q3', bangumiData([
      dataItem(571784, 'スーパーの裏でヤニ吸うふたり', ['在超市后门吸烟的二人'], '2026-07-09T14:56:00.000Z')
    ]));

    expect(catalog.entries.get(571784)?.normalPremiereDate).toBe('2026-07-09');
  });

  it('does not replace the normal premiere with a Yuc date labelled as an advance release', () => {
    const quarter = yucPage([{ weekday: '周一', time: '21:00', title: '新番一', jp: 'Upcoming One', cover: '501.jpg', premiere: '9/28先行放送' }]);
    const data = bangumiData([dataItem(501, 'Upcoming One', ['新番一'], '2026-10-12T13:00:00Z')]);
    expect(parseYucUpcomingSeason('', '2026Q4', data, quarter).entries.get(501)?.normalPremiereDate).toBe('2026-10-12');
    expect(parseYucWikiSeason(quarter, '2026Q4', data).entries.get(501)?.normalPremiereDate).toBe('2026-10-12');
  });

  it('retains an explicit index schedule when the weekly entry and the matched data only supply a date', async () => {
    const fetcher: typeof fetch = async (url) => {
      if (String(url).includes('unpkg.com')) return Response.json(bangumiData([dataItem(501, 'Upcoming One', ['新番一'], '2026-10-12')]));
      if (String(url).includes('202610')) return new Response(yucPage([
        { weekday: '周一', title: '新番一', jp: 'Upcoming One', cover: '501.jpg', premiere: '10/12周一' }
      ]));
      if (String(url).includes('index/')) return new Response('<li id="item_501">2026年10月12日星期一22:00</li>');
      return new Response('', { status: 404 });
    };
    const catalog = await fetchBroadcastCatalog(fetcher, 'test', new Date('2026-10-26T04:00:00Z'));
    expect(catalog.schedules.get(501)).toMatchObject({ airDate: '2026-10-12', airTime: '21:00', source: 'Bangumi Index' });
  });

  it('keeps completed Yuc entries and labels their missing time as a Bangumi Data fallback', () => {
    const catalog = parseYucWikiSeason(yucPage([
      { weekday: '周三', title: '历史完结作品', jp: '完結作品', cover: 'completed.jpg', premiere: '4/1周三晚间' }
    ]), '2026Q2', bangumiData([
      dataItem(404, '完結作品', ['历史完结作品'], '2026-04-01T12:30:00.000Z')
    ]));

    expect(catalog.entries.get(404)).toMatchObject({
      airTime: '20:30',
      dayOffset: 0,
      scheduleSource: 'Bangumi Data'
    });
  });

  it('fetches previous, current, and next Yuc quarters for the broadcast catalog', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
      if (url === 'https://unpkg.com/bangumi-data@0.3/dist/data.json') {
        return Response.json(bangumiData([
          dataItem(101, '今期作品', ['本季作品'], '2026-07-04T16:00:00.000Z'),
          dataItem(303, '前期作品', ['上季作品'], '2026-04-04T12:00:00.000Z')
        ]));
      }
      if (url === 'https://yuc.wiki/202607/') {
        return new Response(yucPage([
          { weekday: '周六', time: '25:00', title: '本季作品', jp: '今期作品', cover: 'current.jpg', premiere: '7/4周六深夜' }
        ]));
      }
      if (url === 'https://yuc.wiki/202604/') {
        return new Response(yucPage([
          { weekday: '周六', time: '21:00', title: '上季作品', jp: '前期作品', cover: 'previous.jpg', premiere: '4/4周六晚间' }
        ]));
      }
      if (url === 'https://bgm.tv/index/99544') {
        return new Response('<li id="item_101"><div class="text">2026年7月4日星期六25:30</div></li>');
      }
      return new Response(null, { status: 404 });
    });

    const catalog = await fetchBroadcastCatalog(
      fetch,
      'tester/bangumi-watch-planner',
      new Date('2026-07-01T00:30:00+08:00')
    );

    const urls = fetch.mock.calls.map(([url]) => String(url));
    expect(urls.filter((url) => url.startsWith('https://yuc.wiki/'))).toEqual([
      'https://yuc.wiki/202607/',
      'https://yuc.wiki/202604/',
      'https://yuc.wiki/202610/'
    ]);
    expect(catalog.schedules.get(101)).toEqual({ airDate: '2026-07-05', airTime: '01:00', dayOffset: 1, source: 'Yuc Wiki' });
    expect([...catalog.seasonWindow.activeSubjectIds]).toEqual([101, 303]);
  });

  it('starts the next quarter from its earliest normal Yuc broadcast before the calendar quarter changes', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
      if (url === 'https://unpkg.com/bangumi-data@0.3/dist/data.json') {
        return Response.json(bangumiData([
          dataItem(202, '前期作品', ['上季作品'], '2026-04-04T12:00:00.000Z'),
          dataItem(303, '今期作品', ['本季作品'], '2026-07-04T12:00:00.000Z')
        ]));
      }
      if (url === 'https://yuc.wiki/202604/') return new Response(yucPage([{ weekday: '周六', time: '21:00', title: '上季作品', jp: '前期作品', cover: 'old.jpg', premiere: '4/4周六晚间' }]));
      if (url === 'https://yuc.wiki/202607/') return new Response(yucPage([{ weekday: '周六', time: '21:00', title: '本季作品', jp: '今期作品', cover: 'new.jpg', premiere: '6/27周六晚间' }]));
      return new Response(null, { status: 404 });
    });

    const catalog = await fetchBroadcastCatalog(
      fetch,
      'tester/bangumi-watch-planner',
      new Date('2026-06-27T20:00:00+08:00')
    );

    expect(catalog.seasonWindow.currentSeasonKey).toBe('2026Q3');
    expect(catalog.seasonWindow.previousSeasonKey).toBe('2026Q2');
    expect(catalog.seasonWindow.anchorDate).toBe('2026-06-27');
    expect([...catalog.seasonWindow.activeSubjectIds]).toEqual([303, 202]);
  });

  it('marks a partial Yuc fetch as non-authoritative even when the other quarter has entries', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
      if (url === 'https://unpkg.com/bangumi-data@0.3/dist/data.json') {
        return Response.json(bangumiData([dataItem(303, '前期作品', ['上季作品'], '2026-04-04T12:00:00.000Z')]));
      }
      if (url === 'https://yuc.wiki/202604/') {
        return new Response(yucPage([
          { weekday: '周六', time: '21:00', title: '上季作品', jp: '前期作品', cover: 'previous.jpg', premiere: '4/4周六晚间' }
        ]));
      }
      return new Response(null, { status: 404 });
    });

    const catalog = await fetchBroadcastCatalog(
      fetch,
      'tester/bangumi-watch-planner',
      new Date('2026-07-10T12:00:00+08:00')
    );

    expect(catalog.seasonWindow.entries.has(303)).toBe(true);
    expect(catalog.seasonWindow.authoritative).toBe(false);
  });

  it('prefers Yuc Wiki Shanghai schedules and falls back to Bangumi sources', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-18T12:00:00+08:00'));
    const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
      if (url === 'https://yuc.wiki/202607/') {
        return new Response(yucPage([
          { weekday: '周六', time: '25:30', title: '花织同学转生后还是想干架', jp: '花織さんは転生しても喧嘩がしたい', cover: 'hanaori.jpg', premiere: '7/11周六深夜' },
          { weekday: '周六', time: '24:00', title: '穹庐下的魔女', jp: '天幕のジャードゥーガル', cover: 'witch.jpg', premiere: '7/4周六深夜' }
        ]));
      }
      if (url === 'https://yuc.wiki/202604/') {
        return new Response(yucPage([
          { weekday: '周六', time: '21:00', title: '上季作品', jp: '前期作品', cover: 'previous.jpg', premiere: '4/4周六晚间' }
        ]));
      }
      if (url === 'https://bgm.tv/index/99544') {
        return new Response(`
          <li id="item_255209"><div class="text">2026年7月5日星期日23:00</div></li>
          <li id="item_495291"><div class="text">2026年7月5日星期日24:30</div></li>
          <li id="item_501963"><div class="text">2026年7月4日星期六20:00、20:30 1、2话连续放送<br />2026年7月12日星期日24:00 第3话以后</div></li>
          <li id="item_538760"><div class="text">2026年7月4日星期六21:00<br />2026年6月27日星期六21:30先行配信</div></li>
          <li id="item_587109"><div class="text">2026年7月11日星期六26:00</div></li>
          <li id="item_602733"><div class="text">2026年7月4日星期六26:38</div></li>
          <li id="item_552533"><div class="text">2026年7月4日星期六23:30</div></li>
        `);
      }
      return Response.json(bangumiData([
        dataItem(123, '数据来源作品', ['数据来源作品'], '2026-07-01T01:00:00.000Z'),
        dataItem(255209, '二十世紀電氣目録', ['二十世纪电气目录'], '2026-07-05T01:00:00.000Z'),
        dataItem(587109, '花織さんは転生しても喧嘩がしたい', ['花织同学转生后还是想干架'], '2026-07-11T17:00:00.000Z'),
        dataItem(552533, '天幕のジャードゥーガル', ['穹庐下的魔女'], '2026-07-04T15:00:00.000Z'),
        dataItem(999, '前期作品', ['上季作品'], '2026-04-04T12:00:00.000Z')
      ]));
    });

    const times = await fetchBroadcastTimes(fetch, 'tester/bangumi-watch-planner');

    expect(times.get(123)).toEqual({ airDate: '', airTime: '09:00', dayOffset: 0, source: 'Bangumi Data' });
    expect(times.get(255209)).toEqual({ airDate: '2026-07-05', airTime: '22:00', dayOffset: 0, source: 'Bangumi Index' });
    expect(times.get(495291)).toEqual({ airDate: '2026-07-06', airTime: '23:30', dayOffset: 1, source: 'Bangumi Index' });
    expect(times.get(501963)).toEqual({ airDate: '2026-07-13', airTime: '23:00', dayOffset: 1, source: 'Bangumi Index' });
    expect(times.get(538760)).toEqual({ airDate: '2026-07-04', airTime: '20:00', dayOffset: 0, source: 'Bangumi Index' });
    expect(times.get(587109)).toEqual({ airDate: '2026-07-12', airTime: '01:30', dayOffset: 1, source: 'Yuc Wiki' });
    expect(times.get(602733)).toEqual({ airDate: '2026-07-05', airTime: '01:38', dayOffset: 1, source: 'Bangumi Index' });
    expect(times.get(552533)).toEqual({ airDate: '2026-07-05', airTime: '00:00', dayOffset: 1, source: 'Yuc Wiki' });
  });
});
