import { z } from 'zod';
import { readJson } from './mikan.js';

export const bindingSchema = z.object({
  url: z.string().trim().min(1).max(512),
  enabled: z.boolean(),
  backfill: z.boolean().optional(),
  preferMkv: z.boolean().optional(),
  include: z.string().max(160).trim(),
  exclude: z.string().max(160).trim(),
  resolution: z.enum(['best', '1080p', '2160p']).optional(),
  language: z.enum(['chs', 'cht', 'dual', 'any']).optional(),
  group: z.string().trim().max(160).optional(),
  waitMinutes: z.number().int().min(0).max(1440).optional()
});

export type Binding = z.infer<typeof bindingSchema>;
export type Article = {
  id: string; title: string; date: string; torrentURL?: string; group?: string; publishedAt?: string;
};

// Match explicit single-episode forms only. Reject batches and specials before
// considering any number, even if e.g. an additional [02] appears elsewhere.
export function episodeNumber(input: string): number | null {
  const title = input.normalize('NFKC');
  if (/合集|全集|预告|預告|先行|特典|特别篇|特別篇|\b(?:PV|Trailer|OVA|OAD|SP|REPACK|PROPER|BATCH|NCOP|NCED)\b/iu.test(title)
    || /(?:^|[^0-9])\d{1,3}(?:v\d+)?\s*[-~至+&、]\s*\d{1,3}(?!\d)/u.test(title)) return null;
  const combined = new Set<number>();
  for (const value of title.matchAll(/\bs\d{1,2}e(\d{1,3})(?:v\d+)?\b|第\s*(\d{1,3})\s*[话話集]|\[\s*(\d{1,3})(?:v\d+)?(?:\s+END)?\s*\]|(?:^|\s)-\s*(\d{1,3})(?:v\d+)?(?=\s|\[|\(|$)/giu)) {
    const episode = Number(value[1] ?? value[2] ?? value[3] ?? value[4]);
    if (episode > 0) combined.add(episode);
  }
  return combined.size === 1 ? [...combined][0] : null;
}

// A group name or a Chinese audio track alone does not promise Chinese subtitles.
// A negative declaration takes precedence over any language tags in the title.
export function hasChineseSubtitles(input: string): boolean {
  const title = input.normalize('NFKC').replaceAll('_', ' ')
    .replace(/[[【(][^\]】)]*?字幕[组組][^\]】)]*[\]】)]/gu, ' ')
    .replace(/(?:中文|[简簡繁][体體])?字幕[组組]/gu, ' ');
  const noSubs = /(?:[无無]|不[含带帶附]|[没沒]有)\s*(?:中[文]?|[简簡繁][体體中繁]?|双语|雙語|[内內][封嵌])?\s*(?:字幕|字)|生肉/u;
  if (noSubs.test(title) || /\b(?:no[ .-]?(?:chinese[ .-]?)?sub(?:s|titles?)?|unsubbed|subless)\b/iu.test(title)
    || /字幕\s*(?:另|需要?自行|请自行|請自行|未附)/u.test(title)) return false;
  const tags = title.replace(/(?:[简簡繁][体體]|中日|日中|chs|cht|zh-han[st])\s*(?:双语|雙語)?\s*(?:配音|音[轨軌]|[语語]音|audio|dub)/giu, ' ');
  return /(?:[简簡繁][体體中日]|[简簡]繁|繁[简簡]|中字)(?=$|[^\p{Script=Han}]|[内內外双雙字幕中])/u.test(tags)
    || /(?:中文|[简簡繁])(?:[内內][嵌封]|外[挂掛]|字幕)|(?:中日|日中)(?:[双雙][语語字]|字幕)/u.test(tags)
    || /\b(?:chs|cht|zh[ -]?han[st]|gb2312|big5|sc[ /+&-]+tc|chinese +sub(?:s|titles?)?)\b/i.test(tags)
    || /[[【(]gb[\]】)]/iu.test(tags);
}

export function matchesTitle(title: string, binding: Binding): boolean {
  const lower = title.toLowerCase();
  const keywords = (s: string) => s.toLowerCase().split(/\s+/).filter(Boolean);
  return keywords(binding.include).every((word) => lower.includes(word))
    && !keywords(binding.exclude).some((word) => lower.includes(word));
}

