import { isValidDate, shiftAirDate, todayInShanghai, weekdayFromDate } from '../shared/date.js';
import type {
  SeasonPreview,
  BroadcastCatalog,
  BroadcastSchedule as BroadcastScheduleContract,
  SeasonCatalog,
  SeasonEntry,
  UpcomingSeasonCandidate,
  UpcomingSeasonCatalog
} from './types.js';
import {
  buildSeasonWindow,
  earliestPremiereDate,
  firstDateOfSeason,
  nextSeasonKey,
  previousSeasonKey,
  seasonKeyForDate,
  yucWikiUrlForSeason
} from './season-window.js';

type BangumiData = {
  items?: Array<{
    title?: string;
    titleTranslate?: Record<string, string[]>;
    type?: string;
    begin?: string;
    broadcast?: string;
    sites?: Array<{ site?: string; id?: string }>;
  }>;
};

export { shiftAirDate } from '../shared/date.js';
export type BroadcastSchedule = BroadcastScheduleContract;

const BANGUMI_DATA_URL = 'https://unpkg.com/bangumi-data@0.3/dist/data.json';
const BANGUMI_INDEX_URL = 'https://bgm.tv/index/99544';
const YUC_NEW_ANIME_URL = 'https://yuc.wiki/new/';
const METADATA_TIMEOUT_MS = 5_000;
const TRANSIENT_METADATA_STATUS = new Set([429, 500, 502, 503, 504]);

export async function fetchBroadcastTimes(fetchImpl: typeof fetch, userAgent: string): Promise<Map<number, BroadcastSchedule>> {
  return (await fetchBroadcastCatalog(fetchImpl, userAgent, new Date())).schedules;
}

export async function fetchBroadcastCatalog(
  fetchImpl: typeof fetch,
  userAgent: string,
  now: Date,
  index = fetchBangumiData(fetchImpl, userAgent)
): Promise<BroadcastCatalog> {
  const currentSeasonKey = seasonKeyForDate(now);
  const priorSeasonKey = previousSeasonKey(currentSeasonKey);
  const upcomingSeasonKey = nextSeasonKey(currentSeasonKey);
  const [data, indexTimes, currentHtml, previousHtml, upcomingHtml] = await Promise.all([
    index,
    fetchBangumiIndexTimes(fetchImpl, userAgent),
    fetchYucWikiSeasonHtml(fetchImpl, userAgent, currentSeasonKey),
    fetchYucWikiSeasonHtml(fetchImpl, userAgent, priorSeasonKey),
    fetchYucWikiSeasonHtml(fetchImpl, userAgent, upcomingSeasonKey)
  ]);
  const dataTimes = mapBroadcastTimes(data);
  const current = currentHtml === null
    ? unavailableSeason(currentSeasonKey)
    : parseYucWikiSeason(currentHtml, currentSeasonKey, data);
  const previous = previousHtml === null
    ? unavailableSeason(priorSeasonKey)
    : parseYucWikiSeason(previousHtml, priorSeasonKey, data);
  const upcoming = upcomingHtml === null
    ? unavailableSeason(upcomingSeasonKey)
    : parseYucWikiSeason(upcomingHtml, upcomingSeasonKey, data);
  const today = todayInShanghai(now);
  const upcomingWindow = buildSeasonWindow(today, upcoming, current);
  const seasonWindow = upcoming.available !== false && upcomingWindow.anchorDate <= today
    ? upcomingWindow
    : buildSeasonWindow(today, current, previous);
  const schedules = new Map([
    ...dataTimes,
    ...indexTimes,
    ...seasonSchedules(previous),
    ...seasonSchedules(current),
    ...seasonSchedules(upcoming)
  ]);
  return {
    schedules,
    seasonWindow
  };
}

export async function fetchYucUpcomingCatalog(
  fetchImpl: typeof fetch,
  userAgent: string,
  seasonKey: string,
  index: Promise<BangumiData | null> = fetchBangumiData(fetchImpl, userAgent)
): Promise<UpcomingSeasonCatalog> {
  const [data, station, quarter] = await Promise.all([
    index,
    fetchYucNewAnimeHtml(fetchImpl, userAgent),
    fetchYucWikiSeasonHtml(fetchImpl, userAgent, seasonKey)
  ]);
  const catalog = parseYucUpcomingSeason(station ?? '', seasonKey, data ?? {}, quarter ?? '');
  catalog.available = station !== null || Boolean(catalog.entries.size || catalog.previews?.length);
  catalog.matching = data === null;
  return catalog;
}

