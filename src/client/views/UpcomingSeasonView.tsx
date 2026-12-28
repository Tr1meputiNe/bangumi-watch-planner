import { useEffect, useRef, useState } from 'react';
import { addSubjectToWishlist, addUpcomingToWishlist, getUpcomingSeason } from '../api.js';
import { ExternalLink, Link2, Pencil } from 'lucide-react';
import SeasonMatchDialog from '../SeasonMatchDialog.js';
import CoverImage from '../CoverImage.js';
import type { SeasonOffset, SyncStatus, UpcomingSeasonData, UpcomingSeasonItem } from '../../server/types.js';
import { displaySubjectName } from '../../shared/format.js';
import { todayInShanghai } from '../../shared/date.js';
import { commitWithMotion, MotionValue, motionStyle } from '../motion.js';
import '../secondary-views.css';

type UpcomingSeasonViewProps = {
  disabled: boolean;
  refreshVersion: number;
  onSyncStarted(status: SyncStatus): void;
  onError(message: string): void;
};

const seasons = [[-1, '上季'], [0, '本季'], [1, '下季'], [2, '再下一季']] as const;
const emptyData: UpcomingSeasonData = { seasonKey: '', available: true, items: [] };

export default function UpcomingSeasonView({ disabled, refreshVersion, onSyncStarted, onError }: UpcomingSeasonViewProps) {
  const [offset, setOffset] = useState<SeasonOffset>(1);
  const currentOffset = useRef<SeasonOffset>(1);
  const [query, setQuery] = useState('');
  const [unmatchedOnly, setUnmatchedOnly] = useState(false);
  const [editing, setEditing] = useState<UpcomingSeasonItem | null>(null);
  const [notice, setNotice] = useState('');
  const [data, setData] = useState<UpcomingSeasonData>(emptyData);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retryVersion, setRetryVersion] = useState(0);
  const requestSequence = useRef(0);
  const pendingMutations = useRef(new Map<number, UpcomingSeasonItem>());

  useEffect(() => {
    let refresh: number | undefined;
    void loadUpcoming();

    async function loadUpcoming() {
      const sequence = ++requestSequence.current;
      setLoading(true);
      setLoadError(null);
      try {
        const result = await getUpcomingSeason(offset);
        if (sequence === requestSequence.current) {
          if (result.matching) refresh = window.setTimeout(() => void loadUpcoming(), 8_000);
          commitWithMotion(() => {
            if (sequence === requestSequence.current) setData({
              ...result,
              items: result.items.map((item) => item.id && pendingMutations.current.has(item.id) ? scheduledItem(item, offset) : item)
            });
          });
        }
      } catch (error) {
        if (sequence === requestSequence.current) {
          const message = error instanceof Error ? error.message : String(error);
          setLoadError(message);
          onError(message);
        }
      } finally {
        if (sequence === requestSequence.current) setLoading(false);
      }
    }
    return () => { window.clearTimeout(refresh); requestSequence.current += 1; };
  }, [offset, onError, refreshVersion, retryVersion]);

  async function schedule(item: UpcomingSeasonItem) {
    const id = item.id;
    if (!id || !item.action || disabled || pendingMutations.current.has(id)) return;
    const previous = item;
    requestSequence.current += 1;
    pendingMutations.current.set(id, item);
    setLoading(false);
    commitWithMotion(() => setData((current) => ({
      ...current,
      items: current.items.map((candidate) => candidate.id === item.id ? scheduledItem(candidate, offset) : candidate)
    })));

    try {
      onSyncStarted(await (offset === 1 ? addUpcomingToWishlist(id) : addSubjectToWishlist(id)));
    } catch (error) {
      if (pendingMutations.current.has(id) && currentOffset.current === offset) {
        commitWithMotion(() => setData((current) => ({
          ...current,
          items: current.items.map((candidate) => candidate.id === item.id ? previous : candidate)
        })));
      }
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      pendingMutations.current.delete(id);
      if (currentOffset.current === offset) {
        requestSequence.current += 1;
        setLoading(false);
      }
    }
  }

  function selectSeason(value: SeasonOffset) {
    if (value === offset) return;
    currentOffset.current = value;
    requestSequence.current += 1;
    setQuery('');
    setLoadError(null);
    setData(emptyData);
    setLoading(true);
    setOffset(value);
    setUnmatchedOnly(false);
    setEditing(null);
    setNotice('');
  }

  function matched(subjectId: number | null) {
    if (!editing || currentOffset.current !== offset) return;
    const title = displaySubjectName(editing.name, editing.nameCn);
    requestSequence.current += 1;
    setEditing(null);
    setNotice(subjectId ? `《${title}》已匹配 Bangumi #${subjectId}。` : `《${title}》已解除手动匹配。`);
    setRetryVersion(v => v + 1);
  }

  const filter = query.trim().toLowerCase();
  const filtered = filter ? data.items.filter((item) => (item.name + ' ' + item.nameCn).toLowerCase().includes(filter)) : data.items;
  const unmatched = filtered.filter(item => item.id === null);
  const items = unmatchedOnly ? unmatched : filtered;
  const currentQuarter = data.seasonKey
    ? Number(data.seasonKey.at(-1)) - 1 - offset
    : Math.floor((Number(todayInShanghai().slice(5, 7)) - 1) / 3);

  return (
    <section className="wishlist-panel upcoming-season-panel secondary-page" aria-label="下季新番" aria-busy={loading}>
      <header className="wishlist-hero">
        <div className="season-title">
          <h1>{data.seasonKey ? seasonLabel(data.seasonKey) : seasons[offset + 1][1]}新番</h1>
          {data.seasonKey ? <MotionValue value={items.length} className="wishlist-count">{items.length} 部</MotionValue> : null}
        </div>
        {data.sourceUrl ? <a className="season-source" target="_blank" rel="noreferrer" href={data.sourceUrl}>Yuc 新番表 ↗</a> : null}
      </header>
      <div className="season-toolbar">
        <div className="season-picker" role="group" aria-label="选择季度">
          {seasons.map(([value, label]) => (
            <button key={value} type="button" aria-pressed={offset === value} onClick={() => selectSeason(value)}>
              {label}<span>{((currentQuarter + value + 4) % 4) * 3 + 1}月</span>
            </button>
          ))}
        </div>
        <div className="season-filters">
          <input type="search" aria-label="筛选本页新番" placeholder="搜索片名" value={query} onChange={(event) => setQuery(event.target.value)} />
          {(unmatchedOnly || data.items.some(item => item.id === null)) && <button type="button" className="ghost"
            aria-pressed={unmatchedOnly} onClick={() => setUnmatchedOnly(!unmatchedOnly)}>
            未匹配 <span>{unmatched.length}</span>
          </button>}
        </div>
      </div>

      {notice && <div role="status" className="secondary-status secondary-notice">
        <span>{notice}</span>
        <button type="button" className="ghost" onClick={() => { setNotice(''); setUnmatchedOnly(false); }}>
          {unmatchedOnly ? '查看全部' : '关闭提示'}
        </button>
      </div>}
      {editing && <SeasonMatchDialog item={editing} season={seasonLabel(editing.seasonKey)}
        disabled={disabled || !!data.stale} items={data.items} onSaved={matched} onClose={() => setEditing(null)} />}
      {loadError ? <div className="notice error secondary-notice" role="alert"><span>{loadError}</span><button type="button" className="secondary" onClick={() => setRetryVersion((value) => value + 1)}>重试下季新番</button></div> : null}
      {loading && !data.items.length ? <div className="empty" role="status">正在读取 Yuc 新番表…</div> : null}
      {data.matching && data.items.length ? <p className="secondary-status" role="status">正在匹配 Bangumi 条目，匹配后可直接加入想看。</p> : null}
      {data.stale && !loadError ? <div className="secondary-status secondary-notice" role="status">
        <span>Yuc 暂未返回本季数据，正在显示上次获取的片单。</span>
        <button type="button" className="ghost" disabled={loading} onClick={() => setRetryVersion((value) => value + 1)}>重新获取</button>
      </div> : null}
      {!loading && !loadError && !data.available ? <div className="empty secondary-notice"><span>Yuc 新番列表暂时不可用，请稍后重试。</span><button type="button" className="secondary" onClick={() => setRetryVersion((value) => value + 1)}>重试下季新番</button></div> : null}
      {!loading && !loadError && data.available && data.items.length === 0 ? <div className="empty">Yuc 暂未公布这一季的新番。</div> : null}
      {data.items.length > 0 && !items.length && <div className="empty">
        {unmatchedOnly ? '没有待匹配的新番。' : '本季没有匹配的片名。'}
      </div>}
      {items.length > 0 ? (
        <div className="upcoming-day-groups">
          {groupByWeekday(items).map((group) => (
            <section key={group.key} className="upcoming-day-group" aria-label={group.label}>
              <header className="upcoming-day-heading">
                <h2>{group.label}</h2>
                <span>{group.items.length} 部</span>
              </header>
              <div className="wishlist-list">
                {group.items.map((item, index) => (
                  <article key={item.matchKey || item.nameCn || item.name} className="wishlist-item motion-item" style={motionStyle(index, `season-${group.key}-${index}`)}>
                    <a className="wishlist-cover" href={item.url} target="_blank" rel="noreferrer" aria-label={displaySubjectName(item.name, item.nameCn)}>
                      <CoverImage src={item.image} fallback="暂无封面" />
                    </a>
                    <div className="wishlist-details">
                      <a className="wishlist-title" href={item.url} target="_blank" rel="noreferrer" title={displaySubjectName(item.name, item.nameCn)}>{displaySubjectName(item.name, item.nameCn)}</a>
                      <p className="wishlist-meta">
                        <span className="wishlist-season is-current">{item.sourceType || '类型未定'}</span>
                        <span>{formatPremiere(item)}</span>
                      </p>
                    </div>
                    {item.id === null ? (
                      <div className="season-match-actions">
                        {item.matchKey && <button type="button" className="secondary" disabled={disabled || data.stale}
                          aria-haspopup="dialog" onClick={() => setEditing(item)}>手动匹配</button>}
                        <a className="season-search-link" href={item.url} target="_blank" rel="noreferrer"
                          aria-label={item.actionLabel} title={item.actionLabel}>
                          {item.matchKey ? <ExternalLink size={16} aria-hidden="true" /> : item.actionLabel}
                        </a>
                      </div>
                    ) : (
                      <>
                        {item.manualMatch && item.matchKey && <button type="button" className="season-edit-match"
                          aria-label={`修改匹配，Bangumi #${item.id}`} aria-haspopup="dialog"
                          disabled={disabled || data.stale || pendingMutations.current.has(item.id)} onClick={() => setEditing(item)}>
                          <Link2 size={14} aria-hidden="true" />已匹配<Pencil size={12} aria-hidden="true" />
                        </button>}
                        <button type="button" disabled={disabled || item.action === null} onClick={() => void schedule(item)}>
                          {item.actionLabel}
                        </button>
                      </>
                    )}
                  </article>
                ))}
              </div>
            </section>
          ))}
        </div>
      ) : null}
    </section>
  );
}

