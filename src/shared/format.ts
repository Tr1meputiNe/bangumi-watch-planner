export const weekdayLabels = ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日'];

export function displaySubjectName(name: string, nameCn: string): string {
  return nameCn || name;
}

export function seasonLabel(seasonKey: string): string {
  const [, year, quarter] = seasonKey.match(/^(\d{4})Q([1-4])$/) ?? [];
  if (!year || !quarter) return '下季度';
  return `${year} ${['冬', '春', '夏', '秋'][Number(quarter) - 1]}季`;
}

export function premiereLabel(item: { airDate?: string | null; airTime?: string; premiereSeason?: string; airYear?: number | null }): string {
  const date = item.airDate || (item.premiereSeason && seasonLabel(item.premiereSeason)) || item.airYear;
  if (!date) return '';
  return item.airTime ? `${date} ${item.airTime}` : String(date);
}

export function displayEpisodeTitle(name: string, nameCn: string, sort: number): string {
  const title = nameCn || name;
  return title || `第 ${sort} 集`;
}

export function episodeProgress(episode: { ep: number | null; sort: number }): number {
  return Number(episode.ep && episode.ep > 0 ? episode.ep : episode.sort);
}

export function formatDateTime(value: string | null): string {
  if (!value) return '尚未同步';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('zh-CN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Shanghai'
  }).format(date);
}
