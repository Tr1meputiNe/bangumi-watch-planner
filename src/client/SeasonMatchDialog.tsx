import { useEffect, useRef, useState } from 'react';
import { Check, ExternalLink, Search, X } from 'lucide-react';
import type { AnimeSearchSubject, UpcomingSeasonItem } from '../server/types.js';
import { displaySubjectName } from '../shared/format.js';
import { getAnimeSubject, saveSeasonMatch, searchAnime } from './api.js';
import CoverImage from './CoverImage.js';

type Props = {
  item: UpcomingSeasonItem;
  items: UpcomingSeasonItem[];
  season: string;
  disabled: boolean;
  onSaved(subjectId: number | null): void;
  onClose(): void;
};

// Only an ID goes to the lookup endpoint. Never fetch a pasted URL.
function subjectNumber(text: string, numberMode: boolean) {
  const digits = numberMode ? text : text.match(/^#?(\d+)$/)?.[1]
    ?? text.match(/^(?:https?:\/\/)?(?:www\.)?(?:bgm\.tv|bangumi\.tv|chii\.in)\/subject\/(\d+)\/?(?:[?#].*)?$/i)?.[1];
  if (digits) {
    const id = Number(digits);
    if (/^\d+$/.test(digits) && Number.isSafeInteger(id) && id > 0) return id;
    throw new Error('Bangumi 番号须为正整数，例如 718694。');
  }
  if (/^(?:\w+:\/\/|www\.)|\/subject\//i.test(text)) throw new Error('请粘贴 Bangumi 动画条目链接，或直接输入编号。');
}

export default function SeasonMatchDialog({ item, items, season, disabled, onSaved, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef<AbortController | null>(null);
  const title = displaySubjectName(item.name, item.nameCn);
  const original = item.name && item.name !== title ? item.name : '';
  const [numberMode, setNumberMode] = useState(false);
  const [query, setQuery] = useState(title);
  const [results, setResults] = useState<AnimeSearchSubject[] | null>(null);
  const [chosen, setChosen] = useState<AnimeSearchSubject | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState('');
  const taken = new Set(items.filter(other => other.matchKey !== item.matchKey).map(other => other.id));
  const canMatch = chosen && chosen.id !== item.id && !taken.has(chosen.id);

  useEffect(() => {
    const node = dialog.current!;
    if (node.showModal) node.showModal();
    else node.open = true;
    void search(title, true);
    return () => { request.current?.abort(); node.close?.(); };
  }, [title]);

  function reset() {
    request.current?.abort();
    setChosen(null);
    setResults(null);
    setError('');
    setLoading(false);
  }

  async function search(value: string, byName = false) {
    const text = value.trim();
    if (!text) return;
    reset();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setLoading(true);
    try {
      const id = byName ? undefined : subjectNumber(text, numberMode);
      if (id) {
        const anime = await getAnimeSubject(id, signal);
        if (signal.aborted) return;
        if (anime.id !== id) throw new Error('Bangumi 返回的条目编号不一致，请重新查询。');
        setResults([anime]);
        if (numberMode && id !== item.id && !taken.has(id)) setChosen(anime);
      } else {
        const matches = await searchAnime(text, signal);
        if (!signal.aborted) setResults(matches);
      }
    } catch (cause) {
      if (!signal.aborted) setError(cause instanceof Error ? cause.message : '搜索失败，请稍后重试。');
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }

  async function save() {
    if (saving || disabled || !item.matchKey || (removing ? !item.manualMatch : !canMatch)) return;
    const subjectId = removing ? null : chosen!.id;
    setSaving(true);
    setError('');
    try {
      await saveSeasonMatch({
        seasonKey: item.seasonKey, matchKey: item.matchKey, subjectId, previousSubjectId: item.manualMatch ? item.id : null
      });
      onSaved(subjectId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '未能保存匹配，请重试。');
      setSaving(false);
    }
  }

  return <dialog ref={dialog} className="season-match-dialog" aria-label="手动匹配 Bangumi"
    onCancel={event => { event.preventDefault(); if (!saving) onClose(); }}>
    <header>
      <h2>{removing ? '解除匹配' : '手动匹配 Bangumi'}</h2>
      <button type="button" className="ghost" aria-label="关闭" disabled={saving} onClick={onClose}><X size={19} /></button>
    </header>
    <div className="match-content">
      <div className="match-source">
        <strong>{title}</strong>
        <p>{season} · {item.normalPremiereDate || '首播日期待定'}
          {item.manualMatch && <a href={item.url} target="_blank" rel="noreferrer">当前匹配 #{item.id} ↗</a>}
        </p>
      </div>
      {removing ? <p>解除后将恢复自动匹配，不会修改 Bangumi 收藏、观看进度或已有预约。</p> : <>
        <div className="match-search">
          <div>
            <div className="season-picker match-method" role="group" aria-label="匹配方式">
              <button type="button" disabled={saving} aria-pressed={!numberMode} onClick={() => {
                if (!numberMode) return;
                setNumberMode(false);
                setQuery(title);
                void search(title, true);
              }}>按片名搜</button>
              <button type="button" disabled={saving} aria-pressed={numberMode} onClick={() => {
                if (numberMode) return;
                reset();
                setNumberMode(true);
                setQuery('');
              }}>输入番号</button>
            </div>
            {!numberMode && original && <button type="button" className="ghost" disabled={saving} onClick={() => {
              const alternate = query === original ? title : original;
              setQuery(alternate);
              void search(alternate, true);
            }}>{query === original ? '用中文名搜' : '用原名搜'}</button>}
          </div>
          <form onSubmit={event => { event.preventDefault(); if (!loading && !saving) void search(query); }}>
            <input key={numberMode ? 'number' : 'title'} type="search" inputMode={numberMode ? 'numeric' : 'search'}
              aria-label={numberMode ? 'Bangumi 番号' : '片名、Bangumi 编号或链接'} autoFocus={numberMode}
              placeholder={numberMode ? '例如 718694' : '输入片名、编号或链接'}
              disabled={saving} value={query} onChange={event => { reset(); setQuery(event.target.value); }} />
            <button type="submit" className="secondary" disabled={!query.trim() || loading || saving}>
              <Search size={17} aria-hidden="true" />{numberMode ? '查询' : '搜索'}
            </button>
          </form>
        </div>
        {loading && <p role="status">{numberMode ? '正在核对 Bangumi 条目…' : '正在搜索 Bangumi…'}</p>}
        {results?.length === 0 && <p role="status">没有找到动画。试试原名、输入番号或粘贴 Bangumi 链接。</p>}
        {results && results.length > 0 && <div className="match-results">
          {results.map(result => {
            const current = item.id === result.id;
            const duplicate = taken.has(result.id);
            const selected = result.id === chosen?.id;
            return <div key={result.id} className="match-result">
              <button type="button" className="ghost" disabled={saving || duplicate || current}
                aria-pressed={selected} onClick={() => { setError(''); setChosen(result); }}>
                <span className="match-poster"><CoverImage src={result.image} /></span>
                <span className="match-info">
                  <strong>{displaySubjectName(result.name, result.nameCn)}</strong>
                  {result.name && result.nameCn && result.name !== result.nameCn && <span>{result.name}</span>}
                  <span className="match-meta">
                    <span>#{result.id}</span>
                    <span>{result.airDate || '日期待定'}</span>
                    {result.eps > 0 && <span>{result.eps} 集</span>}
                  </span>
                  {(current || duplicate) && <span>{current ? '当前匹配' : '已匹配同季其他作品'}</span>}
                </span>
                {selected && <Check size={18} aria-hidden="true" />}
              </button>
              <a href={`https://bgm.tv/subject/${result.id}`} target="_blank" rel="noreferrer"
                aria-label={`打开 Bangumi 条目 #${result.id}`}><ExternalLink size={16} /></a>
            </div>;
          })}
        </div>}
      </>}
    </div>
    <footer>
      {error ? <p role="alert">{error}</p> : !removing && <p>{chosen ? `已选 #${chosen.id} · ${displaySubjectName(chosen.name, chosen.nameCn)}`
        : numberMode ? '只填 bgm.tv/subject/ 后的数字。' : '选中条目后确认。匹配不会更改收藏。'}</p>}
      <div>
        {removing ? <button type="button" className="ghost" disabled={saving}
          onClick={() => { setRemoving(false); setError(''); }}>取消</button>
          : item.manualMatch && <button type="button" className="ghost" disabled={saving}
            onClick={() => { request.current?.abort(); setLoading(false); setRemoving(true); setError(''); }}>解除匹配</button>}
        <button type="button" disabled={disabled || saving || (!removing && !canMatch)} aria-busy={saving}
          onClick={() => void save()}>{removing ? '确认解除' : '确认匹配'}</button>
      </div>
    </footer>
  </dialog>;
}
