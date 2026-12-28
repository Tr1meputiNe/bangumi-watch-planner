import { describe, expect, it, vi } from 'vitest';
import { createOAuthManager } from '../../src/server/oauth.js';

function oauthSession(overrides: { fetch?: typeof fetch; settings?: Record<string, string>; setRefreshToken?: (value: string) => Promise<void> } = {}) {
  const values = new Map(Object.entries({ username: 'user', auth_mode: 'oauth', access_token: 'old-access',
    access_token_expires_at: String(Date.now() + 15 * 60_000), ...overrides.settings }));
  const getRefreshToken = vi.fn(async () => 'old-refresh');
  const setRefreshToken = vi.fn(overrides.setRefreshToken ?? (async () => undefined));
  const fetch = overrides.fetch ?? vi.fn(async () => Response.json({ access_token: 'renewed-access', refresh_token: 'renewed-refresh', expires_in: 604800 }));
  const manager = createOAuthManager({ clientId: 'client', clientSecret: 'secret', baseUrl: 'http://127.0.0.1:3777', fetch,
    settings: { get: async (key) => values.get(key) ?? null, set: async (key, value) => { values.set(key, value); } },
    tokenStore: { getRefreshToken, setRefreshToken, deleteRefreshToken: vi.fn() } });
  return { manager, values, getRefreshToken, setRefreshToken, fetch };
}

