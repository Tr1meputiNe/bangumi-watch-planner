// @vitest-environment jsdom
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { AnimeSearchPanel, useAnimeSearch } from '../../src/client/AnimeSearch.js';
import type { AnimeSearchResult } from '../../src/server/types.js';

const result: AnimeSearchResult = {
  id: 1, name: 'Anime', nameCn: '测试动画', image: 'cover.jpg', url: 'https://bgm.tv/subject/1',
  airDate: '2024-01-01', eps: 12, collectionType: null, watchAction: 'add', watchActionLabel: '加入补番',
  wishlistAction: 'add', wishlistActionLabel: '加入想看'
};

function Search() {
  const model = useAnimeSearch(vi.fn(), vi.fn(), vi.fn());
  return <AnimeSearchPanel model={model} disabled={false} />;
}

describe('AnimeSearchPanel', () => {
  it('names the cover link with the displayed title', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ results: [result] })));
    render(<Search />);
    await userEvent.type(screen.getByLabelText('搜索动画'), 'Anime{Enter}');
    expect(await screen.findByRole('link', { name: result.nameCn })).toHaveAttribute('href', result.url);
  });

  it.each(['加入想看', '加入补番'])('shows progress only on %s and locks both actions until the request finishes', async name => {
    let finish!: (response: Response) => void;
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ results: [result] }))
      .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    vi.stubGlobal('fetch', fetcher);
    render(<Search />);
    await userEvent.type(screen.getByLabelText('搜索动画'), 'Anime{Enter}');
    const selected = await screen.findByRole('button', { name });
    const other = screen.getByRole('button', { name: name === '加入想看' ? '加入补番' : '加入想看' });
    await userEvent.click(selected);
    expect(selected).toHaveAttribute('aria-busy', 'true');
    expect(other).not.toHaveAttribute('aria-busy', 'true');
    expect(selected).toBeDisabled();
    expect(other).toBeDisabled();
    await act(async () => finish(Response.json({ state: 'running' })));
    expect(selected).not.toHaveAttribute('aria-busy', 'true');
    expect(selected).toHaveTextContent(name === '加入想看' ? '已在想看' : '已在看');
  });
});
