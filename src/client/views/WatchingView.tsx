import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, HardDrive, Pause, Rss } from 'lucide-react';
import {
  dropSubject,
  getSubjectEpisodes,
  holdSubject,
  markUnwatched,
  markWatched,
  markWatchedThrough
} from '../api.js';
import SubjectRssPanel from '../SubjectRssPanel.js';
import LongPressButton from '../LongPressButton.js';
import WatchProgressGrid from '../WatchProgressGrid.js';
import CoverImage from '../CoverImage.js';
import { commitWithMotion, MotionValue, motionStyle } from '../motion.js';
import TodayView, { type TodayProps } from '../TodayView.js';
import { useMedia } from '../Media.js';
import type { DashboardSubjectSummary, EpisodeRow } from '../../server/types.js';
import { displayEpisodeTitle, displaySubjectName } from '../../shared/format.js';

type ProgressActions = {
  onWatchedThrough(episodeId: number): Promise<void>;
  onWatched(episodeId: number): Promise<void>;
  onUnwatched(episodeId: number): Promise<void>;
};

type WatchingViewProps = TodayProps & {
  mode: 'today' | 'watching';
  refreshVersion?: number;
};

export default function WatchingView(props: WatchingViewProps) {
  return props.mode === 'today' ? <TodayView {...props} /> : <WatchingList {...props} />;
}

function WatchingList({ dashboard, disabled, refreshVersion = 0, onChanged, onError }: WatchingViewProps) {
  const [busyEpisode, setBusyEpisode] = useState(false);
  const [busySubjectId, setBusySubjectId] = useState<number | null>(null);
  const actionPending = useRef(false);
  const [hiddenSubjectIds, setHiddenSubjectIds] = useState<Set<number>>(new Set());
  const pendingEpisodes = dashboard.pendingEpisodes;
  const actionsDisabled = disabled || busyEpisode || busySubjectId !== null;
  const pendingBySubject = useMemo(() => {
    const counts = new Map<number, number>();
    for (const episode of pendingEpisodes) counts.set(episode.subjectId, (counts.get(episode.subjectId) ?? 0) + 1);
    return counts;
  }, [pendingEpisodes]);

  function progressActions(subjectId: number): ProgressActions {
    return {
      onWatchedThrough: (id) => runEpisodeAction(() => markWatchedThrough(subjectId, id)),
      onWatched: (id) => runEpisodeAction(() => markWatched(id)),
      onUnwatched: (id) => runEpisodeAction(() => markUnwatched(id))
    };
  }

  async function runEpisodeAction(action: () => Promise<void>) {
    if (disabled || actionPending.current) return;
    actionPending.current = true;
    setBusyEpisode(true);
    try {
      await action();
      await onChanged();
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      actionPending.current = false;
      setBusyEpisode(false);
    }
  }

  async function runSubjectAction(subjectId: number, action: () => Promise<void>) {
    if (disabled || actionPending.current) return;
    actionPending.current = true;
    setBusySubjectId(subjectId);
    commitWithMotion(() => setHiddenSubjectIds((current) => new Set(current).add(subjectId)));
    try {
      await action();
      await onChanged();
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      actionPending.current = false;
      setBusySubjectId(null);
      commitWithMotion(() => setHiddenSubjectIds((current) => {
        const next = new Set(current);
        next.delete(subjectId);
        return next;
      }));
    }
  }

  return (
    <div className="workspace">
      <section className="panel watching-panel" aria-label="在看动画">
        <header className="page-title">
          <h1>在看动画</h1>
          <MotionValue className="page-count" value={dashboard.subjects.length}>{dashboard.subjects.length} 部</MotionValue>
        </header>
        <div className="subject-list">
          {dashboard.subjects.length === 0 ? <div className="empty">暂无正在追的新番。</div> : null}
          {dashboard.subjects.filter((subject) => !hiddenSubjectIds.has(subject.id)).map((subject, index) => (
            <SubjectItem
              key={subject.id}
              index={index}
              subject={subject}
              pendingCount={pendingBySubject.get(subject.id) ?? 0}
              disabled={actionsDisabled}
              refreshVersion={refreshVersion}
              {...progressActions(subject.id)}
              onHold={() => void runSubjectAction(subject.id, () => holdSubject(subject.id))}
              onDrop={() => void runSubjectAction(subject.id, () => dropSubject(subject.id))}
              onError={onError}
            />
          ))}
        </div>
      </section>
    </div>
  );
}

