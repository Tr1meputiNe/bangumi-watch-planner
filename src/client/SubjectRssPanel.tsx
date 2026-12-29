import { useEffect, useId, useState } from 'react';
import { ChevronDown, Download, ExternalLink, SlidersHorizontal } from 'lucide-react';
import type { MikanCandidate } from '../server/mikan.js';
import {
  downloadAllSubjectRss,
  downloadSubjectRssArticle,
  downloadSubjectRssEpisode,
  getSubjectMikan,
  getSubjectRss,
  recheckSubjectDownload,
  saveSubjectRss,
  type RssBinding,
  type SubjectRss
} from './api.js';
import './rss.css';

const emptyRssBinding: RssBinding = {
  url: '', include: '', exclude: '', enabled: true,
  resolution: 'best', language: 'chs', group: '', waitMinutes: 60, backfill: true, preferMkv: true
};
type Item = SubjectRss['items'][number];
type Episode = NonNullable<SubjectRss['episodes']>[number];
type Props = { subjectId: number; disabled: boolean; id?: string };

function canSelectItem(item: Item) {
  return item.downloadable && !item.pending && !item.queued && !item.episodeQueued;
}

function itemLabel(item: Item) {
  if (item.pending) return '待确认 · ';
  if (item.queued) return '已入队 · ';
  if (item.episodeQueued) return '同集已有任务 · ';
  if (item.subtitleEligible === false) return '未确认中文字幕 · ';
  if (item.matches) return '符合规则 · ';
  return item.downloadable ? '' : '不可下载 · ';
}

function canSelectEpisode(ep: Episode) {
  return ep.matched && !ep.queued && !ep.pending;
}

function episodeLabel(ep: Episode) {
  const title = `第 ${ep.episode} 集`;
  if (ep.pending) return title + ' · 待确认';
  if (ep.queued) return title + ' · 已有文件或任务';
  if (!ep.matched) return title + ' · 暂无匹配版本';
  return ep.watched ? title + ' · 已看' : title;
}

function confirmationHint(episodes: Episode[], canVerifyFiles: boolean) {
  if (!canVerifyFiles) return '未配置受管目录，请到 qBittorrent 查看任务后刷新条目。';
  if (episodes.some(ep => ep.recheckId)) return '核对只检查任务和文件，不会发起下载。';
  return '请到 qBittorrent 查看。提交 5 分钟后可刷新条目核对。';
}

export default function SubjectRssPanel(props: Props) {
  return <RssEditor key={props.subjectId} {...props} />;
}

