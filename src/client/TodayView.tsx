import { useEffect, useRef, useState } from 'react';
import {
  BellOff, CalendarClock, CalendarDays, ChevronDown, ChevronRight, CircleCheck, CloudDownload, Ellipsis, ExternalLink,
  HardDrive, History, Play, Rss, Undo2, X
} from 'lucide-react';
import type { BacklogData, DashboardData, DashboardSubjectSummary, EpisodeRow, TodayBacklog, TodaySubject } from '../server/types.js';
import { displayEpisodeTitle, displaySubjectName, episodeProgress } from '../shared/format.js';
import { dismissReminder, markUnwatched, markWatched, markWatchedThrough, snoozeReminderUntilTomorrow, undoWatchedThrough } from './api.js';
import WatchProgressGrid, { formatEpisodeProgress } from './WatchProgressGrid.js';
import CoverImage from './CoverImage.js';
import { formatTaskProgress } from '../shared/media.js';
import { useMedia } from './Media.js';
import { groupEpisodes } from './groupEpisodes.js';
import { motionStyle } from './motion.js';
import './today.css';

export type TodayProps = {
  dashboard: DashboardData;
  backlog?: TodayBacklog | BacklogData | null;
  onKeepRecent?(ids: number[]): void;
  backlogError?: string | null;
  onRetryBacklog?(): Promise<void>;
  disabled: boolean;
  onOpenBacklog?(): void;
  onChanged(): Promise<void>;
  onError(message: string): void;
};

type Media = ReturnType<typeof useMedia>;
type Card = {
  id: number;
  subjectId: number;
  name: string;
  url: string;
  image?: string | null;
  number: number;
  title: string;
  date: string;
  time: string;
  recent?: TodaySubject;
  finished?: boolean;
  file?: Media['files'][number];
};
const actions = { 已看: markWatched, 明天再看: snoozeReminderUntilTomorrow, 忽略: dismissReminder, 撤销: markUnwatched };
type Action = keyof typeof actions | '看到这里';
type Filter = '全部' | '可播放' | '未就绪';

function dateLabel() {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', month: 'long', day: 'numeric', weekday: 'long'
  }).format(new Date()).replace('星期', ' · 星期');
}

function episodeCard(episode: EpisodeRow, subject: DashboardSubjectSummary | undefined, media: Media): Card {
  const subjectId = subject?.id ?? episode.subjectId;
  return {
    id: episode.id, subjectId, number: episodeProgress(episode),
    name: subject ? displaySubjectName(subject.name, subject.nameCn) : displaySubjectName(episode.subjectName, episode.subjectNameCn),
    image: subject?.image, url: subject?.url ?? episode.subjectUrl,
    title: displayEpisodeTitle(episode.name, episode.nameCn, episode.sort),
    date: episode.airdate, time: episode.airTime, file: media.find(subjectId, episode.id)
  };
}

function buildFeed(dashboard: DashboardData, backlog: TodayProps['backlog'], media: Media, order: number[]) {
  const subjects = new Map(dashboard.subjects.map((subject) => [subject.id, subject]));
  const pending = dashboard.pendingEpisodes.filter((ep) => ep.collectionType !== 2)
    .map((episode) => episodeCard(episode, subjects.get(episode.subjectId), media));
  const recent = new Map<number, Card>();
  const listed = new Set(pending.map((card) => card.id));
  const active = new Map(backlog?.active.map((subject) => [subject.id, subject]));
  // Keep edited series in place, even after finishing the last episode, until leaving Today.
  const ordered = order.map(id => active.get(id) ?? backlog?.completed.find(subject => subject.id === id));
  for (const subject of [...ordered, ...(backlog?.recent ?? [])]) {
    if (!subject || recent.has(subject.id)) continue;
    const next = subject.nextEpisode;
    if (next && next.collectionType !== 2 && !listed.has(next.id)) {
      const card = episodeCard(next, subject, media);
      // A finished local file with no viewing history is not a resume suggestion.
      if (card.file?.watched && !backlog?.recent?.some(row => row.id === subject.id)) continue;
      recent.set(subject.id, { ...card, recent: subject });
    } else if (!next && order.includes(subject.id)) {
      const last = subject.progressEpisodes?.at(-1);
      if (last?.collectionType === 2) {
        recent.set(subject.id, { ...episodeCard(last, subject, media), recent: subject, finished: true });
      }
    }
  }
  const visible = new Set([...order, ...recent.keys()]);
  return { pending, recent: [...visible].flatMap(id => recent.get(id) ?? []).slice(0, 4) };
}

