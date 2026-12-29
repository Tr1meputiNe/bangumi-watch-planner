import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, Check, ChevronDown, Copy, Download, ExternalLink, Folder, HardDrive, Play, RefreshCw, Trash2, X } from 'lucide-react';
import {
  getMedia, getPlaybackLink, markUnwatched, markWatched, mediaUrl, trashMedia, type MediaFile
} from './api.js';
import { formatTaskProgress } from '../shared/media.js';
import { groupEpisodes } from './groupEpisodes.js';
import SubjectRssPanel from './SubjectRssPanel.js';
import './media.css';

type Library = Awaited<ReturnType<typeof getMedia>>;
type FileManager = { subjectId?: number; expanded: number[]; showDownloads?: boolean };
type MediaContextValue = Library & {
  find(subjectId: number, episodeId: number): MediaFile | undefined;
  play(file: MediaFile): void;
  manage(subjectId?: number, showDownloads?: boolean): void;
  refresh(): Promise<void>;
};
const empty: Library = { available: false, online: false, files: [] };
const MediaContext = createContext<MediaContextValue>({
  ...empty, find: () => undefined, play() {}, manage() {}, async refresh() {}
});
export const useMedia = () => useContext(MediaContext);
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const label = (file: MediaFile) => file.title + ' · 第 ' + file.episode + ' 集';
const bytes = (size: number) => size >= 1e9 ? (size / 1e9).toFixed(2) + ' GB' : (size / 1e6).toFixed(1) + ' MB';
export function MediaProvider({ children, onWatched }: { children: ReactNode; onWatched(): Promise<void> }) {
  const [library, setLibrary] = useState<Library>(empty);
  const [error, setError] = useState('');
  const [manager, setManager] = useState<FileManager | null>(null);
  const [playing, setPlaying] = useState<MediaFile | null>(null);
  const pending = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    try {
      const data = await getMedia(request.signal);
      if (!request.signal.aborted) {
        setLibrary(data?.available && Array.isArray(data.files) ? data : empty);
        setError('');
      }
    } catch (cause) {
      if (!request.signal.aborted) setError(message(cause));
    } finally {
      if (pending.current === request) pending.current = null;
    }
  }, []);

  useEffect(() => {
    void refresh();
    const update = () => { if (!document.hidden && !pending.current) void refresh(); };
    const timer = window.setInterval(update, 15_000);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
      pending.current?.abort();
    };
  }, [refresh]);

  const seriesTitle = manager?.subjectId && library.files.find(file => file.subjectId === manager.subjectId)?.title;
  function close() {
    setPlaying(null);
    setManager(null);
  }

  return (
    <MediaContext.Provider value={{
      ...library,
      find: (subjectId, episodeId) => library.files.find(f => f.subjectId === subjectId && f.episodeId === episodeId),
      play: (file) => { if (file.ready) setPlaying(file); },
      manage: (subjectId, showDownloads) => { setManager({ subjectId, showDownloads, expanded: [] }); void refresh(); },
      refresh
    }}>
      {children}
      {playing || manager ? <MediaDialog title={playing?.title || seriesTitle || '本地文件'} close={close}
        detail={playing ? `第 ${playing.episode} 集` : seriesTitle ? '本地文件' : undefined}
        back={playing && manager ? () => setPlaying(null) : undefined}>
        {playing ? <ExternalPlayback key={playing.id} file={playing} onWatched={onWatched} />
          : manager && <LocalFiles {...manager} error={error} setExpanded={expanded => setManager({ ...manager, expanded })} />}
      </MediaDialog> : null}
    </MediaContext.Provider>
  );
}

export function MediaLibraryButton({ onClick }: { onClick?(): void }) {
  const { manage } = useMedia();
  return <button type="button" className="media-library-button" onClick={() => { onClick?.(); manage(); }}>
    <HardDrive size={20} aria-hidden="true" /><span>本地文件</span>
  </button>;
}

function MediaDialog({ title, detail, close, back, children }: {
  title: string; detail?: string; close(): void; back?: () => void; children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current!;
    if (node.showModal) node.showModal();
    else node.open = true;
    return () => node.close?.();
  }, []);
  return <dialog className="media-dialog" ref={dialog} aria-label={detail ? title + ' · ' + detail : title}
    onCancel={(event) => { event.preventDefault(); close(); }}>
    <header className="media-head">
      {back && <button type="button" className="ghost" aria-label="返回本地文件" onClick={back}><ArrowLeft size={19} /></button>}
      <h2>{title}{detail && <span> · {detail}</span>}</h2>
      <button type="button" className="ghost" aria-label="关闭" onClick={close}><X size={19} /></button>
    </header>
    {children}
  </dialog>;
}

