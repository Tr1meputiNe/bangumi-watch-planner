import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import CoverImage from '../CoverImage.js';
import type { CalendarDay, CalendarSubject } from '../../server/types.js';
import { compareAirTime, isValidAirTime, todayInShanghai, weekdayFromDate } from '../../shared/date.js';
import { displaySubjectName, weekdayLabels } from '../../shared/format.js';
import { deleteBroadcastOverride, saveBroadcastOverride } from '../api.js';
import { MotionValue, motionStyle } from '../motion.js';
import '../secondary-views.css';

export type CalendarViewState = {
  days: CalendarDay[] | null;
  error: string | null;
  loading: boolean;
};

export default function CalendarView({
  state,
  onRetry,
  onError
}: {
  state: CalendarViewState;
  onRetry: () => Promise<void>;
  onError: (message: string) => void;
}) {
  const rawDays = state.days ?? [];
  const todayWeekdayId = weekdayFromDate(todayInShanghai()) ?? -1;
  const days = orderCalendarDaysFromToday(rawDays, todayWeekdayId);
  const today = days.find((day) => day.weekday.id === todayWeekdayId);
  const totalCount = days.reduce((sum, day) => sum + day.items.length, 0);

  return (
    <section className="calendar-panel secondary-page" aria-label="每日放送" aria-busy={state.loading}>
      <header className="calendar-overview">
        <div className="page-title">
          <h1>每日放送</h1>
          <span className="page-count">今日 {today?.items.length ?? 0} 部</span>
        </div>
        <button type="button" className="secondary" onClick={() => void onRetry()} disabled={state.loading}>
          <RefreshCw size={15} aria-hidden="true" />刷新
        </button>
        <p>{formatShanghaiToday()} · 本周 {totalCount} 部</p>
      </header>

      {state.error ? <div className="notice error calendar-notice" role="alert">{state.error}</div> : null}
      {state.loading && days.length === 0 ? <div className="empty" role="status">正在加载每日放送。</div> : null}
      {!state.loading && days.length === 0 && !state.error ? <div className="empty">暂无每日放送数据。</div> : null}

      {days.length > 0 ? (
        <div className="calendar-grid">
          {days.map((day, dayIndex) => (
            <section
              key={day.weekday.id}
              className={day.weekday.id === todayWeekdayId ? 'calendar-day is-today motion-item' : 'calendar-day motion-item'}
              style={motionStyle(dayIndex, `calendar-day-${day.weekday.id}`)}
              aria-label={`${day.weekday.cn} ${day.items.length} 部`}
            >
              <header className="calendar-day-header">
                <div className="calendar-day-heading"><span>{day.weekday.en}</span><h2>{day.weekday.cn}</h2></div>
                <div className="calendar-day-summary">
                  {day.weekday.id === todayWeekdayId ? <span className="calendar-today-label">今天</span> : null}
                  <strong><MotionValue value={day.items.length}>{day.items.length} 部</MotionValue></strong>
                </div>
              </header>
              <div className="calendar-items">
                {day.items.length === 0 ? <p className="calendar-day-empty">暂无放送</p> : null}
                {orderCalendarItemsByBroadcastTime(day.items).map((item, itemIndex) => (
                  <CalendarSubjectItem key={item.id} index={itemIndex} item={item} weekday={day.weekday.id} onChanged={onRetry} onError={onError} />
                ))}
              </div>
            </section>
          ))}
        </div>
      ) : null}
    </section>
  );
}

function orderCalendarDaysFromToday(days: CalendarDay[], todayWeekdayId: number): CalendarDay[] {
  if (todayWeekdayId < 0) return days;
  return [...days].sort((a, b) => weekdayDistanceFromToday(a.weekday.id, todayWeekdayId) - weekdayDistanceFromToday(b.weekday.id, todayWeekdayId));
}

function weekdayDistanceFromToday(weekdayId: number, todayWeekdayId: number): number {
  if (weekdayId < 1 || weekdayId > 7) return Number.MAX_SAFE_INTEGER;
  return (weekdayId - todayWeekdayId + 7) % 7;
}

function orderCalendarItemsByBroadcastTime(items: CalendarSubject[]): CalendarSubject[] {
  return [...items].sort((a, b) => {
    const byDate = a.airDate.localeCompare(b.airDate);
    if (byDate !== 0) return byDate;
    const byTime = compareAirTime(a.airTime, b.airTime);
    if (byTime !== 0) return byTime;
    return displaySubjectName(a.name, a.nameCn).localeCompare(displaySubjectName(b.name, b.nameCn), 'zh-Hans-CN');
  });
}