function useTodayDialog(open: boolean) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (!open || !element || element.open) return;
    if (element.showModal) element.showModal();
    else element.open = true;
  }, [open]);
  return dialog;
}

export default function TodayView({ dashboard, backlog, backlogError, onRetryBacklog, onKeepRecent, disabled, onOpenBacklog, onChanged, onError }: TodayProps) {
  const media = useMedia();
  const [today, setToday] = useState(dateLabel);
  const [filter, setFilter] = useState<Filter>('全部');
  const [menu, setMenu] = useState<Card | null>(null);
  const [menuError, setMenuError] = useState('');
  const [busy, setBusy] = useState<{ id: number; action: Action } | null>(null);
  const [undo, setUndo] = useState<{ card: Card; episodeIds?: number[] } | null>(null);
  const [removed, setRemoved] = useState<number[]>([]);
  const [recentOrder, setRecentOrder] = useState<number[]>([]);
  const [retrying, setRetrying] = useState(false);
  const submitting = useRef(false);
  const dialog = useTodayDialog(!!menu);

  useEffect(() => {
    const update = () => setToday(dateLabel());
    const timer = window.setInterval(update, 30_000);
    window.addEventListener('focus', update);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', update); };
  }, []);

  useEffect(() => {
    if (!undo) return;
    const timer = window.setTimeout(() => setUndo(null), 6500);
    return () => window.clearTimeout(timer);
  }, [undo]);

  // Keep acknowledged writes out of a stale snapshot until the refreshed server data catches up.
  // Once an episode leaves that snapshot it can legitimately appear again (snooze or remote rollback).
  useEffect(() => {
    setRemoved((current) => {
      const next = current.filter(id => dashboard.pendingEpisodes.some(ep => ep.id === id));
      return next.length === current.length ? current : next;
    });
  }, [dashboard.pendingEpisodes]);

  const { pending: updates, recent } = buildFeed(dashboard, backlog, media, recentOrder);
  const pending = updates.filter(item => !removed.includes(item.id));
  const keepOrder = () => {
    const ids = recent.map(item => item.subjectId);
    setRecentOrder(ids);
    onKeepRecent?.(ids);
  };
  const groups = {
    全部: pending,
    可播放: pending.filter((card) => card.file?.ready),
    未就绪: pending.filter((card) => !card.file?.ready)
  };
  const selected = media.available ? filter : '全部';
  const cards = groupEpisodes(groups[selected], card => card.number);
  const locked = disabled || busy !== null;

  async function submit(card: Card, action: Action, gridEpisodeId?: number) {
    if (disabled || submitting.current) return;
    submitting.current = true;
    setMenuError('');
    const id = gridEpisodeId ?? card.id;
    setBusy({ id, action });
    if (card.recent) keepOrder();
    try {
      let changed = [id];
      if (action === '看到这里') {
        if (card.recent) await markWatchedThrough(card.subjectId, id);
        else changed = (await markWatchedThrough(card.subjectId, id, true)).episodeIds;
      } else if (action === '撤销' && !card.recent && undo?.episodeIds) {
        changed = undo.episodeIds;
        await undoWatchedThrough(card.subjectId, changed);
      } else {
        await actions[action](id);
      }
      if (!card.recent) {
        setRemoved(current => action === '撤销'
          ? current.filter(episodeId => !changed.includes(episodeId)) : [...current, ...changed]);
      }
      setMenu(null);
      if (action === '看到这里' && !card.recent && changed.length) setUndo({ card, episodeIds: changed });
      else setUndo(action === '已看' && gridEpisodeId === undefined ? { card } : null);
      if (media.available) void media.refresh();
      await onChanged();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (dialog.current?.open && (action === '明天再看' || action === '忽略')) setMenuError(message);
      else onError(message);
    } finally {
      submitting.current = false;
      setBusy(null);
    }
  }

  async function retryBacklog() {
    if (!onRetryBacklog || disabled || retrying) return;
    setRetrying(true);
    try { await onRetryBacklog(); }
    catch (error) { onError(error instanceof Error ? error.message : String(error)); }
    finally { setRetrying(false); }
  }

  function renderCard(batch: Card[], index: number) {
    const card = batch[0];
    const subject = card.recent;
    const large = !subject && cards.length <= 5 && (index === 0 || cards.length === 2);
    const key = subject ? 'recent-' + subject.id : card.subjectId;
    return <TodayCard key={key} batch={batch} large={large} index={index} media={media}
      disabled={locked} markingId={busy?.action === '已看' ? busy.id : undefined}
      onMark={() => void submit(card, '已看')} onThrough={item => void submit(item, '看到这里')}
      onMore={() => { setMenuError(''); setMenu(card); }} onResume={keepOrder}>
      {subject && <WatchProgressGrid subjectTitle={card.name} totalEpisodes={subject.eps}
        episodes={subject.progressEpisodes ?? subject.mainEpisodes ?? []} disabled={locked}
        currentEpisodeId={subject.nextEpisode?.id} motionKey={`today-grid-${subject.id}`}
        onWatchedThrough={id => void submit(card, '看到这里', id)}
        onWatched={id => void submit(card, '已看', id)}
        onUnwatched={id => void submit(card, '撤销', id)} />}
    </TodayCard>;
  }

  return (
    <div className="today-feed">
      <header className="today-heading">
        <div className="page-title">
          <h1>今日追番</h1>
          <span className="today-date"><CalendarDays size={16} aria-hidden="true" />{today}</span>
        </div>
        {media.available ? <div className="today-filters" role="group" aria-label="筛选更新">
          {(Object.keys(groups) as Filter[]).map((key) =>
            <button key={key} type="button" aria-pressed={selected === key} onClick={() => setFilter(key)}>
              {key} <span>{groups[key].length}</span>
            </button>)}
        </div> : <span className="page-count" aria-live="polite">已播出待看 {pending.length} 集</span>}
      </header>

      <section aria-label="今日追番">
        {cards.length ? <div className={`today-mosaic today-${cards.length > 5 ? 'gallery' : cards.length}`}>
          {cards.length === 4 || cards.length === 5 ? <>
            {renderCard(cards[0], 0)}
            <div className="today-strip">{cards.slice(1).map((card, i) => renderCard(card, i + 1))}</div>
          </> : cards.map(renderCard)}
        </div> : <div className="empty">{pending.length ? <>这个分类没有更新。
          <button type="button" className="ghost" onClick={() => setFilter('全部')}>查看全部</button></>
          : '没有已播出且未看的本篇集数。'}</div>}
        {menu && <dialog className="today-menu" ref={dialog} aria-label={menu.name + '更多操作'}
          onCancel={() => setMenu(null)} onClick={(event) => { if (event.target === event.currentTarget) setMenu(null); }}>
          <div>
            <header><strong>{menu.name} · 第 {menu.number} 集</strong>
              <button type="button" aria-label="关闭" onClick={() => setMenu(null)}><X size={18} /></button>
            </header>
            {menuError && <p role="alert">{menuError}</p>}
            {media.available && <button type="button" onClick={() => { setMenu(null); media.manage(menu.subjectId); }}>
              <HardDrive size={17} />{media.canManage === false ? '本地文件' : '本地文件与下载'}</button>}
            {!menu.recent && (['明天再看', '忽略'] as const).map((action) =>
              <button type="button" key={action} disabled={locked} aria-busy={busy?.action === action}
                onClick={() => void submit(menu, action)}>
                {busy?.action === action ? '处理中' : <>
                  {action === '明天再看' ? <CalendarClock size={17} /> : <BellOff size={17} />}{action}
                </>}
              </button>)}
            <a href={menu.url} target="_blank" rel="noreferrer"><ExternalLink size={17} />打开 Bangumi</a>
          </div>
        </dialog>}
      </section>

      <section className="today-continue" aria-label="接着看">
        <header><h2><History size={21} aria-hidden="true" />继续观看</h2>
          {onOpenBacklog && <button type="button" onClick={onOpenBacklog}>全部补番 <ChevronRight size={16} /></button>}
        </header>
        {recent.length ? <div className="today-tiles">{recent.map((card, index) => renderCard([card], index))}</div> :
          !backlog && backlogError ? <div className="empty retryable">
            <p role="alert">{backlogError}</p>
            {onRetryBacklog && <button type="button" className="secondary" disabled={disabled || retrying}
              aria-busy={retrying} onClick={() => void retryBacklog()}>重试观看记录</button>}
          </div> : !backlog ? <div className="empty" role="status">正在加载观看记录。</div>
            : <div className="empty">暂无最近观看</div>}
      </section>

      {undo && <div className="today-undo" role="status">
        <span>{undo.card.name} · {undo.episodeIds ? `看到第 ${undo.card.number} 集` : `第 ${undo.card.number} 集已看`}</span>
        <button type="button" disabled={locked} onClick={() => void submit(undo.card, '撤销')}><Undo2 size={16} />撤销</button>
      </div>}
    </div>
  );
}

