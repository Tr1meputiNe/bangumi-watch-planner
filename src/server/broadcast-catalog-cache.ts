import { z } from 'zod';
import { buildSeasonWindow, nextSeasonKey, seasonKeyForDate } from './season-window.js';
import type { BroadcastCatalog } from './types.js';

export const BROADCAST_CATALOG_SETTING = 'broadcast_catalog_snapshot_v1';

const source = z.enum(['Yuc Wiki', 'Bangumi Data', 'Bangumi Index', 'Bangumi', '本地修正']);
const seasonKey = z.string().regex(/^\d{4}Q[1-4]$/);
const id = z.number().int().positive();
const snapshotSchema = z.object({
  seasonKey,
  previousSeasonKey: seasonKey,
  schedules: z.array(z.tuple([id, z.object({
    airDate: z.string(), airTime: z.string(), dayOffset: z.number().int(), source: source.optional()
  })])),
  entries: z.array(z.tuple([id, z.object({
    subjectId: id, seasonKey, seasonKind: z.enum(['new', 'continuing']),
    normalPremiereDate: z.string(), airTime: z.string(), dayOffset: z.number().int(),
    scheduleSource: source.optional()
  })]))
});

export function serializeBroadcastCatalog(catalog: BroadcastCatalog): string {
  return JSON.stringify({
    seasonKey: catalog.seasonWindow.currentSeasonKey,
    previousSeasonKey: catalog.seasonWindow.previousSeasonKey,
    schedules: [...catalog.schedules],
    entries: [...catalog.seasonWindow.entries]
  });
}

export function readBroadcastCatalogSnapshot(raw: string | null, today: string): BroadcastCatalog | null {
  try {
    const parsed = snapshotSchema.safeParse(JSON.parse(raw ?? 'null'));
    if (!parsed.success) return null;
    const saved = parsed.data;
    const calendarSeason = seasonKeyForDate(new Date(`${today}T12:00:00+08:00`));
    if (saved.seasonKey !== calendarSeason && saved.seasonKey !== nextSeasonKey(calendarSeason)) return null;
    if (!saved.entries.length || saved.entries.some(([key, entry]) => key !== entry.subjectId)) return null;
    const current = new Map(saved.entries.filter(([, entry]) => entry.seasonKey === saved.seasonKey));
    const previous = new Map(saved.entries.filter(([, entry]) => entry.seasonKey === saved.previousSeasonKey));
    // Recompute the overlap for today; a cached first-week window must not keep old shows active forever.
    const seasonWindow = buildSeasonWindow(today,
      { seasonKey: saved.seasonKey, entries: current, available: true },
      { seasonKey: saved.previousSeasonKey, entries: previous, available: true });
    if (saved.seasonKey !== calendarSeason && seasonWindow.anchorDate > today) return null;
    return {
      schedules: new Map(saved.schedules),
      seasonWindow
    };
  } catch {
    return null;
  }
}