function RssEditor({ subjectId, disabled, id }: Props) {
  const [status, setStatus] = useState<SubjectRss | null>(null);
  const [edits, setEdits] = useState<RssBinding | null>(null);
  const draft = edits ?? status?.binding ?? emptyRssBinding;
  const [articleId, setArticleId] = useState('');
  const [single, setSingle] = useState(false);
  const [episodeId, setEpisodeId] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState<'refresh' | 'save' | 'download' | 'all' | 'episode' | null>(null);
  const [message, setMessage] = useState('');
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const [advanced, setAdvanced] = useState(false);
  const [candidates, setCandidates] = useState<MikanCandidate[]>([]);
  const [lookup, setLookup] = useState<'idle' | 'loading' | 'done' | 'failed'>('idle');
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [confirmedId, setConfirmedId] = useState<number | null>(null);
  const [manual, setManual] = useState(false);
  const datalistId = useId();
  const busy = disabled || pending !== null;
  const unsaved = !!edits && (Object.keys(edits) as (keyof RssBinding)[]).some(key => edits[key] !== status?.binding?.[key]);
  const sameFeed = status?.binding && status.binding.url === draft.url.trim();
  const episodes = sameFeed ? status.episodes ?? [] : [];
  const awaiting = episodes.filter(item => item.pending);
  const episode = episodes.find(item => item.id === episodeId && canSelectEpisode(item));
  const items = sameFeed ? status.items.filter(item => !single || item.episode === episode?.episode) : [];
  const selected = items.find(item => item.id === articleId && canSelectItem(item));
  const candidate = candidates.find((item) => item.id === selectedId);
  const approved = candidate && (candidate.verified || candidate.id === confirmedId);
  const useCandidate = !status?.binding && !manual && candidates.length > 0;
  const linked = status?.binding ? candidates.find((c) => status.binding?.url.endsWith('bangumiId=' + c.id)) : candidate;
  const canSave = !busy && (useCandidate ? !!approved && lookup === 'done' : !!draft.url.trim());
  const needsLookup = !!status?.available && (!status.binding || advanced);

  useEffect(() => {
    const request = new AbortController();
    void getSubjectRss(subjectId, request.signal).then((result) => {
      if (request.signal.aborted) return;
      if (!result.available) throw new Error('qBittorrent 尚未配置或当前不可用。');
      setStatus(result);
      setEpisodeId(null);
      setArticleId('');
    }).catch((cause: unknown) => {
      if (!request.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    }).finally(() => {
      if (!request.signal.aborted) setPending(null);
    });
    return () => request.abort();
  }, [subjectId, attempt]);

  useEffect(() => {
    if (!needsLookup) return;
    const request = new AbortController();
    setLookup('loading');
    void getSubjectMikan(subjectId, request.signal).then(({ candidates: results }) => {
      if (request.signal.aborted) return;
      setCandidates(results);
      setSelectedId(results.length === 1 ? results[0].id : null);
      setConfirmedId(null);
      setLookup('done');
    }).catch(() => {
      if (request.signal.aborted) return;
      setCandidates([]);
      setLookup('failed');
    });
    return () => request.abort();
  }, [subjectId, needsLookup, attempt]);

  function reload() {
    if (busy) return;
    setPending('refresh');
    setError('');
    setMessage('');
    setSaved(false);
    setArticleId('');
    setEpisodeId(null);
    setAttempt((value) => value + 1);
  }

  function edit(next: Partial<RssBinding>) {
    if (next.url !== undefined) {
      setArticleId('');
      setEpisodeId(null);
    }
    setEdits({ ...draft, ...next });
    setMessage('');
    setSaved(false);
  }

  async function save(manualOnly = false) {
    if (!canSave) return;
    const url = useCandidate ? candidate?.url : draft.url.trim();
    if (!url) return;
    setPending('save');
    setError('');
    setMessage('');
    setSaved(false);
    try {
      const result = await saveSubjectRss(subjectId, {
        url,
        include: draft.include.trim(),
        exclude: draft.exclude.trim(),
        enabled: !manualOnly && draft.enabled,
        resolution: draft.resolution,
        language: draft.language,
        group: draft.group?.trim(),
        waitMinutes: draft.waitMinutes,
        backfill: draft.backfill,
        preferMkv: draft.preferMkv
      });
      setStatus(result);
      setEdits(result.binding ? null : draft);
      setArticleId('');
      setEpisodeId(null);
      setSaved(true);
      setMessage(manualOnly ? '已绑定，自动下载已关闭。' :
        result.binding?.enabled && result.binding.backfill ? '已保存，正在检查未看集数。' : '已保存订阅规则。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(null);
    }
  }

  function chooseEpisode(id: number | null) {
    setEpisodeId(id);
    setArticleId('');
    setMessage('');
    setError('');
    setSaved(false);
  }

  async function refreshDownloads() {
    setPending('refresh');
    setArticleId('');
    setEpisodeId(null);
    const updated = await getSubjectRss(subjectId).catch(() => null);
    if (updated?.available) setStatus(updated);
    else setError('未能更新下载状态，请刷新条目。');
  }

  async function recheck(target: Episode) {
    if (busy || unsaved || !status?.binding || !target.recheckId) return;
    setPending('refresh');
    setSaved(false);
    setError('');
    setMessage('');
    try {
      await recheckSubjectDownload(subjectId, status.binding.url, target.id, target.recheckId);
      setMessage(`第 ${target.episode} 集未找到任务或文件，已解除占用。需要下载时请重新选择。`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      await refreshDownloads();
      setPending(null);
    }
  }

  async function downloadByRule(target: 'all' | Episode) {
    if (busy || !status?.binding || unsaved) return;
    if (target !== 'all' && !canSelectEpisode(target)) return;
    setPending(target === 'all' ? 'all' : 'episode');
    setError('');
    setMessage('');
    setSaved(false);
    try {
      const { added, existing, missing, failed, pending: unconfirmed } = target === 'all'
        ? await downloadAllSubjectRss(subjectId, status.binding.url)
        : await downloadSubjectRssEpisode(subjectId, status.binding.url, target.id);
      if (target === 'all') {
        const counts = [
          added && `已加入 ${added} 集`, existing && `已有 ${existing} 集`,
          unconfirmed && `待确认 ${unconfirmed} 集`, missing && `未找到匹配资源 ${missing} 集`, failed && `提交失败 ${failed} 集`
        ].filter(Boolean);
        setMessage(counts.length ? counts.join('，') + '。' : '暂时没有可下载的正片。');
      } else {
        const result = unconfirmed ? '已提交' : added ? '已加入下载队列'
          : existing ? '已有文件或下载任务' : failed ? '提交失败，请重试' : '暂无匹配的资源';
        setMessage(`第 ${target.episode} 集${result}。`);
      }
      await refreshDownloads();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(null);
    }
  }

  async function download() {
    if (busy || !selected) return;
    setPending('download');
    setError('');
    setMessage('');
    setSaved(false);
    try {
      const receipt = await downloadSubjectRssArticle(subjectId, selected.id);
      if (receipt?.pending) {
        setMessage('已提交给 qBittorrent。');
        await refreshDownloads();
        return;
      }
      setStatus((current) => current && {
        ...current,
        episodes: current.episodes?.map(ep => ep.episode === selected.episode ? { ...ep, queued: true } : ep),
        items: current.items.map((item) => {
          if (item.id === selected.id) return { ...item, queued: true };
          if (selected.episode != null && item.episode === selected.episode && item.downloadable) {
            return { ...item, episodeQueued: true };
          }
          return item;
        })
      });
      setArticleId('');
      setEpisodeId(null);
      setMessage('已发送给 qBittorrent。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(null);
    }
  }

  return (
    <section className="subject-rss" id={id} aria-label="RSS 订阅设置">
      {error ? <p role="alert">{error}</p> : null}
      {!status && !error ? <p role="status">正在读取 RSS 订阅。</p> : null}
      {!status && error ? (
        <button type="button" className="secondary" disabled={busy} onClick={reload}>重试连接</button>
      ) : null}
      {status?.available ? (
        <>
          <div className="rss-selection">
            <div className="rss-heading">
              <strong>{status.binding ? '手动下载' : '绑定蜜柑 RSS'}</strong>
              <button type="button" className="secondary rss-refresh" disabled={busy} aria-busy={pending === 'refresh'} onClick={reload}>刷新条目</button>
            </div>
            {status.binding ? (
              <div className="rss-manual">
                <div className="rss-downloads">
                  <button type="button" className="secondary" disabled={busy || unsaved}
                    aria-busy={pending === 'all'} onClick={() => void downloadByRule('all')}>
                    {pending === 'all' ? '正在检查' : <><Download size={16} aria-hidden="true" />全部下载</>}
                  </button>
                  <button type="button" className="secondary" disabled={busy || !sameFeed} aria-expanded={single}
                    onClick={() => { setSingle(!single); chooseEpisode(null); }}>
                    下载单集<ChevronDown size={16} aria-hidden="true" />
                  </button>
                </div>
                <p className="subject-rss-help">{unsaved ? '规则有改动，请先保存再按规则下载。'
                  : single ? '先选集号，再确认下载。已看也可补齐。'
                    : '包含已看和已移除的正片，跳过已有文件和下载任务。'}</p>
                {!saved && message && <p role="status">{message}</p>}
                {awaiting.length > 0 && <div className="subject-rss-actions">
                  <p className="subject-rss-help">
                    第 {awaiting.map(ep => ep.episode).join('、')} 集待确认。
                    {confirmationHint(awaiting, status.canVerifyFiles !== false)}
                  </p>
                  {awaiting.map(ep => ep.recheckId && <button type="button" key={ep.id} className="secondary"
                    disabled={busy || unsaved} onClick={() => void recheck(ep)}>重新核对第 {ep.episode} 集</button>)}
                </div>}
                {single && sameFeed && (status.items.length === 0 && !episodes.some(ep => ep.queued || ep.pending || ep.matched)
                  ? <p className="subject-rss-help">暂未收到 RSS 条目，请稍后点「刷新条目」。</p>
                  : episodes.length ? <>
                  <div className="rss-episodes" role="group" aria-label="选择下载集数">
                    {episodes.map(ep => {
                      const label = episodeLabel(ep);
                      return <button key={ep.id} type="button" className="ghost" aria-label={label} title={label}
                        aria-pressed={episode?.id === ep.id} disabled={busy || !canSelectEpisode(ep)}
                        onClick={() => chooseEpisode(ep.id)}>{ep.episode}</button>;
                    })}
                  </div>
                  {episodes.some(ep => ep.queued || !ep.matched) && <p className="subject-rss-help">
                    {episodes.every(ep => ep.queued) ? '所有集数都已有文件或下载任务。' : '灰色集号已有文件、任务，或暂不可下载。'}
                  </p>}
                </> : <p className="subject-rss-help">暂无已播正片，请稍后刷新条目。</p>)}
                {(single ? !!episode : !!items.length) ? <div className="subject-rss-actions">
                  {!!items.length && <label>手动选择版本
                    <select value={articleId} disabled={busy} onChange={(event) => setArticleId(event.target.value)}>
                      <option value="">{episode ? '按订阅规则选择' : '选择 RSS 条目'}</option>
                      {items.map((item) => (
                        <option key={item.id} value={item.id} disabled={!canSelectItem(item)}>
                          {itemLabel(item)}{item.title}
                        </option>
                      ))}
                    </select>
                  </label>}
                  {episode && !selected ? <button type="button" onClick={() => void downloadByRule(episode)}
                    disabled={busy || unsaved} aria-busy={pending === 'episode'}>下载第 {episode.episode} 集</button>
                    : <button type="button" className="secondary" onClick={() => void download()} disabled={busy || !selected}>下载所选版本</button>}
                </div> : !single && sameFeed && <p className="subject-rss-help">还没有可选的 RSS 条目。</p>}
              </div>
            ) : <p className="subject-rss-help">绑定后可用「全部下载」和「下载单集」。只想自己选集，请点「仅手动下载」。</p>}
          </div>
          <form className="rss-editor" onSubmit={event => { event.preventDefault(); void save(); }}>
            {status.binding ? <strong>{status.binding.enabled ? '已开启自动下载' : '已暂停自动下载'}</strong> : null}
            {!status.binding && lookup === 'loading' ? <p role="status">正在核对蜜柑番组…</p> : null}
            {!status.binding && (lookup === 'failed' || (lookup === 'done' && !candidates.length)) ? (
              <p className="subject-rss-help">{lookup === 'failed' ? '蜜柑目录暂时不可用。' : '未在蜜柑找到匹配的番组。'}可手动填写链接。</p>
            ) : null}
            {useCandidate ? (
              <div className="rss-candidate">
                {candidates.length > 1 ? (
                  <label>选择蜜柑番组
                    <select value={selectedId ?? ''} disabled={busy} onChange={(event) => {
                      setSelectedId(Number(event.target.value) || null);
                      setConfirmedId(null);
                      edit({ group: '' });
                    }}>
                      <option value="">请核对季度和番名</option>
                      {candidates.map((item) => <option key={item.id} value={item.id}>{item.season} · {item.title}（#{item.id}）</option>)}
                    </select>
                  </label>
                ) : null}
                {candidate ? (
                  <>
                    <a href={candidate.url} target="_blank" rel="noreferrer">{candidate.title} <ExternalLink size={14} aria-hidden="true" /></a>
                    <p>{candidate.season} · {candidate.verified ? 'Bangumi 条目已核对' : approved ? '已手动确认' : '缺少 Bangumi 对应信息，请先打开链接核对作品与季度。'}</p>
                    {!approved ? (
                      <button type="button" className="secondary" disabled={busy} onClick={() => setConfirmedId(candidate.id)}>确认匹配</button>
                    ) : null}
                  </>
                ) : null}
              </div>
            ) : (
              <label>蜜柑番剧页或 RSS 链接
                <input type="url" value={draft.url} onChange={(event) => { setManual(true); edit({ url: event.target.value }); }} disabled={busy} required />
              </label>
            )}
            <div className="rss-controls">
              <label className="subject-rss-enabled">
                <input type="checkbox" checked={draft.enabled} onChange={(event) => edit({ enabled: event.target.checked })} disabled={busy} />
                自动下载新单集
              </label>
              <label className="subject-rss-enabled">
                <input type="checkbox" checked={draft.backfill ?? false} onChange={(event) => edit({ backfill: event.target.checked })} disabled={busy || !draft.enabled} />
                补齐所有未看集数
              </label>
              <div className="rss-save-actions">
                {!status.binding && <button type="button" className="secondary" disabled={!canSave}
                  onClick={() => void save(true)}>仅手动下载</button>}
                <button type="submit" disabled={!canSave} aria-busy={pending === 'save'}>
                  {useCandidate && draft.enabled ? '一键订阅' : '保存订阅规则'}
                </button>
              </div>
            </div>
            {saved && <p role="status">{message}</p>}
            <p className="subject-rss-help">
              {!draft.enabled ? '自动下载已暂停。' : draft.backfill
                ? '只下载明确标注中文字幕的版本，每集一个。已看和已移除的集数都会跳过。'
                : '只自动下载启用后发布、明确标注中文字幕的新集。'}
            </p>
            <div className="rss-controls">
              <button type="button" className="ghost" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>
                <SlidersHorizontal size={15} aria-hidden="true" />高级设置<ChevronDown size={14} aria-hidden="true" />
              </button>
              {!status.binding && candidates.length ? (
                <button type="button" className="ghost" disabled={busy} onClick={() => { setManual(!manual); edit({ group: '' }); }}>
                  {manual ? '使用蜜柑候选' : '手动指定链接'}
                </button>
              ) : null}
            </div>
            {advanced ? (
              <div className="rss-options">
                <label>画质
                  <select value={draft.resolution ?? 'best'} disabled={busy} onChange={(event) => edit({ resolution: event.target.value as RssBinding['resolution'] })}>
                    <option value="best">原画优先</option><option value="1080p">1080p 优先</option><option value="2160p">2160p 优先</option>
                  </select>
                </label>
                <label>字幕
                  <select value={draft.language ?? 'any'} disabled={busy} onChange={(event) => edit({ language: event.target.value as RssBinding['language'] })}>
                    <option value="chs">简体优先</option><option value="cht">繁体优先</option><option value="dual">双语优先</option><option value="any">简繁均可</option>
                  </select>
                </label>
                <label>优先字幕组
                  <input list={datalistId} maxLength={160} placeholder="不限或输入组名" value={draft.group ?? ''} disabled={busy} onChange={(event) => edit({ group: event.target.value })} />
                  <datalist id={datalistId}>{linked?.groups.map((name) => <option key={name} value={name} />)}</datalist>
                </label>
                <label>最多等待（分钟）
                  <input type="number" min="0" max="1440" step="1" value={draft.waitMinutes ?? 0} disabled={busy} onChange={(event) => edit({ waitMinutes: Number(event.target.value) })} />
                </label>
                <label className="subject-rss-enabled">
                  <input type="checkbox" checked={draft.preferMkv ?? false} onChange={(event) => edit({ preferMkv: event.target.checked })} disabled={busy} />
                  优先 MKV
                </label>
                <p className="subject-rss-help">画质和字幕条件相同时优先选择 MKV，找不到时可选其他格式。</p>
              </div>
            ) : null}
            {advanced || status.binding ? (
              <div className="rss-options">
                <label>必须包含（可选）
                  <input maxLength={160} value={draft.include} onChange={(event) => edit({ include: event.target.value })} disabled={busy} placeholder="如 1080p 简体" />
                </label>
                <label>排除（可选）
                  <input maxLength={160} value={draft.exclude} onChange={(event) => edit({ exclude: event.target.value })} disabled={busy} placeholder="如 合集" />
                </label>
                <p className="subject-rss-help">关键词用空格分开。超时也不会放宽中文字幕和关键词限制。</p>
              </div>
            ) : null}
          </form>
        </>
      ) : null}
    </section>
  );
}