function CalendarSubjectItem({
  index,
  item,
  weekday,
  onChanged,
  onError
}: {
  index: number;
  item: CalendarSubject;
  weekday: number;
  onChanged: () => Promise<void>;
  onError: (message: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [airWeekday, setAirWeekday] = useState(weekday);
  const [airTime, setAirTime] = useState(item.airTime);
  const [saving, setSaving] = useState(false);
  const pendingSave = useRef(false);
  const stats = calendarSubjectStats(item);
  const dateTime = item.airDate ? `${item.airDate}${item.airTime ? `T${item.airTime}` : ''}` : undefined;

  useEffect(() => {
    if (!editing) {
      setAirWeekday(weekday);
      setAirTime(item.airTime);
    }
  }, [editing, weekday, item.airTime]);

  async function run(action: () => Promise<void>) {
    if (pendingSave.current) return;
    pendingSave.current = true;
    setSaving(true);
    try {
      await action();
      await onChanged();
      setEditing(false);
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      pendingSave.current = false;
      setSaving(false);
    }
  }

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!isValidAirTime(airTime)) {
      onError('请输入有效的播出时间');
      return;
    }
    void run(() => saveBroadcastOverride(item.id, { airWeekday, airTime }));
  }

  return (
    <article className="calendar-subject motion-item" style={motionStyle(index, `calendar-subject-${item.id}`)} aria-busy={saving}>
      <time className="calendar-air" dateTime={dateTime} aria-label={formatCalendarAirDateTime(item.airDate, item.airTime)}>
        <strong>{item.airTime || '待定'}</strong>
        <span>{item.airDate || '日期待定'}</span>
      </time>
      <a className="calendar-cover" href={item.url} target="_blank" rel="noreferrer" aria-label={displaySubjectName(item.name, item.nameCn)}>
        <CoverImage src={item.image} />
      </a>
      <div className="calendar-subject-main">
        <a href={item.url} target="_blank" rel="noreferrer" title={displaySubjectName(item.name, item.nameCn)}>{displaySubjectName(item.name, item.nameCn)}</a>
        <span className={item.isLocalOverride ? 'calendar-source is-local' : 'calendar-source'}>
          {item.scheduleSource ?? 'Bangumi'}
          {item.baseScheduleSource ? ` · 原 ${item.baseScheduleSource}` : ''}
        </span>
        {stats ? <p>{stats}</p> : null}
        <button type="button" className="ghost calendar-edit-button" disabled={saving} aria-expanded={editing} onClick={() => setEditing((value) => !value)}>
          {editing ? '取消校正' : '校正时间'}
        </button>
      </div>
      {editing ? (
          <form className="calendar-correction-form" onSubmit={submit} aria-label={`${displaySubjectName(item.name, item.nameCn)} 播出时间校正`}>
            <label>播出星期
              <select required disabled={saving} value={airWeekday} onChange={(event) => setAirWeekday(Number(event.target.value))}>
                {weekdayLabels.map((label, index) => <option key={label} value={index + 1}>{label}</option>)}
              </select>
            </label>
            <label>北京时间<input type="time" required disabled={saving} value={airTime} onChange={(event) => setAirTime(event.target.value)} /></label>
            <div>
              <button type="submit" disabled={saving}>{saving ? '保存中…' : '保存'}</button>
              {item.isLocalOverride ? (
                <button type="button" className="secondary" disabled={saving} onClick={() => void run(() => deleteBroadcastOverride(item.id))}>
                  恢复来源
                </button>
              ) : null}
            </div>
          </form>
        ) : null}
    </article>
  );
}

function calendarSubjectStats(item: CalendarSubject): string {
  const parts: string[] = [];
  if (item.ratingScore !== null) parts.push(`评分 ${item.ratingScore.toFixed(1)}`);
  if (item.rank !== null) parts.push(`Rank ${item.rank}`);
  if (item.collectionDoing !== null) parts.push(`${item.collectionDoing} 人在看`);
  return parts.join(' · ');
}

function formatCalendarAirDateTime(airDate: string, airTime: string): string {
  if (airDate && airTime) return `${airDate} ${airTime}`;
  if (airDate) return `${airDate} 具体时间未知`;
  return '播出时间未定';
}

function formatShanghaiToday(): string {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'long'
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}年${values.month}月${values.day}日 ${values.weekday}`;
}