async function readOptionalMetadata<T>(
  fetchImpl: typeof fetch,
  userAgent: string,
  url: string,
  accept: string,
  read: (response: Response) => Promise<T>,
  timeout = METADATA_TIMEOUT_MS
): Promise<T | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        headers: { Accept: accept, 'User-Agent': userAgent },
        // Keep the signal active while reading the body as well as the headers.
        signal: AbortSignal.timeout(timeout)
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (attempt === 0 && TRANSIENT_METADATA_STATUS.has(response.status)) continue;
        return null;
      }
      return await read(response);
    } catch (error) {
      if (attempt === 1 || error instanceof SyntaxError) return null;
    }
  }
  return null;
}

export async function fetchBangumiData(fetchImpl: typeof fetch, userAgent: string, timeout?: number): Promise<BangumiData> {
  return await readOptionalMetadata(fetchImpl, userAgent, BANGUMI_DATA_URL, 'application/json',
    async (response) => await response.json() as BangumiData, timeout) ?? {};
}

async function fetchBangumiIndexTimes(fetchImpl: typeof fetch, userAgent: string): Promise<Map<number, BroadcastSchedule>> {
  const html = await readOptionalMetadata(fetchImpl, userAgent, BANGUMI_INDEX_URL, 'text/html', (response) => response.text());
  return html === null ? new Map() : mapIndexBroadcastTimes(html);
}

async function fetchYucWikiSeasonHtml(fetchImpl: typeof fetch, userAgent: string, seasonKey: string): Promise<string | null> {
  return readOptionalMetadata(fetchImpl, userAgent, yucWikiUrlForSeason(seasonKey), 'text/html', (response) => response.text());
}

async function fetchYucNewAnimeHtml(fetchImpl: typeof fetch, userAgent: string): Promise<string | null> {
  return readOptionalMetadata(fetchImpl, userAgent, YUC_NEW_ANIME_URL, 'text/html', (response) => response.text());
}

function unavailableSeason(seasonKey: string): SeasonCatalog {
  return { seasonKey, entries: new Map(), available: false };
}

function mapBroadcastTimes(data: BangumiData): Map<number, BroadcastSchedule> {
  const times = new Map<number, BroadcastSchedule>();
  for (const item of data.items ?? []) {
    const airTime = extractShanghaiTime(item.broadcast || item.begin || '');
    if (!airTime) continue;
    for (const site of item.sites ?? []) {
      if (site.site !== 'bangumi') continue;
      const subjectId = Number(site.id);
      if (Number.isInteger(subjectId)) {
        times.set(subjectId, { airDate: '', airTime, dayOffset: 0, source: 'Bangumi Data' });
      }
    }
  }
  return times;
}

function extractShanghaiTime(value: string): string {
  const iso = value.startsWith('R/') ? value.slice(2).split('/')[0] : value;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(date);
}

function mapIndexBroadcastTimes(html: string): Map<number, BroadcastSchedule> {
  const times = new Map<number, BroadcastSchedule>();
  const itemMatches = html.matchAll(/<li\b[^>]*id="item_(\d+)"[\s\S]*?<\/li>/g);
  for (const match of itemMatches) {
    const subjectId = Number(match[1]);
    const text = htmlToText(match[0]);
    const line = chooseBroadcastLine(text);
    const schedule = extractIndexShanghaiSchedule(line);
    if (Number.isInteger(subjectId) && schedule) {
      times.set(subjectId, schedule);
    }
  }
  return times;
}

type BangumiDataItem = NonNullable<BangumiData['items']>[number];

type YucDetail = {
  sourceType: string;
  broadcastText: string;
  titles: string[];
  name: string;
  nameCn: string;
};

function yucWeeklySlots(cleanHtml: string) {
  const slots = new Map<string, { sourceWeekday: number; gridTitle: string; time: ReturnType<typeof normalizeYucTime> | null }>();
  const dayMarkers = [...cleanHtml.matchAll(/<td\b[^>]*class="[^"]*\bdate2\b[^"]*"[^>]*>([\s\S]*?)<\/td>/gi)];

  for (let markerIndex = 0; markerIndex < dayMarkers.length; markerIndex += 1) {
    const weekdayText = htmlToText(dayMarkers[markerIndex][1]);
    const sourceWeekday = '一二三四五六日'.indexOf(weekdayText.match(/周([一二三四五六日])/)?.[1] ?? '-') + 1;
    if (sourceWeekday <= 0) continue;
    const start = (dayMarkers[markerIndex].index ?? 0) + dayMarkers[markerIndex][0].length;
    const end = dayMarkers[markerIndex + 1]?.index ?? cleanHtml.length;
    const section = cleanHtml.slice(start, end);

    for (const block of section.matchAll(/<div\b[^>]*style="[^"]*float\s*:\s*left[^"]*"[^>]*>\s*<div\b[^>]*class="[^"]*\bdiv_date\b[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<div\b[^>]*>([\s\S]*?)<\/div>\s*<\/div>/gi)) {
      const time = extractClassText(block[1], 'imgtext').match(/(\d{1,2}):(\d{2})/);
      const cover = block[1].match(/(?:data-src|src)="([^"]+)"/i)?.[1] ?? '';
      const gridTitle = extractClassText(block[2], 'date_title');
      if (!cover || !gridTitle) continue;

      slots.set(cover, { sourceWeekday, gridTitle, time: time ? normalizeYucTime(Number(time[1]), Number(time[2])) : null });
    }
  }
  return slots;
}