function TodayCard({ batch, large, index, media, disabled, markingId, onMark, onThrough, onMore, onResume, children }: {
  batch: Card[];
  large: boolean;
  index: number;
  media: Media;
  disabled: boolean;
  markingId?: number;
  onMark(): void;
  onThrough(card: Card): void;
  onMore(): void;
  onResume(): void;
  children?: React.ReactNode;
}) {
  const [touchingMark, setTouchingMark] = useState(false);
  const [pickerMode, setPickerMode] = useState<'progress' | 'play' | null>(null);
  const picker = useTodayDialog(pickerMode !== null);
  const playing = pickerMode === 'play';
  const card = batch[0];
  const pending = markingId === card.id;
  const { file, name, number, recent } = card;
  const ready = file?.ready;
  const subtitle = card.title;
  const showTotal = recent && recent.eps >= number && recent.eps > 0 && recent.totalEpisodesKnown !== false;
  const regularCover = <CoverImage src={card.image} fallback={Array.from(name.trim())[0]} />;
  const original = large && card.image?.replace(
    /^https:\/\/lain\.bgm\.tv\/(?:r\/\d+\/)?pic\/cover\/[lcms]\//, 'https://lain.bgm.tv/pic/cover/l/'
  );
  const cover = original && original !== card.image
    ? <>{regularCover}<CoverImage src={original} fallbackClassName="today-original-unavailable" /></>
    : regularCover;
  const play = <Play size={16} fill="currentColor" aria-hidden="true" />;
  const mark = <button type="button" className={large ? 'today-mark' : 'today-badge'}
    data-touching={touchingMark || undefined}
    onPointerDown={event => { if (event.pointerType === 'touch') setTouchingMark(true); }}
    onPointerUp={() => setTouchingMark(false)} onPointerCancel={() => setTouchingMark(false)}
    onLostPointerCapture={() => setTouchingMark(false)}
    title={`将${name} 第 ${number} 集标为已看`} disabled={disabled} aria-busy={pending} onClick={onMark}>
    <span>{!pending && <CircleCheck className="today-mark-icon" size={large ? 18 : 16} aria-hidden="true" />}{pending ? '处理中' : '已看'}</span>
  </button>;
  const choose = batch.length > 1 && <button type="button" className="today-batch" disabled={disabled}
    aria-label={`${name} 选集，${batch.length} 集待看`} aria-haspopup="dialog" onClick={() => setPickerMode('progress')}>
    {batch.length} 集待看 <ChevronDown size={15} />
  </button>;
  const more = <button type="button" className="today-more" aria-label={`${name} 第 ${number} 集更多操作`}
    aria-haspopup="dialog" onClick={onMore}><Ellipsis size={19} /></button>;

  return (
    <article className={recent ? 'today-tile motion-item' : `today-poster motion-item${large ? ' is-lead' : ''}`}
      style={motionStyle(index, recent ? `today-recent-${recent.id}` : `today-${card.subjectId}`)} aria-label={`${name} 第 ${number} 集`}>
      <div className="today-art">
        {file?.ready ? <button type="button" className="today-cover" aria-label={`播放${name} 第 ${number} 集`}
          onClick={() => { if (recent) onResume(); media.play(file); }}>{cover}</button>
          : <a className="today-cover" href={card.url} target="_blank" rel="noreferrer" aria-label={name}>{cover}</a>}
        {large && choose}
        {!recent && <div className="today-copy">
          <h3 title={name}>{name}</h3>
          <div className="today-meta">
            <span>第 {number} 集</span>
            {(large || !media.available) && subtitle !== `第 ${number} 集` && <span className="today-subtitle" title={subtitle}>{subtitle}</span>}
            {!large && choose ? choose : ready ? <span><CircleCheck size={15} />已就绪</span> : file ?
              <span><CloudDownload size={15} />{formatTaskProgress(file)}</span>
              : card.time ? <span title={card.date}><CalendarClock size={15} /><time>{card.time}</time> 放送</span>
              : media.available ? <span>等待资源</span> : null}
          </div>
          {large && <div className="today-actions">
            {file?.ready && <button type="button" className="today-play" onClick={() => media.play(file)}>
              {play}外部播放</button>}
            {mark}
            {media.available && (file || media.canManage !== false) ? <button type="button" onClick={() => media.manage(card.subjectId, !file)}>
              {file ? <HardDrive size={16} /> : <Rss size={16} />}{file ? (ready ? '本地文件' : '查看进度') : '下载与订阅'}</button>
              : <a href={card.url} target="_blank" rel="noreferrer"><ExternalLink size={16} />打开 Bangumi</a>}
          </div>}
        </div>}
        {!large && !card.finished && mark}
        {!recent && more}
        {ready && !large && <span className="today-play-icon">{play}</span>}
        {recent && <span className="today-stamp">{card.finished ? '已看完' : `第 ${number} 集`}</span>}
        {file && !ready && <span className="today-bar"><i style={{ width: file.progress * 100 + '%' }} /></span>}
      </div>
      {recent && <div className="today-caption">
        <div><a href={card.url} target="_blank" rel="noreferrer" title={name}>{name}</a>
          <p title={subtitle}>
            {card.finished ? '全部看过' : `下一集 ${number}`}
            {showTotal && (card.finished ? ` · 共 ${recent.eps} 集` : ` / ${recent.eps}`)}
            {!card.finished && ![`第 ${number} 集`, `第 ${number} 话`].includes(subtitle) && ' · ' + subtitle}
          </p></div>
        {more}
      </div>}
      {children}
      {pickerMode && <dialog className="today-menu today-picker" ref={picker} aria-label={name + '选集'}
        style={{ maxWidth: Math.max(268, 22 + 52 * batch.length) }}
        onCancel={() => setPickerMode(null)} onClick={event => { if (event.target === event.currentTarget) setPickerMode(null); }}>
        <div>
          <header>
            <strong title={name}>{name}</strong>
            {(playing || batch.some(item => item.file?.ready)) && <div className="today-picker-modes">
              <button type="button" aria-pressed={!playing} onClick={() => setPickerMode('progress')}>进度</button>
              <button type="button" aria-pressed={playing} onClick={() => setPickerMode('play')}>播放</button>
            </div>}
            <button type="button" aria-label="关闭" onClick={() => setPickerMode(null)}><X size={18} /></button>
          </header>
          <div className="watch-progress-grid" aria-label={name + (playing ? '选集播放' : '集数进度')}>
            {batch.map(item => <button key={item.id} type="button" className="watch-episode-button is-aired"
              disabled={disabled || (playing && !item.file?.ready)}
              aria-label={`${playing ? '播放' : '看到'}第 ${item.number} 集 · ${item.title}`}
              title={item.file && !item.file.ready ? `${item.title} · ${formatTaskProgress(item.file)}` : item.title}
              onClick={() => {
                setPickerMode(null);
                if (!playing) onThrough(item);
                else if (item.file?.ready) media.play(item.file);
              }}>
              {formatEpisodeProgress(item.number)}
            </button>)}
          </div>
        </div>
      </dialog>}
    </article>
  );
}