function ZFuseConnection({ showLaunch = true }: { showLaunch?: boolean }) {
  const { webdav } = useMedia();
  const [open, setOpen] = useState(false);
  if (!webdav) return null;
  return <div className="media-zfuse">
    <button className="ghost" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
      <HardDrive size={16} aria-hidden="true" />zFuse 连接
    </button>
    {open && <div className="media-external">
      <p className="media-caption">开启 Tailscale，在 zFuse 添加 WebDAV 远程设备。</p>
      <input aria-label="WebDAV 地址" value={webdav.url} readOnly onFocus={event => event.currentTarget.select()} />
      <div className="media-summary">
        <span className="media-caption">用户名 {webdav.username} · 只读</span>
        {showLaunch && <a className="media-link" href="splive://" rel="noreferrer"><ExternalLink size={15} />打开 zFuse</a>}
      </div>
      <p className="media-caption">使用独立片库密码。连接后按番名选集，直接播放原片。</p>
    </div>}
  </div>;
}

function MediaDownloads({ subjectId, initialOpen = false }: { subjectId: number; initialOpen?: boolean }) {
  const { canManage } = useMedia();
  const [open, setOpen] = useState(initialOpen);
  if (canManage === false) return null;
  return <div className="media-downloads">
    <button className="secondary" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
      <Download size={16} />下载与订阅<ChevronDown size={15} />
    </button>
    {open && <SubjectRssPanel subjectId={subjectId} disabled={false} />}
  </div>;
}

