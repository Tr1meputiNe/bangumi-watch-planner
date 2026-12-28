import { isValidAirTime, isValidDate } from '../shared/date.js';
import type { BroadcastSchedule } from './types.js';

// Keep the precision Bangumi supplied. A month or year is not its first day.
export function premiereDate(value: unknown): string {
  if (typeof value !== 'string') return '';
  const text = value.trim().replace(/^(\d{4})年(?:(\d{1,2})月(?:(\d{1,2})日)?)?$/,
    (_, year, month, day) => [year, month, day].filter(Boolean).join('-'));
  const match = /^([1-9]\d{3})(?:-(\d{1,2})(?:-(\d{1,2}))?)?$/.exec(text);
  if (!match) return '';
  const [, year, month, day] = match;
  if (!Number(month)) return Number(day) ? '' : year;
  if (Number(month) > 12) return '';
  const period = year + '-' + month.padStart(2, '0');
  if (!Number(day)) return period;
  const date = period + '-' + day.padStart(2, '0');
  return isValidDate(date) ? date : '';
}

export function bangumiPremiere(subject: { date?: unknown; air_date?: unknown; infobox?: unknown }): string {
  let date = premiereDate(subject.date);
  const alternate = premiereDate(subject.air_date);
  if (alternate.startsWith(date)) date = alternate;
  if (date.length === 10 || !Array.isArray(subject.infobox)) return date;
  for (const entry of subject.infobox) {
    if (!['放送开始', '播放开始', '上映年度', '上映日期', '发售日'].includes(entry?.key)) continue;
    const candidate = premiereDate(entry.value);
    if (candidate.startsWith(date) && candidate.length > date.length) date = candidate;
  }
  return date;
}

// A stale collection summary must not hide a future date in search or vice versa.
// Compare announced periods at their actual precision, without guessing a day.
export function bestPremiere(today: string, ...values: unknown[]): string {
  let best = '';
  for (const value of values) {
    const date = premiereDate(value);
    if (!date) continue;
    const future = date > today;
    if (future && best <= today) best = date;
    else if (future === (best > today) && date.length > best.length) best = date;
  }
  return best;
}

export function premiereTime(date: string, clock: string | undefined, schedule?: BroadcastSchedule): string {
  if (clock && isValidAirTime(clock)) return clock;
  if (!schedule || !isValidAirTime(schedule.airTime)) return '';
  return !schedule.airDate || schedule.airDate === date ? schedule.airTime : '';
}

export function premiereCheckAt(date: string, time: string): number {
  if (!date) return Infinity;
  // Partial dates only schedule a refresh at the start of the announced
  // period. They never establish that an episode has aired.
  const day = date.length === 4 ? date + '-01-01' : date.length === 7 ? date + '-01' : date;
  return Date.parse(day + 'T' + (time || '00:00') + ':00+08:00');
}
