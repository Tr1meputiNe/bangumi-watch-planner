import { useCallback, useRef, useState, type FormEvent } from 'react';
import type { AnimeSearchResult, SyncStatus } from '../server/types.js';
import { displaySubjectName, premiereLabel } from '../shared/format.js';
import { addSubjectToWatching, addSubjectToWishlist, resumeHeldSubject, searchAnime, startSubject } from './api.js';
import CoverImage from './CoverImage.js';
import { commitWithMotion, MotionValue, motionStyle } from './motion.js';

type SearchDestination = 'backlog' | 'wishlist';
type SearchState = { error: string | null; keyword: string; resultKeyword: string | null; results: AnimeSearchResult[] };

// The parent keeps search state across tab changes. Only a submitted keyword may be refreshed.
export function useAnimeSearch(
  onSyncStarted: (status: SyncStatus) => void,
  onChanged: () => Promise<void>,
  showError: (message: string) => void
) {
  const [search, setSearch] = useState<SearchState>({ error: null, keyword: '', resultKeyword: null, results: [] });
  const [pendingActions, setPendingActions] = useState(new Map<number, SearchDestination>());
  const [searching, setSearching] = useState(false);
  const actions = useRef(new Map<number, SearchDestination>());
  const request = useRef(0);
  const submittedKeyword = useRef('');
  const searchPending = useRef(false);
  const refreshAfterAction = useRef(false);

  const runSearch = useCallback(async (keyword: string, background: boolean) => {
    const version = ++request.current;
    if (!background) {
      submittedKeyword.current = keyword;
      refreshAfterAction.current = false;
      searchPending.current = Boolean(keyword);
      setSearching(Boolean(keyword));
      if (!keyword) {
        setSearch((current) => ({ ...current, error: null, resultKeyword: null, results: [] }));
        return;
      }
      setSearch((current) => ({ ...current, error: null }));
    }
    try {
      const results = await searchAnime(keyword);
      if (version !== request.current) return;
      commitWithMotion(() => {
        if (version !== request.current) return;
        setSearch((current) => ({ ...current, error: null, resultKeyword: keyword, results }));
        if (!background) {
          searchPending.current = false;
          setSearching(false);
        }
      });
    } catch (error) {
      if (version !== request.current) return;
      const message = error instanceof Error ? error.message : String(error);
      if (background) {
        setSearch((current) => ({ ...current, error: message }));
        showError(message);
      } else {
        setSearch((current) => ({ ...current, resultKeyword: keyword, error: message, results: [] }));
        searchPending.current = false;
        setSearching(false);
      }
    }
  }, [showError]);

  const refresh = useCallback(async () => {
    if (!submittedKeyword.current || searchPending.current) return;
    refreshAfterAction.current = actions.current.size > 0;
    if (refreshAfterAction.current) return;
    await runSearch(submittedKeyword.current, true);
  }, [runSearch]);

  function onSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const keyword = search.keyword.trim();
    if (searchPending.current && submittedKeyword.current === keyword) return;
    return runSearch(keyword, false);
  }

  async function onAction(result: AnimeSearchResult, destination: SearchDestination) {
    if (searchPending.current || actions.current.has(result.id)) return;
    if (destination === 'backlog' && !result.watchAction) return;
    if (destination === 'wishlist' && !result.wishlistAction) return;
    actions.current.set(result.id, destination);
    setPendingActions(new Map(actions.current));
    const keyword = submittedKeyword.current;
    request.current += 1;
    const optimisticResult: AnimeSearchResult = destination === 'backlog'
      ? {
          ...result,
          collectionType: 3,
          watchAction: null,
          watchActionLabel: '已在看',
          wishlistAction: null,
          wishlistActionLabel: '已在看'
        }
      : {
          ...result,
          collectionType: 1,
          watchAction: null,
          wishlistAction: null,
          wishlistActionLabel: '已在想看'
        };
    // Apply immediately so a delayed transition cannot overwrite a fast rejection.
    setSearch((current) => ({
      ...current,
      error: null,
      results: current.results.map((item) => item.id === result.id ? optimisticResult : item)
    }));

    try {
      let backgroundStatus: SyncStatus | null = null;
      if (destination === 'wishlist') {
        backgroundStatus = await addSubjectToWishlist(result.id);
        setSearch((current) => ({
          ...current,
          results: current.results.map((item) => item.id === result.id
            ? {
                ...item,
                watchAction: result.watchAction === 'add' ? 'start' : result.watchAction,
                watchActionLabel: result.watchActionLabel
              }
            : item)
        }));
      } else {
        if (result.watchAction === 'add') backgroundStatus = await addSubjectToWatching(result.id);
        if (result.watchAction === 'start') backgroundStatus = await startSubject(result.id);
        if (result.watchAction === 'resume') await resumeHeldSubject(result.id);
      }
      if (backgroundStatus) {
        onSyncStarted(backgroundStatus);
        return;
      }
      await onChanged();
    } catch (error) {
      if (keyword === submittedKeyword.current) {
        setSearch((current) => ({
          ...current,
          error: error instanceof Error ? error.message : String(error),
          results: current.results.map((item) => item.id === result.id ? result : item)
        }));
      } else showError(error instanceof Error ? error.message : String(error));
    } finally {
      actions.current.delete(result.id);
      setPendingActions(new Map(actions.current));
      if (refreshAfterAction.current && !actions.current.size) void refresh();
    }
  }

  return { search, setSearch, searching, pendingActions, onSearch, onAction, refresh };
}

