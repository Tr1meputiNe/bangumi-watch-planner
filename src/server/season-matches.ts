import { createHash } from 'node:crypto';
import { z } from 'zod';
import { normalizeTitle } from './broadcast-schedule.js';
import { premiereDate } from './premiere.js';
import type {
  BangumiClient, SeasonMatchInput, SeasonPreview, SyncRepository,
  UpcomingSeasonCandidate, UpcomingSeasonCatalog, UpcomingSeasonData, UpcomingSeasonItem
} from './types.js';

const subjectId = z.number().int().positive();
const matchKey = z.string().regex(/^[a-f0-9]{64}$/);
const savedMatches = z.record(matchKey, subjectId);
export const seasonMatchInput = z.object({
  seasonKey: z.string().regex(/^\d{4}Q[1-4]$/),
  matchKey,
  subjectId: subjectId.nullable(),
  previousSubjectId: subjectId.nullable()
}).strict().refine(value => value.subjectId !== value.previousSubjectId);

type MatchInfo = Pick<UpcomingSeasonItem, 'matchKey' | 'manualMatch'>;
type Store = Pick<SyncRepository, 'getSetting' | 'setSetting'>;

// Yuc may change the cover, time or native title when a preview moves to
// the quarterly page. Its displayed title is already unique in that catalog.
function keyFor(entry: SeasonPreview) {
  const title = entry.nameCn || entry.name;
  return createHash('sha256').update(entry.seasonKey + '/' + (normalizeTitle(title) || title)).digest('hex');
}

function conflict(message = '这张新番卡片已变更，请刷新后重试。') {
  return Object.assign(new Error(message), { statusCode: 409 });
}

const setting = (season: string) => 'season_matches_v1_' + season;
const dateKey = (id: number) => 'season_premiere_v1_' + id;

async function read(repository: Store, season: string) {
  return savedMatches.parse(JSON.parse(await repository.getSetting(setting(season)) ?? '{}'));
}

// Keep ID-only bindings readable. Premiere metadata can change after confirmation.
async function cachedDate(repository: Store, id: number) {
  const raw = await repository.getSetting(dateKey(id));
  if (raw) {
    try {
      const value = JSON.parse(raw);
      if (Number.isFinite(value?.expires)) return { date: premiereDate(value.date), expires: Number(value.expires) };
    } catch { /* Ignore malformed optional metadata. */ }
  }
  return { date: '', expires: 0 };
}

export async function readConfirmedPremieres(repository: Store, seasons: string[]) {
  const matches = new Map<number, { seasonKey: string; date: string }>();
  for (const seasonKey of seasons) {
    let saved;
    try { saved = await read(repository, seasonKey); }
    catch (error) {
      if (error instanceof SyntaxError || error instanceof z.ZodError) continue;
      throw error;
    }
    for (const id of Object.values(saved)) {
      // Callers pass the current season first. A later appearance cannot postpone the premiere.
      if (matches.has(id)) continue;
      matches.set(id, { seasonKey, date: (await cachedDate(repository, id)).date });
    }
  }
  return matches;
}

export function createSeasonMatches(repository: Store, client: BangumiClient, clock: () => Date = () => new Date()) {
  async function apply(catalog: UpcomingSeasonCatalog) {
    const saved = await read(repository, catalog.seasonKey);
    // Copy rather than mutate the shared, cached Yuc results.
    const entries = new Map<number, UpcomingSeasonCandidate & MatchInfo>();
    const previews: Array<SeasonPreview & MatchInfo> = [];
    const cards: (UpcomingSeasonCandidate | SeasonPreview)[] = [...catalog.entries.values(), ...(catalog.previews ?? [])];
    for (const entry of cards) {
      const key = keyFor(entry);
      const id = saved[key];
      const owner = catalog.entries.get(id);
      if (id && (!owner || keyFor(owner) === key)) {
        // Only Yuc fields belong to the card when the inferred ID differs.
        const source = 'subjectId' in entry && entry.subjectId !== id ? catalog.sourceCards?.get(entry.subjectId) : null;
        entries.set(id, { ...(source ?? entry), subjectId: id, matchKey: key, manualMatch: true });
      } else if ('subjectId' in entry) {
        entries.set(entry.subjectId, entry);
      } else {
        previews.push({ ...entry, matchKey: key });
      }
    }
    return { entries, previews };
  }

  async function lookup(id: number) {
    if (!client.getAnimeSubject) throw Object.assign(new Error('当前无法核对 Bangumi 条目。'), { statusCode: 503, expose: true });
    const anime = await client.getAnimeSubject(id);
    if (anime.id !== id) throw conflict('Bangumi 条目编号不一致，请重新搜索。');
    return anime;
  }

  const refreshing = new Map<number, Promise<string>>();

  async function rememberDate(id: number, date: string, ttl = 6 * 60 * 60_000) {
    const expires = clock().getTime() + ttl;
    await repository.setSetting(dateKey(id), JSON.stringify({ date, expires }));
    return date;
  }

  async function fillDate(id: number, stale = false) {
    const cached = await cachedDate(repository, id);
    if (stale || !client.getAnimeSubject || cached.expires > clock().getTime()) return { date: cached.date, pending: false };
    // The season view polls while matching, so limit concurrent lookups and
    // return the last known date promptly if Bangumi is slow.
    let work = refreshing.get(id);
    if (!work) {
      if (refreshing.size >= 2) return { date: cached.date, pending: true };
      work = lookup(id).then(
        anime => rememberDate(id, premiereDate(anime.airDate)),
        () => rememberDate(id, cached.date, 60_000)
      ).finally(() => refreshing.delete(id));
      refreshing.set(id, work);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const date = await Promise.race([work, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 750); })]);
      return { date: date ?? cached.date, pending: date === null };
    } finally { clearTimeout(timer); }
  }

  let writing = Promise.resolve();
  function save(input: SeasonMatchInput, load: () => Promise<{ page: UpcomingSeasonData; catalog?: UpcomingSeasonCatalog }>) {
    // Serialize read/modify/write across tabs. The previous id is the card
    // the user actually saw, so a late edit cannot overwrite a newer one.
    const result = writing.then(async () => {
      const { seasonKey, matchKey: key, subjectId: id, previousSubjectId } = input;
      const { page, catalog } = await load();
      const rows = page.items.filter(row => row.matchKey === key);
      if (catalog?.seasonKey !== seasonKey || page.seasonKey !== seasonKey || !page.available || page.stale ||
        rows.length !== 1 || rows[0].seasonKey !== seasonKey ||
        rows[0].id !== previousSubjectId || (previousSubjectId !== null && !rows[0].manualMatch)) throw conflict();
      const saved = await read(repository, seasonKey);
      if (id === null) {
        delete saved[key];
      } else {
        const owner = catalog.entries.get(id);
        if ((owner && keyFor(owner) !== key) || page.items.some(row => row.id === id)) {
          throw conflict('这部动画已经匹配本季的另一张卡片。');
        }
        const anime = await lookup(id);
        await rememberDate(id, premiereDate(anime.airDate));
        // A renamed Yuc card has a new key. Only an explicit selection can
        // reclaim its ID, and only when no current card owns that ID.
        for (const [priorKey, assigned] of Object.entries(saved)) {
          if (assigned === id) delete saved[priorKey];
        }
        saved[key] = id;
      }
      await repository.setSetting(setting(seasonKey), JSON.stringify(saved));
    });
    writing = result.catch(() => undefined);
    return result;
  }

  return { apply, lookup, save, fillDate };
}