function SubjectItem({
  index,
  subject,
  pendingCount,
  disabled,
  refreshVersion,
  onWatchedThrough,
  onWatched,
  onUnwatched,
  onHold,
  onDrop,
  onError
}: {
  index: number;
  subject: DashboardSubjectSummary;
  pendingCount: number;
  disabled: boolean;
  refreshVersion: number;
  onHold: () => void;
  onDrop: () => void;
  onError: (message: string) => void;
} & ProgressActions) {
  const media = useMedia();
  const [expanded, setExpanded] = useState(false);
  const [rssOpen, setRssOpen] = useState(false);
  const [episodes, setEpisodes] = useState<EpisodeRow[] | null>(null);
  const [loadingEpisodes, setLoadingEpisodes] = useState(false);
  const [episodeError, setEpisodeError] = useState<string | null>(null);
  const episodeRequest = useRef(0);
  const subjectTitle = displaySubjectName(subject.name, subject.nameCn);
  const progressText = `${subject.epStatus} / ${subject.eps || '?'}`;
  const progressPercent = subject.eps > 0 ? Math.min(100, Math.round((subject.epStatus / subject.eps) * 100)) : 0;
  const unwatchedCount = subject.unwatchedProgressEpisodeCount
    ?? subject.unwatchedMainEpisodeCount
    ?? pendingCount;

  const loadEpisodes = useCallback(async () => {
    const request = ++episodeRequest.current;
    setLoadingEpisodes(true);
    setEpisodeError(null);
    try {
      const result = await getSubjectEpisodes(subject.id);
      if (request === episodeRequest.current) setEpisodes(result);
    } catch (error) {
      if (request !== episodeRequest.current) return;
      const message = error instanceof Error ? error.message : String(error);
      setEpisodeError(message);
      onError(message);
    } finally {
      if (request === episodeRequest.current) setLoadingEpisodes(false);
    }
  }, [onError, subject.id]);

  useEffect(() => {
    if (expanded) void loadEpisodes();
    return () => { episodeRequest.current += 1; };
  }, [expanded, loadEpisodes, refreshVersion]);

  async function runGridAction(action: () => Promise<void>) {
    try {
      await action();
      await loadEpisodes();
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    }
  }

  function toggleEpisodes() {
    setExpanded((current) => !current);
  }

  return (
    <article className="subject-row motion-item" style={motionStyle(index, `watching-subject-${subject.id}`)}>
      <a className="subject-cover" href={subject.url} target="_blank" rel="noreferrer" aria-label={subjectTitle}>
        <CoverImage src={subject.image} />
      </a>
      <div className="subject-detail">
        <div className="subject-heading">
          <a href={subject.url} target="_blank" rel="noreferrer">{subjectTitle}</a>
          <span>{unwatchedCount > 0 ? `${unwatchedCount} 集未看` : '已同步'}</span>
        </div>
        <div className="progress-row">
          <MotionValue value={progressText}>{progressText}</MotionValue>
          <div className="progress-track" aria-hidden="true"><i style={{ width: `${progressPercent}%` }} /></div>
        </div>
        {subject.nextEpisode ? (
          <p>下一集：{displayEpisodeTitle(subject.nextEpisode.name, subject.nextEpisode.nameCn, subject.nextEpisode.sort)} · <span>{formatEpisodeAirdate(subject.nextEpisode.airdate, subject.nextEpisode.airTime)}</span></p>
        ) : <p>暂无未看的本篇集数</p>}
        <div className="subject-heading-actions">
          <button type="button" className="ghost" disabled={disabled} onClick={onHold}><Pause size={14} aria-hidden="true" />搁置</button>
          <LongPressButton subjectTitle={subjectTitle} disabled={disabled} onCommit={onDrop} />
        </div>
      </div>
      <div className="watching-tools">
        <div className="watching-actions">
          <button
            type="button"
            className="secondary episode-grid-toggle"
            onClick={toggleEpisodes}
            disabled={disabled}
            aria-label={`${expanded ? '收起' : '查看'}${subjectTitle}集数`}
            aria-expanded={expanded}
          >
            {expanded ? '收起集数' : '查看集数'}<ChevronDown size={16} aria-hidden="true" />
          </button>
          {media.canManage !== false && <button
            type="button"
            className="ghost subject-rss-toggle"
            onClick={() => setRssOpen((current) => !current)}
            disabled={disabled}
            aria-label={`${subjectTitle} 下载与订阅`}
            aria-expanded={rssOpen}
            aria-controls={rssOpen ? `subject-rss-${subject.id}` : undefined}
          ><Rss size={15} aria-hidden="true" />下载与订阅</button>}
          {media.available ? <button type="button" className="ghost" onClick={() => media.manage(subject.id)}><HardDrive size={16} aria-hidden="true" />本地文件</button> : null}
        </div>
        {media.canManage !== false && rssOpen ? <SubjectRssPanel id={`subject-rss-${subject.id}`} subjectId={subject.id} disabled={disabled} /> : null}
        {expanded && loadingEpisodes ? <p role="status">正在加载集数。</p> : null}
        {expanded && episodeError ? <div className="episode-load-error"><p role="alert">{episodeError}</p>
          <button type="button" className="secondary" disabled={disabled || loadingEpisodes} onClick={() => void loadEpisodes()}>重试加载集数</button></div> : null}
        {expanded && episodes?.length === 0 && !loadingEpisodes && !episodeError ? <p>暂无已同步集数。</p> : null}
        {expanded && episodes ? (
          <WatchProgressGrid
            subjectTitle={subjectTitle}
            episodes={episodes}
            totalEpisodes={subject.eps}
            currentEpisodeId={subject.nextEpisode?.id}
            disabled={disabled || loadingEpisodes}
            motionKey="watching-episode"
            onWatchedThrough={(episodeId) => void runGridAction(() => onWatchedThrough(episodeId))}
            onWatched={(episodeId) => void runGridAction(() => onWatched(episodeId))}
            onUnwatched={(episodeId) => void runGridAction(() => onUnwatched(episodeId))}
          />
        ) : null}
      </div>
    </article>
  );
}

function formatEpisodeAirdate(airdate: string, airTime = ''): string {
  if (airdate && airTime) return `播出时间：${airdate} ${airTime}`;
  if (airdate) return `播出日期：${airdate} · 具体时间未知`;
  return '播出时间未知';
}
