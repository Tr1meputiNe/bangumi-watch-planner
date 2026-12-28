import { describe, expect, it, vi } from 'vitest';
import { createOAuthManager } from '../../src/server/oauth.js';
import { createBangumiClient } from '../../src/server/bangumi-client.js';

describe('OAuth session renewal across API requests', () => {
  it('renews once for concurrent 401 responses and recovers a delayed rejection without clearing the new login', async () => {
    const settings = new Map([['username', 'user'], ['access_token', 'old-access'], ['access_token_expires_at', String(Date.now() + 3600_000)]]);
    let refresh = 'old-refresh';
    const exchange = vi.fn(async () => Response.json({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 }));
    const auth = createOAuthManager({ clientId: 'app', clientSecret: 'secret', baseUrl: 'http://127.0.0.1:3777', fetch: exchange,
      settings: { get: async (key) => settings.get(key) ?? null, set: async (key, value) => { settings.set(key, value); } },
      tokenStore: { getRefreshToken: async () => refresh, setRefreshToken: async (value) => { refresh = value; }, deleteRefreshToken: async () => undefined }
    });
    const firstRejections: Array<() => void> = [];
    const api = vi.fn(async (_url: RequestInfo | URL, options?: RequestInit) => {
      if (new Headers(options?.headers).get('authorization') === 'Bearer old-access') {
        await new Promise<void>((resolve) => firstRejections.push(resolve));
        return new Response('', { status: 401 });
      }
      return Response.json({ id: 1, username: 'user', nickname: '' });
    });
    const client = createBangumiClient({ getAccessToken: () => auth.getAccessToken(), onUnauthorized: async (token) => { await auth.invalidateAccessToken!(token); }, fetch: api, userAgent: 'test' });
    const first = client.getMe();
    const second = client.getMe();
    const delayed = client.getMe();
    await vi.waitFor(() => expect(firstRejections).toHaveLength(3));
    firstRejections[0](); firstRejections[1]();
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    firstRejections[2]();
    await expect(delayed).resolves.toMatchObject({ id: 1 });
    expect(exchange).toHaveBeenCalledOnce();
    expect(refresh).toBe('new-refresh');
    expect(settings.get('access_token')).toBe('new-access');
    expect(await auth.getAuthStatus()).toMatchObject({ authenticated: true });
    expect(api).toHaveBeenCalledTimes(6);
  });
});
