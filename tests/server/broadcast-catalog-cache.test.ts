import { describe, expect, it } from 'vitest';
import { readBroadcastCatalogSnapshot, serializeBroadcastCatalog } from '../../src/server/broadcast-catalog-cache.js';
import { buildSeasonWindow } from '../../src/server/season-window.js';
import type { BroadcastCatalog, SeasonEntry } from '../../src/server/types.js';

function catalog(): BroadcastCatalog {
  const entry = (subjectId: number, seasonKey: string): SeasonEntry => ({ subjectId, seasonKey, seasonKind: 'new', normalPremiereDate: seasonKey === '2026Q3' ? '2026-07-01' : '2026-04-01', airTime: '22:00', dayOffset: 0 });
  return { schedules: new Map([[1, { airDate: '2026-07-01', airTime: '22:00', dayOffset: 0 }]]),
    seasonWindow: buildSeasonWindow('2026-07-02',
      { seasonKey: '2026Q3', available: true, entries: new Map([[1, entry(1, '2026Q3')]]) },
      { seasonKey: '2026Q2', available: true, entries: new Map([[2, entry(2, '2026Q2')]]) }) };
}

describe('persisted broadcast catalog', () => {
  it('restores same-season schedules and recalculates overlap for the current day', () => {
    const raw = serializeBroadcastCatalog(catalog());
    const restored = readBroadcastCatalogSnapshot(raw, '2026-07-19');
    expect(restored?.schedules.get(1)?.airTime).toBe('22:00');
    expect(restored?.seasonWindow.activeSubjectIds).toEqual(new Set([1]));
    expect(readBroadcastCatalogSnapshot(raw, '2026-07-03')?.seasonWindow.activeSubjectIds).toEqual(new Set([1, 2]));
  });

  it('does not apply a previous-quarter catalog to a new season', () => {
    expect(readBroadcastCatalogSnapshot(serializeBroadcastCatalog(catalog()), '2026-10-01')).toBeNull();
  });

  it('allows an early new-season snapshot only after its actual premiere anchor', () => {
    const early = catalog();
    early.seasonWindow.entries.get(1)!.normalPremiereDate = '2026-06-27';
    const raw = serializeBroadcastCatalog(early);
    expect(readBroadcastCatalogSnapshot(raw, '2026-06-28')?.seasonWindow.currentSeasonKey).toBe('2026Q3');
    expect(readBroadcastCatalogSnapshot(raw, '2026-06-26')).toBeNull();
  });

  it.each([null, '', '{', '{}', '{"seasonKey":"2026Q3","entries":[],"schedules":[]}', '{"entries":[[1,{}]]}'])('ignores missing or invalid optional cache: %s', (raw) => {
    expect(readBroadcastCatalogSnapshot(raw, '2026-07-19')).toBeNull();
  });
});
