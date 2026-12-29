// @vitest-environment jsdom
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from '../../src/client/App.js';
import { markWatched } from '../../src/client/api.js';

const current = 'a'.repeat(64);
const next = 'b'.repeat(64);
const meta = document.createElement('meta');
meta.name = 'bwp-build';
meta.content = current;
beforeEach(() => { document.head.append(meta); });
afterEach(() => { meta.remove(); });

it.each([next, undefined])('never replays writes after a token refresh reveals another build (%s)', async buildId => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ error: 'Invalid local API token' }, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ authenticated: true, buildId }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetcher);
  await expect(markWatched(11)).rejects.toThrow('版本不一致');
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(new Headers(fetcher.mock.calls[0][1]?.headers).get('x-bwp-build')).toBe(current);
});

it('keeps the version guard active when the event stream refreshes a connected session', async () => {
  let buildId = current;
  let emit: () => void;
  vi.stubGlobal('EventSource', class {
    onmessage?: (event: { data: string }) => void;
    constructor() { emit = () => this.onmessage?.({ data: JSON.stringify({ type: 'error', subjectIds: [] }) }); }
    close() {}
  });
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/auth/status') return Response.json({ authenticated: true, buildId });
    if (url === '/api/dashboard') return Response.json({ pendingEpisodes: [], subjects: [] });
    if (url === '/api/backlog') return Response.json({ recent: [], active: [], completed: [] });
    if (url === '/api/sync/status') return Response.json({ state: 'idle' });
    throw new Error('Unexpected request: ' + url);
  });
  render(<App />);
  await screen.findByRole('tab', { name: '今日' });
  await waitFor(() => expect(emit).toBeTypeOf('function'));
  buildId = next;
  await act(async () => emit());
  expect(await screen.findByText(/后台服务版本不一致/)).toBeInTheDocument();
  expect(screen.queryByRole('tab', { name: '今日' })).not.toBeInTheDocument();
});