export function AnimeSearchPanel({ model, disabled }: { model: ReturnType<typeof useAnimeSearch>; disabled: boolean }) {
  const { search, setSearch, searching, pendingActions, onSearch, onAction } = model;
  return (
    <section className="panel anime-search-panel" aria-label="添加动画">
      <div className="panel-title compact">
        <h2>搜索动画</h2>
        <strong><MotionValue value={search.results.length}>{search.results.length > 0 ? `${search.results.length} 个结果` : 'Bangumi 全站'}</MotionValue></strong>
      </div>
      <div className="add-subject">
        <form className="anime-search-form" onSubmit={(event) => void onSearch(event)}>
          <input
            aria-label="搜索动画"
            value={search.keyword}
            onChange={(event) => setSearch((current) => ({ ...current, keyword: event.target.value }))}
            placeholder="番名、中文名或原名"
            disabled={disabled}
          />
          <button
            type="submit"
            disabled={disabled || searching || !search.keyword.trim()}
            aria-busy={searching}
          >
            {searching ? '搜索中' : '搜索'}
          </button>
        </form>
        {search.error ? <p className="search-error" role="alert">{search.error}</p> : null}
        {!search.error && !searching && search.resultKeyword !== null && search.results.length === 0 ? (
          <p className="empty" role="status">没有找到“{search.resultKeyword}”，试试其他名称。</p>
        ) : null}
        {search.results.length > 0 ? (
          <div className="search-results">
            {search.results.map((result, index) => (
              <article key={result.id} className="search-result motion-item" style={motionStyle(index, `search-result-${result.id}`)}>
                <a href={result.url} target="_blank" rel="noreferrer" aria-label={displaySubjectName(result.name, result.nameCn)}>
                  <CoverImage src={result.image} />
                </a>
                <div>
                  <strong>{displaySubjectName(result.name, result.nameCn)}</strong>
                  <p>{premiereLabel(result) || '日期待定'} · {result.eps ? `${result.eps} 集` : '总集数未知'}</p>
                </div>
                {!result.watchAction && !result.wishlistAction && result.collectionType !== 3 && result.watchActionLabel === result.wishlistActionLabel ? (
                  <span className="status-pill search-collection-status" data-seen={result.collectionType === 2}>{result.watchActionLabel}</span>
                ) : <div className="search-result-actions">
                  <button
                    type="button"
                    onClick={() => void onAction(result, 'backlog')}
                    disabled={!result.watchAction || disabled || searching || pendingActions.has(result.id)}
                    aria-busy={pendingActions.get(result.id) === 'backlog'}
                  >
                    {result.watchActionLabel}
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => void onAction(result, 'wishlist')}
                    disabled={!result.wishlistAction || disabled || searching || pendingActions.has(result.id)}
                    aria-busy={pendingActions.get(result.id) === 'wishlist'}
                  >
                    {result.wishlistActionLabel}
                  </button>
                </div>}
              </article>
            ))}
          </div>
        ) : null}
      </div>
    </section>
  );
}