export function parseYucWikiSeason(html: string, seasonKey: string, data: BangumiData): SeasonCatalog {
  const cleanHtml = html.replace(/<!--[\s\S]*?-->/g, '');
  const details = yucDetailsByCover(cleanHtml);
  const titleIndex = bangumiDataTitleIndex(data);
  const entries = new Map<number, SeasonEntry>();
  for (const [cover, { sourceWeekday, gridTitle, time }] of yucWeeklySlots(cleanHtml)) {
    const detail = details.get(cover);
    const item = findBangumiDataItem([...(detail?.titles ?? []), gridTitle], titleIndex, seasonKey);
    const subjectId = bangumiSubjectId(item);
    if (!item || subjectId === null) continue;

    const converted = time ?? bangumiDataSchedule(item, sourceWeekday);
    if (!converted) continue;
    const normalPremiereDate = yucPremiereDate(
      detail?.broadcastText ?? '',
      item.begin ?? '',
      seasonKey,
      sourceWeekday,
      converted.dayOffset
    );
    entries.set(subjectId, {
      subjectId,
      name: item.title || detail?.name || gridTitle,
      nameCn: detail?.nameCn || item.titleTranslate?.['zh-Hans']?.[0] || gridTitle,
      image: cover,
      seasonKey,
      seasonKind: detail ? 'new' : 'continuing',
      normalPremiereDate,
      airTime: converted.airTime,
      dayOffset: converted.dayOffset,
      scheduleSource: time ? 'Yuc Wiki' : 'Bangumi Data'
    });
  }
  return { seasonKey, entries, available: entries.size > 0 };
}

// Yuc moves a season from /new/ to its own page before the weekly grid is published.
// Only the confirmed map is eligible for collection writes and automatic scheduling.
export function parseYucUpcomingSeason(html: string, seasonKey: string, data: BangumiData, quarter = ''): UpcomingSeasonCatalog {
  const clean = quarter.replace(/<!--[\s\S]*?-->/g, '');
  const slots = yucWeeklySlots(clean);
  const details = yucDetailsByCover(clean);
  const candidates: SeasonPreview[] = [];
  for (const [image, detail] of details) {
    const slot = slots.get(image);
    const date = slot?.time
      ? yucPremiereDate(detail.broadcastText, '', seasonKey, slot.sourceWeekday, slot.time.dayOffset)
      : extractYucDate(detail.broadcastText, seasonKey);
    candidates.push({
      name: detail.name || detail.nameCn, nameCn: detail.nameCn || detail.name, image, seasonKey,
      sourceType: detail.sourceType, normalPremiereDate: date, airTime: slot?.time?.airTime ?? '',
      airWeekday: weekdayFromDate(date)
    });
  }
  candidates.push(...parseYucCards(html, seasonKey, false), ...parseYucCards(clean, seasonKey, true));

  const titleIndex = bangumiDataTitleIndex(data);
  const entries = new Map<number, UpcomingSeasonCandidate>();
  const previews: SeasonPreview[] = [];
  const seen = new Set<string>();
  const start = earliestPremiereDate(seasonKey);
  const end = firstDateOfSeason(nextSeasonKey(seasonKey));
  for (const candidate of candidates) {
    const aliases = [candidate.name, candidate.nameCn].map(normalizeTitle).filter(Boolean);
    if (aliases.some((alias) => seen.has(alias))) continue;
    for (const alias of aliases) seen.add(alias);

    // Never attach an older season or a fuzzy search result to a wishlist write.
    const matches = new Map<number, BangumiDataItem>();
    for (const alias of aliases) {
      for (const item of titleIndex.get(alias) ?? []) {
        const id = bangumiSubjectId(item);
        const begin = new Date(item.begin ?? '');
        if (!id || Number.isNaN(begin.getTime())) continue;
        const day = todayInShanghai(begin);
        if (day >= start && day < end) matches.set(id, item);
      }
    }
    if (matches.size !== 1) {
      previews.push(candidate);
      continue;
    }
    const [[subjectId, item]] = matches;
    if (!entries.has(subjectId)) entries.set(subjectId, { ...candidate, subjectId, name: item.title || candidate.name });
  }
  return {
    seasonKey, entries, previews, available: true,
    sourceUrl: details.size ? yucWikiUrlForSeason(seasonKey) : YUC_NEW_ANIME_URL
  };
}

