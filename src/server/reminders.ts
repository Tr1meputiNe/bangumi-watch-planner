import type { BacklogTaskRow, EpisodeRow } from './types.js';
import { compareAirTime, isValidAirTime, isValidDate, todayInShanghai } from '../shared/date.js';

export function buildReminderCandidates(episodes: EpisodeRow[], now: Date | string = new Date()): EpisodeRow[] {
  // A date-only request covers the entire Shanghai day.
  const cutoff = typeof now === 'string' ? new Date(`${now}T23:59:59+08:00`) : now;
  return buildReminderSchedule(episodes, cutoff).pendingEpisodes;
}

export function buildReminderSchedule(episodes: EpisodeRow[], now: Date) {
  let nextReminderAt = Infinity;
  const pendingEpisodes = episodes
    .filter((episode) => {
      if (episode.episodeType !== 0) return false;
      if (episode.collectionType === 2) return false;
      if (episode.dismissedAt) return false;
      if (!isValidDateString(episode.airdate)) return false;
      const { airdate, airTime, snoozedUntil } = episode;
      const snoozed = snoozedUntil && isValidDateString(snoozedUntil) && snoozedUntil > airdate;
      const time = !snoozed && isValidAirTime(airTime) ? airTime : '00:00';
      const due = Date.parse(`${snoozed ? snoozedUntil : airdate}T${time}:00+08:00`);
      if (due <= now.getTime()) return true;
      nextReminderAt = Math.min(nextReminderAt, due);
      return false;
    })
    .sort((a: EpisodeRow, b: EpisodeRow) => {
      const byDate = a.airdate.localeCompare(b.airdate);
      if (byDate !== 0) return byDate;
      const byTime = compareAirTime(a.airTime, b.airTime);
      if (byTime !== 0) return byTime;
      const bySubject = displaySubject(a).localeCompare(displaySubject(b), 'zh-Hans-CN');
      if (bySubject !== 0) return bySubject;
      return a.sort - b.sort;
    });
  return { pendingEpisodes, nextReminderAt };
}

export function isValidDateString(value: string): boolean {
  // Match the original Date.UTC check, which excluded years 0000–0099.
  return isValidDate(value) && !value.startsWith('00');
}

export function shouldNotifyToday(lastNotificationDate: string | null, today = todayInShanghai()): boolean {
  return lastNotificationDate !== today;
}

export function createDailyNotificationSummary(
  seasonalEpisodes: EpisodeRow[],
  legacyBacklogTasks?: BacklogTaskRow[]
): { title: string; body: string } | null;
export function createDailyNotificationSummary(
  seasonalEpisodes: EpisodeRow[]
): { title: string; body: string } | null {
  if (!seasonalEpisodes.length) return null;
  return { title: '今日追番计划', body: `今日新番待看：${formatEpisodes(seasonalEpisodes)}` };
}

function formatEpisodes(episodes: EpisodeRow[]): string {
  const bySubject = new Map<number, EpisodeRow>();
  for (const episode of episodes) {
    if (!bySubject.has(episode.subjectId)) {
      bySubject.set(episode.subjectId, episode);
    }
  }
  const preview = [...bySubject.values()]
    .slice(0, 3)
    .map((episode) => `${displaySubject(episode)} 第 ${episode.ep ?? episode.sort} 集`)
    .join('、');
  const suffix = bySubject.size > 3 ? ` 等 ${bySubject.size} 部` : '';
  return `${preview}${suffix}`;
}

function displaySubject(episode: EpisodeRow): string {
  return episode.subjectNameCn || episode.subjectName;
}