const weekdayLabels = ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日'];

function scheduledItem(item: UpcomingSeasonItem, offset: SeasonOffset): UpcomingSeasonItem {
  if (offset !== 1) return { ...item, collectionType: 1, action: null, actionLabel: '已在想看' };
  return { ...item, collectionType: 1, action: null, actionLabel: '已安排开季在看', autoWatch: true };
}

function groupByWeekday(items: UpcomingSeasonItem[]) {
  const groups = new Map<number, UpcomingSeasonItem[]>();
  for (const item of items) {
    const key = item.extra ? 9 : item.airWeekday && item.airWeekday >= 1 && item.airWeekday <= 7 ? item.airWeekday : 8;
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a - b)
    .map(([key, groupItems]) => ({ key, label: key === 9 ? '其他新番' : weekdayLabels[key - 1] ?? '时间待定', items: groupItems }));
}

function formatPremiere(item: UpcomingSeasonItem): string {
  const [, month, day] = item.normalPremiereDate.match(/^\d{4}-(\d{2})-(\d{2})$/) ?? [];
  if (!month || !day) return item.airTime ? `首播日期待定 · ${item.airTime}` : '常规播出时间待定';
  return `首播 ${Number(month)}月${Number(day)}日 · ${item.airTime || '时间待定'}`;
}

function seasonLabel(seasonKey: string): string {
  const [, year, quarter] = seasonKey.match(/^(\d{4})Q([1-4])$/) ?? [];
  if (!year || !quarter) return '下季度';
  return `${year} ${['冬', '春', '夏', '秋'][Number(quarter) - 1]}季`;
}