describe('OAuth session checks during synchronization', () => {
  it('renews a nearly expired session when synchronization checks it', async () => {
    const { manager, values, fetch, setRefreshToken } = oauthSession();
    await manager.maintainSession!();
    expect(fetch).toHaveBeenCalledOnce();
    expect(setRefreshToken).toHaveBeenCalledWith('renewed-refresh');
    expect(values.get('access_token')).toBe('renewed-access');
    expect(await manager.getAuthStatus()).toMatchObject({ authMode: 'oauth', reauthorizationRequired: false, authenticated: true, expiresAt: expect.any(String) });
  });

  it('warms Keychain while a distant access expiry keeps foreground status independent of it', async () => {
    const { manager, getRefreshToken, fetch } = oauthSession({ settings: { access_token_expires_at: String(Date.now() + 2 * 3600_000) } });
    expect(await manager.getAuthStatus()).toMatchObject({ authenticated: true });
    expect(getRefreshToken).not.toHaveBeenCalled();
    await manager.maintainSession!();
    expect(getRefreshToken).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('shares one proactive renewal with a concurrent foreground request', async () => {
    let resolve!: (response: Response) => void;
    const fetch = vi.fn(() => new Promise<Response>((done) => { resolve = done; }));
    const { manager } = oauthSession({ fetch });
    const background = manager.maintainSession!();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    const foreground = manager.getAccessToken();
    resolve(Response.json({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 604800 }));
    await background;
    expect(await foreground).toBe('new-access');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('keeps valid access and does not flag reauthorization on a transient refresh error', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 503 }));
    const { manager, values } = oauthSession({ fetch });
    await expect(manager.maintainSession!()).rejects.toMatchObject({ statusCode: 502 });
    expect(values.get('access_token')).toBe('old-access');
    expect(await manager.getAuthStatus()).toMatchObject({ authenticated: true, reauthorizationRequired: false });
    expect(await manager.getAccessToken()).toBe('old-access');
  });

  it('lets a foreground waiter keep genuine unexpired access when proactive refresh fails', async () => {
    let release!: (response: Response) => void;
    const fetch = vi.fn(() => new Promise<Response>((resolve) => { release = resolve; }));
    const { manager } = oauthSession({ fetch });
    const background = manager.maintainSession!();
    const backgroundError = expect(background).rejects.toMatchObject({ statusCode: 502 });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    const foreground = manager.getAccessToken();
    const result = expect(foreground).resolves.toBe('old-access');
    release(new Response(null, { status: 503 }));
    await Promise.all([backgroundError, result]);
  });

  it.each(['success', 'invalid_grant'])('does not let an old OAuth %s overwrite a newer personal-token reconnect', async (result) => {
    let release!: (response: Response) => void;
    const expires = Math.floor(Date.now() / 1000) + 3600;
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (input.toString() === 'https://bgm.tv/oauth/access_token') return new Promise<Response>((resolve) => { release = resolve; });
      if (input.toString() === 'https://api.bgm.tv/v0/me') return Response.json({ id: 42, username: 'personal-user', nickname: 'Personal' });
      return Response.json({ user_id: 42, expires });
    });
    const { manager, values, setRefreshToken } = oauthSession({ fetch });
    const background = manager.maintainSession!();
    // Attach immediately so an unexpected stale failure is reported by the test.
    const done = expect(background).resolves.toBeUndefined();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await manager.setPersonalAccessToken!('new-personal-token');
    release(result === 'success'
      ? Response.json({ access_token: 'stale-oauth-access', refresh_token: 'stale-oauth-refresh', expires_in: 604800 })
      : Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await done;
    expect(values.get('access_token')).toBe('new-personal-token');
    expect(values.get('auth_mode')).toBe('personal');
    expect(values.get('reauthorization_required')).toBe('false');
    expect(await manager.getAuthStatus()).toMatchObject({ authenticated: true, authMode: 'personal', reauthorizationRequired: false });
    expect(await manager.getAccessToken()).toBe('new-personal-token');
    expect(setRefreshToken).not.toHaveBeenCalled();
  });

  it('stops retrying a definitively revoked refresh and asks for authorization after valid access ends', async () => {
    const fetch = vi.fn(async () => Response.json({ error: 'invalid_grant' }, { status: 400 }));
    const { manager, values } = oauthSession({ fetch });
    await expect(manager.maintainSession!()).rejects.toMatchObject({ statusCode: 401 });
    expect(await manager.getAuthStatus()).toMatchObject({ authenticated: true, reauthorizationRequired: true });
    await manager.maintainSession!();
    expect(fetch).toHaveBeenCalledOnce();
    values.set('access_token_expires_at', String(Date.now() - 1));
    expect(await manager.getAuthStatus()).toMatchObject({ authenticated: false, reauthorizationRequired: true });
    await expect(manager.getAccessToken()).rejects.toMatchObject({ statusCode: 401 });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('retains a remotely rotated refresh in memory until Keychain unlocks without issuing a second grant', async () => {
    let locked = true;
    const { manager, fetch, values, setRefreshToken } = oauthSession({ setRefreshToken: async () => {
      if (locked) throw Object.assign(new Error('Keychain temporarily unavailable'), { statusCode: 503 });
    } });
    await expect(manager.maintainSession!()).rejects.toMatchObject({ statusCode: 503 });
    expect(values.get('access_token')).toBe('old-access');
    expect(await manager.getAccessToken()).toBe('renewed-access');
    locked = false;
    await manager.maintainSession!();
    expect(fetch).toHaveBeenCalledOnce();
    expect(setRefreshToken).toHaveBeenLastCalledWith('renewed-refresh');
    expect(values.get('access_token')).toBe('renewed-access');
  });

  it('lets a foreground waiter use genuine rotated access when shared maintenance cannot persist Keychain', async () => {
    let resolve!: (response: Response) => void;
    const fetch = vi.fn(() => new Promise<Response>((done) => { resolve = done; }));
    const { manager } = oauthSession({ fetch, setRefreshToken: async () => { throw Object.assign(new Error('locked'), { statusCode: 503 }); } });
    const background = manager.maintainSession!();
    const backgroundFailure = expect(background).rejects.toMatchObject({ statusCode: 503 });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    const foreground = manager.getAccessToken();
    resolve(Response.json({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 604800 }));
    await backgroundFailure;
    expect(await foreground).toBe('new-access');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('never touches OAuth Keychain or refresh for a personal-token session', async () => {
    const { manager, getRefreshToken, fetch } = oauthSession({ settings: { auth_mode: 'personal' } });
    await manager.maintainSession!();
    expect(getRefreshToken).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(await manager.getAuthStatus()).toMatchObject({ authMode: 'personal', reauthorizationRequired: false });
  });
});