function parseYucCards(html: string, seasonKey: string, extra: boolean): SeasonPreview[] {
  const candidates: SeasonPreview[] = [];
  const cards = html.replace(/<!--[\s\S]*?-->/g, '').matchAll(
    /<div\b[^>]*style="[^"]*float\s*:\s*left[^"]*"[^>]*>\s*<div\b[^>]*class="[^"]*\bfuture_div\b[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<div\b[^>]*>\s*<table\b[^>]*class="[^"]*\bfuture_table\b[^"]*"[^>]*>([\s\S]*?)<\/table>\s*<\/div>\s*<\/div>/gi
  );

  for (const card of cards) {
    const date = extractClassText(card[1], 'future_date');
    if (extra ? !['泡面番', '动态漫', '限制级', '其他'].includes(date) : date !== yucSeasonLabel(seasonKey)) continue;
    const title = extractClassText(card[2], 'future_title');
    const image = card[1].match(/(?:data-src|src)="([^"]+)"/i)?.[1] ?? null;
    const sourceType = extractClassText(card[1], 'future_type');
    if (!title) continue;
    candidates.push({
      name: title,
      nameCn: title,
      image,
      seasonKey,
      sourceType: extra ? date : sourceType,
      normalPremiereDate: '', airTime: '', airWeekday: null,
      ...(extra ? { extra: true } : {})
    });
  }
  return candidates;
}

function yucSeasonLabel(seasonKey: string): string {
  const [, year, quarter] = seasonKey.match(/^(\d{4})Q([1-4])$/) ?? [];
  return `${year}${['冬', '春', '夏', '秋'][Number(quarter) - 1] ?? ''}`;
}

function yucDetailsByCover(html: string): Map<string, YucDetail> {
  const details = new Map<string, YucDetail>();
  for (const match of html.matchAll(/<div\b[^>]*style="[^"]*float\s*:\s*left[^"]*"[^>]*>\s*<img\b([^>]*)>\s*<\/div>\s*<div\b[^>]*>\s*<table\b[^>]*>([\s\S]*?)<\/table>\s*<\/div>/gi)) {
    const cover = match[1].match(/(?:data-src|src)="([^"]+)"/i)?.[1];
    if (!cover) continue;
    const name = extractClassText(match[2], 'title_jp');
    const nameCn = extractClassText(match[2], 'title_cn');
    const titles = [name, nameCn].filter(Boolean);
    if (!titles.length) continue;
    details.set(cover, {
      sourceType: extractClassText(match[2], 'type_'),
      broadcastText: extractClassText(match[2], 'broadcast_r'),
      titles,
      name,
      nameCn
    });
  }
  return details;
}

function extractClassText(html: string, classPrefix: string): string {
  const match = html.match(new RegExp(`<(?:p|td)\\b[^>]*class="[^"]*\\b${classPrefix}[^"]*"[^>]*>([\\s\\S]*?)<\\/(?:p|td)>`, 'i'));
  return match ? htmlToText(match[1]).replace(/\s+/g, ' ').trim() : '';
}

function bangumiDataTitleIndex(data: BangumiData): Map<string, BangumiDataItem[]> {
  const index = new Map<string, BangumiDataItem[]>();
  for (const item of data.items ?? []) {
    if (bangumiSubjectId(item) === null) continue;
    const titles = [item.title ?? '', ...Object.values(item.titleTranslate ?? {}).flat()];
    for (const title of titles) {
      const normalized = normalizeTitle(title);
      if (!normalized) continue;
      const matches = index.get(normalized) ?? [];
      matches.push(item);
      index.set(normalized, matches);
    }
  }
  return index;
}

function findBangumiDataItem(
  titles: string[],
  titleIndex: Map<string, BangumiDataItem[]>,
  seasonKey: string
): BangumiDataItem | undefined {
  for (const title of titles) {
    const matches = titleIndex.get(normalizeTitle(title));
    if (!matches?.length) continue;
    return matches.find((item) => seasonKeyForBegin(item.begin) === seasonKey) ?? matches[0];
  }
  return undefined;
}