function LocalFiles({ subjectId, expanded, setExpanded, error, showDownloads }: FileManager & {
  error: string;
  setExpanded(ids: number[]): void;
}) {
  const { available, online, files, play, refresh, canManage = true } = useMedia();
  const items = subjectId ? files.filter(file => file.subjectId === subjectId) : files;
  const series = groupEpisodes(items, file => file.episode);
  const ready = subjectId ? series[0]?.filter(file => file.ready) ?? [] : [];
  const [selected, setSelected] = useState<MediaFile[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [failed, setFailed] = useState('');

  async function remove() {
    if (!canManage || !selected || busy) return;
    setBusy(true);
    setFailed('');
    let count = 0;
    try {
      for (const file of selected) {
        await trashMedia(file.id);
        count++;
      }
      setNotice((count === 1 ? label(selected[0]) : count + ' 个文件') + ' 已移到废纸篓。');
    } catch (cause) {
      setFailed((count ? '已移除 ' + count + ' 个文件，剩余操作已停止。' : '') + message(cause));
    } finally {
      setSelected(null);
      await refresh();
      setBusy(false);
    }
  }

  function renderFile(file: MediaFile, grouped: boolean) {
    const status = !file.ready ? formatTaskProgress(file)
      : file.watched ? '已看' : '已就绪';
    return <article key={file.id} className="media-row">
      <div>
        <h3>{grouped ? `第 ${file.episode} 集` : label(file)}</h3>
        <details className="media-filename">
          <summary className="media-caption" title="查看文件名">{bytes(file.size)} · {status}<ChevronDown size={13} aria-hidden="true" /></summary>
          <p className="media-caption">{file.filename}</p>
        </details>
      </div>
      {file.ready ? <div className="media-actions">
        <button type="button" onClick={() => play(file)} aria-label={'播放' + label(file)}><Play size={15} />播放</button>
        {canManage && <button type="button" className="ghost" aria-label={'移除' + label(file)}
          onClick={() => { setSelected([file]); setNotice(''); setFailed(''); }}><Trash2 size={16} /></button>}
      </div> : <progress aria-label={label(file) + '下载进度'} aria-valuetext={status} value={file.progress} max="1" />}
    </article>;
  }

  return <div className="media-body">
    {error && <p role="alert">{error}</p>}
    {failed && <p role="alert">{failed}</p>}
    {canManage && selected ? <div className="media-confirm">
      <h3>移到 Mac 废纸篓？</h3>
      {selected.length > 1 && <p>共 {selected.length} 个文件 · {bytes(selected.reduce((sum, f) => sum + f.size, 0))}</p>}
      <div className="media-selection">
        {selected.map(file => <div key={file.id}>
          <p>{label(file)} · {bytes(file.size)}</p>
          <p className="media-caption">{file.filename}</p>
        </div>)}
      </div>
      <p>只移除上面列出的文件，保留观看记录和订阅。</p>
      <div className="media-actions">
        <button type="button" className="ghost" disabled={busy} onClick={() => { setSelected(null); setFailed(''); }}>取消</button>
        <button type="button" disabled={busy} aria-busy={busy} onClick={() => void remove()}>确认移到废纸篓</button>
      </div>
    </div> : <>
      <div className="media-summary">
        <p>{available ? (!subjectId && series.length ? series.length + ' 部 · ' : '') + items.length + ' 个文件 · ' + bytes(items.reduce((sum, f) => sum + f.size, 0)) : '当前设备尚未启用本地片库。'}</p>
        <button type="button" className="ghost" onClick={() => void refresh()}><RefreshCw size={15} />刷新</button>
      </div>
      {available && subjectId && <MediaDownloads subjectId={subjectId} initialOpen={showDownloads} />}
      {available && canManage && <ZFuseConnection />}
      {available && canManage && !online && <p className="media-caption">qBittorrent 未连接，下载进度暂时不可用。</p>}
      {notice && <p role="status">{notice}</p>}
      {available && !items.length && <p className="media-empty">{canManage ? '暂无本地文件。下载完成后可用外部播放器打开。' : '暂无可播放的本地文件。'}</p>}
      {series.map(group => {
        if (subjectId) return group.map(file => renderFile(file, true));
        const { subjectId: id, title } = group[0];
        if (group.length === 1) return <section key={id} className="media-series">
          {renderFile(group[0], false)}
          <MediaDownloads subjectId={id} />
        </section>;
        const open = expanded.includes(id);
        const count = new Set(group.map(file => file.episode)).size;
        const pending = group.filter(file => !file.ready);
        const summary = pending.some(file => file.taskStatus && file.taskStatus !== '下载中') ? '未就绪' : '下载中';
        return <section key={id} className="media-series">
          <button className="media-series-toggle" type="button" aria-expanded={open}
            onClick={() => setExpanded(open ? expanded.filter(key => key !== id) : [...expanded, id])}>
            <Folder size={20} aria-hidden="true" />
            <span><strong>{title}</strong>
              <span className="media-caption">{count} 集 · {bytes(group.reduce((sum, file) => sum + file.size, 0))}
                {pending.length > 0 && ` · ${pending.length} 个${summary}`}</span>
            </span>
            <ChevronDown size={18} aria-hidden="true" />
          </button>
          {open && <MediaDownloads subjectId={id} />}
          {open && group.map(file => renderFile(file, true))}
        </section>;
      })}
      {available && canManage && online && subjectId && ready.length > 1 && (
        <button className="ghost" type="button" onClick={() => { setSelected(ready); setNotice(''); setFailed(''); }}>
          <Trash2 size={16} />移除本番已完成的 {ready.length} 个文件
        </button>
      )}
    </>}
  </div>;
}

function isAppleMobile() {
  return /iPhone|iPad|iPod/i.test(navigator.userAgent)
    || (/Macintosh/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
}

function ExternalPlayback({ file, onWatched }: { file: MediaFile; onWatched(): Promise<void> }) {
  const { webdav, refresh, canManage = true } = useMedia();
  const [watched, setWatched] = useState(file.watched);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  const useWebDav = canManage && webdav && isAppleMobile();

  async function toggleWatched() {
    if (busy) return;
    setBusy(true);
    setFailed('');
    try {
      await (watched ? markUnwatched(file.episodeId) : markWatched(file.episodeId));
      setWatched(!watched);
      await Promise.all([refresh(), onWatched()]);
    } catch (cause) {
      setFailed(message(cause));
    } finally {
      setBusy(false);
    }
  }

  return <div className="media-body media-handoff">
    {useWebDav ? <>
      {file.webdavPath
        ? <div className="media-location"><p className="media-caption">在 zFuse 的 WebDAV 片库中打开</p><strong>{file.webdavPath}</strong></div>
        : <p className="media-caption">打开 WebDAV 片库，在本番目录选第 {String(file.episode).padStart(2, '0')} 集。</p>}
      <a className="button-link" href="splive://" rel="noreferrer"><ExternalLink size={17} />打开 zFuse</a>
      <ZFuseConnection showLaunch={false} />
    </> : <PlaybackLinks file={file} />}
    <div className="media-summary media-handoff-footer">
      {canManage && <a className="media-link" href={mediaUrl(file.id) + '?download=1'} download={file.filename}>
        <Download size={16} />保存原文件<span className="media-caption">{bytes(file.size)}</span>
      </a>}
      <button type="button" className="ghost" disabled={busy} aria-busy={busy} onClick={() => void toggleWatched()}>
        <Check size={15} />{watched ? '取消已看' : '已看'}
      </button>
    </div>
    {failed && <p role="alert">{failed}</p>}
  </div>;
}

function PlaybackLinks({ file }: { file: MediaFile }) {
  const { files } = useMedia();
  const canPlaySeries = files.some(item => item.ready && item.subjectId === file.subjectId && item.episode !== file.episode);
  const [series, setSeries] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [url, setUrl] = useState('');
  const [failed, setFailed] = useState(false);
  const [copyStatus, setCopyStatus] = useState('');
  const [manualCopy, setManualCopy] = useState(false);

  useEffect(() => {
    let active = true;
    const prepare = async () => {
      try {
        const { url } = await getPlaybackLink(file.id, series);
        const parsed = new URL(url);
        const resource = series ? 'playlist.m3u' : 'stream';
        if (parsed.origin !== window.location.origin || parsed.username || parsed.password || !parsed.searchParams.get('ticket')
          || parsed.pathname !== `/api/media/${encodeURIComponent(file.id)}/${resource}`) throw new Error('播放链接无效。');
        if (active) setUrl(parsed.href);
      } catch {
        if (active) setFailed(true);
      }
    };
    // Issue a ticket only for the active dialog and selected playback mode.
    const timer = window.setTimeout(() => void prepare(), 0);
    return () => { active = false; window.clearTimeout(timer); };
  }, [file.id, series, attempt]);

  function select(next: boolean) {
    if (next === series && !failed) return;
    setUrl('');
    setFailed(false);
    setCopyStatus('');
    setManualCopy(false);
    if (next === series) setAttempt(n => n + 1);
    else setSeries(next);
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopyStatus('已复制临时链接。');
    } catch {
      setCopyStatus('已选中临时链接，请手动复制。');
      setManualCopy(true);
    }
  }

  const windows = /Windows/i.test(navigator.userAgent);
  const mobile = isAppleMobile() || /Android/i.test(navigator.userAgent);
  const iina = 'iina://weblink?url=' + encodeURIComponent(url);
  const pot = 'potplayer://' + url;
  return <>
    {(canPlaySeries || series) && <div className="media-mode" role="group" aria-label="播放范围">
      <button type="button" aria-pressed={!series} onClick={() => select(false)}>单集</button>
      <button type="button" aria-pressed={series} onClick={() => select(true)}>整番连播</button>
    </div>}
    {url ? <>
      {mobile ? !series && <a className="button-link" href={url} target="_blank" rel="noreferrer">
        <Play size={17} />在浏览器中打开
      </a> : <a className="button-link" href={windows ? pot : iina} rel="noreferrer">
        <ExternalLink size={17} />用 {windows ? 'PotPlayer' : 'IINA'} 打开
      </a>}
      <div className="media-actions">
        {!mobile && <a className="media-link" href={windows ? iina : pot} rel="noreferrer">{windows ? 'IINA' : 'PotPlayer'}</a>}
        <button type="button" className="ghost" onClick={() => void copy()}><Copy size={15} />复制临时链接</button>
      </div>
      {mobile && <p className="media-caption">整番连播或浏览器不支持 MKV 等格式时，请复制链接到外部播放器。</p>}
      {manualCopy && <input readOnly autoFocus value={url} aria-label="临时播放链接" onFocus={event => event.currentTarget.select()} />}
      <p className="media-caption">{series && '按集号依次播放已下载的原片。'}链接仅限当前设备，4 小时内有效。</p>
      {copyStatus && <p role="status">{copyStatus}</p>}
    </> : failed ? <div className="media-summary">
      <p role="alert">无法生成临时链接。</p>
      <button type="button" className="secondary" onClick={() => select(series)}>重试</button>
    </div> : <p role="status">正在获取原片链接…</p>}
  </>;
}
