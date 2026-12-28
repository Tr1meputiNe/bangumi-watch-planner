import { z } from 'zod';
import { isValidDate } from '../shared/date.js';
import { earliestPremiereDate, nextSeasonKey, seasonKeyForDate } from './season-window.js';
import type { SubjectRow, SyncRepository } from './types.js';

export type MikanCandidate = {
  id: number;
  title: string;
  url: string;
  verified: boolean;
  groups: string[];
  season: string;
};
export type MikanResult = { candidates: MikanCandidate[] };

const endpoint = 'https://mikanani.me/api/v1/bangumi';
const maxBytes = 1024 * 1024;
const series = z.object({
  id: z.number().int().positive().max(99_999_999),
  title: z.string().trim().min(1).max(400),
  titleOriginal: z.string().max(400).nullish()
});
const catalog = z.object({ items: z.array(z.unknown()).max(500), hasMore: z.boolean().optional() });
const detail = series.extend({
  bangumiUrl: z.string().max(512).nullish(),
  subtitleGroups: z.array(z.object({ name: z.string().trim().max(160) })).max(512).nullish()
});

function unavailable() {
  return Object.assign(new Error('蜜柑目录暂时不可用，仍可手动指定单番链接。'), { statusCode: 503, expose: true });
}

export async function readJson(send: typeof fetch, suffix: string): Promise<unknown> {
  if (!/^\/[1-9]\d{0,7}(?:\/episodes)?$/.test(suffix) && !suffix.startsWith('?year=')) throw unavailable();
  const data = await readMikanData(send, endpoint + suffix, 'application/json', maxBytes, 5000);
  return JSON.parse(data.toString('utf8'));
}

export async function readMikanData(send: typeof fetch, url: string, accept: string, limit: number, timeout: number) {
  const response = await send(url, {
    credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(timeout), headers: { accept }
  });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw unavailable();
  }
  const reader = response.body.getReader();
  let bytes = 0;
  const chunks = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > limit) {
      await reader.cancel();
      throw unavailable();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

function normalize(title: string) {
  // Keep the season numbers and words intact. Similar titles can be different adaptations.
  return title.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s]/gu, '');
}

function lookupSeasons({ airDate, seasonKey, plannerMode }: SubjectRow): string[] {
  const premiere = airDate && isValidDate(airDate) ? seasonKeyForDate(new Date(`${airDate}T12:00:00+08:00`)) : null;
  const scheduled = seasonKey && /^([0-9]{4})Q[1-4]$/.test(seasonKey) ? seasonKey : null;
  const seasons = new Set<string>();
  if (premiere) seasons.add(premiere);
  if (scheduled) seasons.add(scheduled);
  // Older manually started titles may have lost their reservation when it left the queue.
  if (!scheduled && premiere && airDate && plannerMode === 'seasonal') {
    const next = nextSeasonKey(premiere);
    if (airDate >= earliestPremiereDate(next)) seasons.add(next);
  }
  return [...seasons];
}

export function createMikanLookup(
  repository: Pick<SyncRepository, 'getSubject'>, send: typeof fetch = fetch, clock = Date.now
): (subjectId: number) => Promise<MikanResult> {
  const cache = new Map<string, { expires: number; value: unknown }>();
  const pending = new Map<string, Promise<unknown>>();

  async function read<T>(key: string, schema: z.ZodType<T>): Promise<T> {
    const hit = cache.get(key);
    if (hit && hit.expires > clock()) return hit.value as T;
    const running = pending.get(key);
    if (running) return running as Promise<T>;
    if (pending.size >= 8) throw unavailable();
    const task = readJson(send, key).then((value) => {
      const result = schema.parse(value);
      cache.delete(key);
      if (cache.size >= 48) cache.delete(cache.keys().next().value!);
      cache.set(key, { expires: clock() + 30 * 60_000, value: result });
      return result;
    }).finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  }

  return async (subjectId) => {
    const subject = await repository.getSubject(subjectId);
    if (!subject) throw Object.assign(new Error('找不到这部作品。'), { statusCode: 404 });
    const titles = new Set([subject.nameCn, subject.name].map(normalize).filter(Boolean));
    if (!titles.size) return { candidates: [] };
    const matchesTitle = (item: z.infer<typeof series>) =>
      titles.has(normalize(item.title)) || titles.has(normalize(item.titleOriginal ?? ''));

    let incomplete = false;
    const catalogs = await Promise.all(lookupSeasons(subject).map(async key => {
      const year = key.slice(0, 4);
      const season = '冬春夏秋'[Number(key[5]) - 1];
      const query = '?' + new URLSearchParams({ year, season });
      const ids = new Set<number>();
      try {
        for (let page = 1; page <= 2; page++) {
          const list = await read(page === 1 ? query : query + '&page=2', catalog);
          for (const item of list.items) {
            const parsed = series.safeParse(item);
            if (parsed.success && matchesTitle(parsed.data)) ids.add(parsed.data.id);
          }
          if (!list.hasMore) break;
          if (page === 2) incomplete = true;
        }
      } catch {
        incomplete = true;
      }
      return { ids, label: year + season };
    }));

    // Bound detail requests per season so a crowded premiere catalog cannot hide the scheduled one.
    const unique = new Map<number, string>();
    for (const { ids, label } of catalogs) {
      let added = 0;
      for (const id of ids) {
        if (unique.has(id)) continue;
        if (added === 3) { incomplete = true; break; }
        unique.set(id, label);
        added++;
      }
    }

    const results = await Promise.allSettled([...unique].map(async ([id, season]): Promise<MikanCandidate | null> => {
      const info = await read('/' + id, detail);
      if (info.id !== id || !matchesTitle(info)) return null;
      const raw = info.bangumiUrl?.trim();
      const linked = /^https?:\/\/(?:bgm\.tv|bangumi\.tv|chii\.in)\/subject\/([1-9]\d*)\/?$/i.exec(raw ?? '');
      if (raw && (!linked || Number(linked[1]) !== subjectId)) return null;
      return {
        id, title: info.title, season, verified: Boolean(linked),
        url: 'https://mikanani.me/Home/Bangumi/' + id,
        groups: [...new Set(info.subtitleGroups?.map(({ name }) => name).filter(Boolean))].slice(0, 48)
      };
    }));
    const candidates: MikanCandidate[] = [];
    for (const result of results) {
      if (result.status === 'rejected') incomplete = true;
      else if (result.value) candidates.push(result.value);
    }
    if (!candidates.length && incomplete) throw unavailable();
    return { candidates };
  };
}