function seasonKeyForBegin(begin?: string): string {
  const date = new Date(begin ?? '');
  return Number.isNaN(date.getTime()) ? '' : seasonKeyForDate(date);
}

function bangumiSubjectId(item?: BangumiDataItem): number | null {
  const subjectId = Number(item?.sites?.find((site) => site.site === 'bangumi')?.id);
  return Number.isInteger(subjectId) && subjectId > 0 ? subjectId : null;
}

export function normalizeTitle(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function normalizeYucTime(hour: number, minute: number): { airTime: string; dayOffset: number } {
  // Yuc already uses China time; only normalize its 24+ hour notation.
  return {
    airTime: `${String(hour % 24).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    dayOffset: Math.floor(hour / 24)
  };
}

function bangumiDataSchedule(item: BangumiDataItem, sourceWeekday: number): { airTime: string; dayOffset: number } | null {
  const iso = (item.broadcast?.startsWith('R/') ? item.broadcast.slice(2).split('/')[0] : item.broadcast) || item.begin || '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const actualDate = todayInShanghai(date);
  const actualWeekday = new Date(`${actualDate}T00:00:00Z`).getUTCDay() || 7;
  const offset = (actualWeekday - sourceWeekday + 7) % 7;
  return {
    airTime: extractShanghaiTime(date.toISOString()),
    dayOffset: offset === 6 ? -1 : offset
  };
}

function yucPremiereDate(
  broadcastText: string,
  begin: string,
  seasonKey: string,
  sourceWeekday: number,
  dayOffset: number
): string {
  const explicitDate = extractYucDate(broadcastText, seasonKey);
  const beginDate = new Date(begin);
  const fallback = Number.isNaN(beginDate.getTime())
    ? firstDateOfSeason(seasonKey)
    : shiftAirDate(todayInShanghai(beginDate), -dayOffset);
  const sourceDate = alignDateToWeekday(explicitDate || fallback, sourceWeekday);
  return shiftAirDate(sourceDate, dayOffset);
}

function extractYucDate(value: string, seasonKey: string): string {
  const matches = [...value.matchAll(/(\d{1,2})\/(\d{1,2})/g)];
  const match = matches.find((candidate, index) => {
    const end = matches[index + 1]?.index ?? value.length;
    return !value.slice(candidate.index, end).includes('先行');
  }) ?? matches.at(-1);
  if (!match) return '';
  const [, seasonYear, quarter] = seasonKey.match(/^(\d{4})Q([1-4])$/) ?? [];
  const month = Number(match[1]);
  let year = Number(seasonYear);
  if (quarter === '1' && month >= 10) year -= 1;
  if (quarter === '4' && month <= 2) year += 1;
  const date = `${year}-${String(month).padStart(2, '0')}-${String(Number(match[2])).padStart(2, '0')}`;
  return isValidDate(date) ? date : '';
}

function alignDateToWeekday(date: string, weekday: number): string {
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return date;
  const currentWeekday = parsed.getUTCDay() || 7;
  return shiftAirDate(date, (weekday - currentWeekday + 7) % 7);
}

function seasonSchedules(catalog: SeasonCatalog): Map<number, BroadcastSchedule> {
  return new Map([...catalog.entries].map(([subjectId, entry]) => [subjectId, {
    airDate: entry.normalPremiereDate,
    airTime: entry.airTime,
    dayOffset: entry.dayOffset,
    source: entry.scheduleSource ?? 'Yuc Wiki'
  }]));
}

function chooseBroadcastLine(text: string): string {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  return (
    lines.find((line) => /第\d+话以后/.test(line) && !line.includes('先行')) ??
    lines.find((line) => /\d{4}年\d{1,2}月\d{1,2}日星期.\d{1,2}:\d{2}/.test(line) && !line.includes('先行')) ??
    lines.find((line) => /\d{4}年\d{1,2}月\d{1,2}日星期.\d{1,2}:\d{2}/.test(line)) ??
    ''
  );
}

function extractIndexShanghaiSchedule(line: string): BroadcastSchedule | null {
  const match = line.match(/(\d{4})年(\d{1,2})月(\d{1,2})日星期.(\d{1,2}):(\d{2})/);
  if (!match) return null;
  const hour = Number(match[4]);
  const dayOffset = hour >= 24 ? 1 : 0;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + dayOffset));
  const shanghaiHour = (hour + 23) % 24;
  return {
    airDate: date.toISOString().slice(0, 10),
    airTime: `${String(shanghaiHour).padStart(2, '0')}:${match[5]}`,
    dayOffset,
    source: 'Bangumi Index'
  };
}

function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}