export type Release = { article: Article; date: number };
function rank({ article, date }: Release, binding: Binding) {
  const title = article.title.normalize('NFKC').toLowerCase();
  const height = /2160p|3840\s*[x×]\s*2160|\b4k\b/.test(title) ? 2160
    : /1080p|1920\s*[x×]\s*1080/.test(title) ? 1080
      : /720p|1280\s*[x×]\s*720/.test(title) ? 720 : 0;
  const groupName = article.group || title.match(/^\s*[[【]([^\]】]+)[\]】]/u)?.[1] || '';
  const group = !binding.group || groupName.trim().normalize('NFKC').toLowerCase() === binding.group.normalize('NFKC').toLowerCase();
  const language = !binding.language || binding.language === 'any' || ({
    chs: /[简簡]|\b(?:chs|gb|gb2312|zh-hans|sc[ /+&-]+tc)\b/i,
    cht: /繁|\b(?:cht|big5|zh-hant|sc[ /+&-]+tc)\b/i,
    dual: /双语|雙語|中日|日中|双字|雙字|\bdual\b/i
  })[binding.language].test(title.replaceAll('_', ' '));
  // Existing subscriptions without a preference keep first-qualified behavior.
  const resolution = !binding.resolution ||
    (binding.resolution === 'best' ? height >= 1080 : binding.resolution === height + 'p');
  const upscaled = binding.resolution === 'best' && /\bai[ ._-]*(?:2160p|4k|upscal)|upscal(?:e|ed|ing)|超分|人工智能放大/i.test(title);
  const preferred = group && language && resolution && !upscaled;
  const webDl = binding.resolution === 'best' && /\bweb[ ._-]?dl\b/i.test(title);
  return { article, date, preferred, group, language, resolution, upscaled, webDl, height: binding.resolution ? height : 0 };
}

type Ranked = ReturnType<typeof rank>;

function compareQuality(a: Ranked, b: Ranked) {
  return Number(b.preferred) - Number(a.preferred)
    || Number(b.resolution) - Number(a.resolution) || Number(a.upscaled) - Number(b.upscaled) || b.height - a.height
    || Number(b.group) - Number(a.group) || Number(b.language) - Number(a.language);
}

export async function chooseRelease(candidates: Release[], binding: Binding, now: number, hasMkv?: (url: string) => Promise<boolean>) {
  const ranked = candidates.filter(({ article }) => hasChineseSubtitles(article.title))
    .map((candidate) => rank(candidate, binding));
  const first = Math.min(...ranked.map(({ date }) => date));
  ranked.sort((a, b) => compareQuality(a, b) || Number(b.webDl) - Number(a.webDl) || a.date - b.date);
  const winner = ranked[0];
  if (!winner || (!winner.preferred && now - first < (binding.waitMinutes ?? 0) * 60_000)) return;
  if (binding.preferMkv && ranked.length > 1 && !compareQuality(winner, ranked[1])) {
    // Only probe close contenders. Failed lookups never block the normal fallback.
    let probes = 0;
    for (const candidate of ranked) {
      if (compareQuality(winner, candidate)) break;
      const { article } = candidate;
      const title = article.title.normalize('NFKC');
      if (/\bmkv\b|matroska/i.test(title)) return article;
      if (hasMkv && article.torrentURL && !/\bmp4\b/i.test(title) && probes < 3) {
        probes++;
        if (await hasMkv(article.torrentURL).catch(() => false)) return article;
      }
    }
  }
  return winner.article;
}

// Look only at bencoded name/path components, never at arbitrary bytes in pieces.
export function containsMkvFile(data: Buffer): boolean {
  const text = data.toString('latin1');
  const keys = /(?:4:name|10:name\.utf-8|4:pathl|10:path\.utf-8l|6:pieces)/g;
  const length = /(\d{1,7}):/y;
  for (let field; (field = keys.exec(text));) {
    if (field[0] === '6:pieces') break;
    const path = field[0].endsWith('l');
    do {
      length.lastIndex = keys.lastIndex;
      const match = length.exec(text);
      if (!match) break;
      keys.lastIndex = length.lastIndex + Number(match[1]);
      if (keys.lastIndex > text.length) return false;
      if ((!path || text[keys.lastIndex] === 'e') && /\.mkv$/i.test(text.slice(length.lastIndex, keys.lastIndex))) return true;
    } while (path);
  }
  return false;
}

const episodeMetadata = z.object({
  bangumiId: z.number().int(), hash: z.string().regex(/^[a-f0-9]{40}$/i),
  subtitleGroupName: z.string().max(160).nullish(), publishedAt: z.string().max(64)
});

// RSS GUIDs are titles, not stable group identifiers. Join by hash on this
// subject only. Never take a download link from public API metadata.
export async function withMetadata(send: typeof fetch, feed: string, articles: Article[]): Promise<Article[]> {
  const id = new URL(feed).searchParams.get('bangumiId');
  if (!id || !/^[1-9]\d{0,7}$/.test(id)) return articles;
  const response = await readJson(send, '/' + id + '/episodes');
  const rows = z.object({ items: z.array(z.unknown()).max(500) }).parse(response);
  const metadata = new Map<string, z.infer<typeof episodeMetadata>>();
  for (const row of rows.items) {
    const item = episodeMetadata.safeParse(row);
    if (item.success && item.data.bangumiId === Number(id)) metadata.set(item.data.hash.toLowerCase(), item.data);
  }
  return articles.map((article) => {
    const hash = article.torrentURL?.match(/\/([a-f0-9]{40})\.torrent$/i)?.[1];
    const data = hash && metadata.get(hash.toLowerCase());
    if (!data) return article;
    // The v1 timestamp without an offset is UTC, unlike the RSS extension.
    const publishedAt = /(?:Z|[+-]\d\d:\d\d)$/i.test(data.publishedAt) ? data.publishedAt : data.publishedAt + 'Z';
    if (!Number.isFinite(Date.parse(publishedAt))) return article;
    return { ...article, group: data.subtitleGroupName ?? undefined, publishedAt };
  });
}
