export function todayInShanghai(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(now);
}

export function weekdayFromDate(dateString: string): number | null {
  const date = parseAirDate(dateString);
  return date ? date.getUTCDay() || 7 : null;
}

export function weekdayOnOrAfter(date: string, weekday: number): string {
  const from = weekdayFromDate(date);
  return from === null ? date : shiftAirDate(date, (weekday - from + 7) % 7);
}

// Choose the closest occurrence across the week boundary, e.g. Sunday → Monday is +1.
export function nearestWeekdayShift(from: number, to: number): number {
  const forward = (to - from + 7) % 7;
  return forward > 3 ? forward - 7 : forward;
}

function parseAirDate(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value ? date : null;
}

export function isValidDate(value: string): boolean {
  return parseAirDate(value) !== null;
}

export function isValidAirTime(value: string): boolean {
  return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function shiftAirDate(airDate: string, days: number): string {
  const date = days && parseAirDate(airDate);
  if (!date) return airDate;
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function compareAirTime(a: string, b: string): number {
  if (a && b) return a.localeCompare(b);
  if (a) return -1;
  if (b) return 1;
  return 0;
}
