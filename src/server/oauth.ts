import { randomBytes } from 'node:crypto';
import type { OAuthManager } from './types.js';

type SettingsStore = {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
};

type RefreshTokenStore = {
  getRefreshToken(): Promise<string | null>;
  setRefreshToken(value: string): Promise<unknown>;
  deleteRefreshToken(): Promise<unknown>;
};

type OAuthDeps = {
  clientId: string;
  clientSecret: string;
  baseUrl: string;
  getCredentials?: () => Promise<{ clientId: string; clientSecret: string }>;
  randomState?: () => string;
  fetch?: typeof fetch;
  settings: SettingsStore;
  tokenStore: RefreshTokenStore;
  getLaunchAgentInstalled?: () => Promise<boolean>;
  notificationsEnabled?: () => Promise<boolean>;
  runtimePlatform?: 'macOS' | 'Windows' | 'Linux' | 'Other';
};

type TokenResponse = {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  token_type: string;
};

const ACCESS_TOKEN = 'access_token';
const ACCESS_TOKEN_EXPIRES_AT = 'access_token_expires_at';
const AUTH_MODE = 'auth_mode';
const OAUTH_STATE = 'oauth_state';
const USERNAME = 'username';
const NICKNAME = 'nickname';
const LAST_SYNC_AT = 'last_sync_at';
const REAUTHORIZATION_REQUIRED = 'reauthorization_required';
const RENEW_WINDOW_MS = 30 * 60_000;

export function createOAuthManager(deps: OAuthDeps): OAuthManager {
  const fetchImpl = deps.fetch ?? fetch;
  const randomState = deps.randomState ?? (() => randomBytes(24).toString('hex'));
  const redirectUri = `${deps.baseUrl.replace(/\/$/, '')}/auth/callback`;
  let accessTokenRequest: Promise<string> | null = null;
  let authRevision = 0;
  let pendingToken: { token: TokenResponse; expiresAt: number; revision: number } | null = null;

  async function exchangeToken(params: Record<string, string>, revision: number): Promise<TokenResponse> {
    const response = await fetchImpl('https://bgm.tv/oauth/access_token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams(params),
      signal: AbortSignal.timeout(15_000)
    }).catch((error: unknown) => {
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw oauthError('Bangumi 登录服务响应超时，请稍后重试', 502);
      }
      throw oauthError('Bangumi 登录服务暂时不可用，请稍后重试', 502);
    });

    if (!response.ok) {
      if (params.grant_type === 'refresh_token' && response.status === 400) {
        const details = await response.json().catch(() => null) as { error?: unknown } | null;
        if (details?.error === 'invalid_grant' && revision === authRevision) {
          await deps.settings.set(REAUTHORIZATION_REQUIRED, 'true');
          throw oauthError('Bangumi 授权已失效，请重新授权', 401);
        }
      }
      throw oauthError(
        response.status >= 500
          ? 'Bangumi 登录服务暂时不可用，请稍后重试'
          : 'Bangumi 授权已失效，请重新登录',
        response.status >= 500 ? 502 : 400
      );
    }

    return (await response.json()) as TokenResponse;
  }

  async function getCredentials(): Promise<{ clientId: string; clientSecret: string }> {
    const saved = await deps.getCredentials?.();
    return {
      clientId: deps.clientId || saved?.clientId || '',
      clientSecret: deps.clientSecret || saved?.clientSecret || ''
    };
  }

  async function assertConfigured(): Promise<{ clientId: string; clientSecret: string }> {
    const credentials = await getCredentials();
    if (!credentials.clientId || !credentials.clientSecret) {
      throw oauthError('填写 Bangumi App ID 和 App Secret 后再连接 Bangumi', 400);
    }
    return credentials;
  }

  async function storeToken(token: TokenResponse, revision: number): Promise<void> {
    if (revision !== authRevision) return;
    if (!token.access_token || !Number.isFinite(token.expires_in) || token.expires_in <= 0) {
      throw oauthError('Bangumi 登录服务返回了无效凭据，请稍后重试', 502);
    }
    // Keep a rotated refresh only in process memory until secure persistence succeeds.
    // Retrying the old refresh after a successful remote rotation can revoke the session.
    pendingToken = { token, expiresAt: Date.now() + token.expires_in * 1000 - 60_000, revision };
    await persistPendingToken();
  }

  async function persistPendingToken(): Promise<void> {
    const pending = pendingToken;
    if (!pending) return;
    const current = () => pendingToken === pending && pending.revision === authRevision;
    if (!current()) return;
    if (pending.token.refresh_token) await deps.tokenStore.setRefreshToken(pending.token.refresh_token);
    if (!current()) return;
    await deps.settings.set(ACCESS_TOKEN, pending.token.access_token);
    if (!current()) return;
    await deps.settings.set(ACCESS_TOKEN_EXPIRES_AT, String(pending.expiresAt));
    if (!current()) return;
    await deps.settings.set(AUTH_MODE, 'oauth');
    if (!current()) return;
    await deps.settings.set(REAUTHORIZATION_REQUIRED, 'false');
    if (pendingToken === pending) pendingToken = null;
  }

  async function loadAccessToken(proactive = false): Promise<string> {
    const revision = authRevision;
    if (pendingToken) {
      try { await persistPendingToken(); } catch (error) {
        if (!proactive && pendingToken && pendingToken.expiresAt > Date.now()) return pendingToken.token.access_token;
        throw error;
      }
    }
    const accessToken = await getCachedAccessToken();
    if (await deps.settings.get(AUTH_MODE) === 'personal') {
      if (accessToken) return accessToken;
      throw oauthError('个人令牌已失效，请重新连接 Bangumi', 401);
    }
    if (await deps.settings.get(REAUTHORIZATION_REQUIRED) === 'true') {
      if (accessToken) return accessToken;
      throw oauthError('Bangumi 授权已失效，请重新授权', 401);
    }
    if (accessToken && !proactive) return accessToken;

    // Proactive reads warm Keychain's in-memory fallback while it is available,
    // even when foreground auth/status needs only the still-valid access token.
    const refreshToken = await deps.tokenStore.getRefreshToken();
    const expiresAt = Number(await deps.settings.get(ACCESS_TOKEN_EXPIRES_AT));
    if (accessToken && expiresAt > Date.now() + RENEW_WINDOW_MS) return accessToken;
    if (!refreshToken) {
      if (accessToken) return accessToken;
      throw oauthError('Bangumi 尚未登录', 401);
    }

    const credentials = await assertConfigured();
    let token: TokenResponse;
    try {
      token = await exchangeToken({
        grant_type: 'refresh_token',
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        refresh_token: refreshToken,
        redirect_uri: redirectUri
      }, revision);
    } catch (error) {
      const current = revision !== authRevision ? await getCachedAccessToken() : null;
      if (current) return current;
      throw error;
    }
    if (revision !== authRevision) {
      const current = await getCachedAccessToken();
      if (current) return current;
      throw oauthError('登录状态已更新，请稍后重试', 409);
    }
    try { await storeToken(token, revision); } catch (error) {
      if (!proactive && pendingToken && pendingToken.expiresAt > Date.now()) return pendingToken.token.access_token;
      throw error;
    }
    if (revision !== authRevision) {
      const current = await getCachedAccessToken();
      if (current) return current;
      throw oauthError('登录状态已更新，请稍后重试', 409);
    }
    return token.access_token;
  }

  async function getCachedAccessToken(): Promise<string | null> {
    if (pendingToken && pendingToken.expiresAt > Date.now()) return pendingToken.token.access_token;
    const [accessToken, expiresAtValue] = await Promise.all([
      deps.settings.get(ACCESS_TOKEN),
      deps.settings.get(ACCESS_TOKEN_EXPIRES_AT)
    ]);
    const expiresAt = Number(expiresAtValue);
    return accessToken && Number.isFinite(expiresAt) && expiresAt > Date.now() ? accessToken : null;
  }

  function requestAccessToken(proactive = false): Promise<string> {
    accessTokenRequest ??= loadAccessToken(proactive).finally(() => { accessTokenRequest = null; });
    return accessTokenRequest;
  }

  return {
    async setPersonalAccessToken(value) {
      const accessToken = value.trim();
      if (!/^[\x21-\x7e]{8,2048}$/.test(accessToken)) {
        throw oauthError('请粘贴完整的个人令牌', 400);
      }
      const signal = AbortSignal.timeout(15_000);
      try {
        const [userResponse, tokenResponse] = await Promise.all([
          fetchImpl('https://api.bgm.tv/v0/me', {
            headers: { Authorization: `Bearer ${accessToken}`, 'User-Agent': 'bangumi-watch-planner/1.4.0' },
            redirect: 'error', signal
          }),
          fetchImpl('https://bgm.tv/oauth/token_status', {
            method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ access_token: accessToken }), redirect: 'error', signal
          })
        ]);
        if (!userResponse.ok || !tokenResponse.ok) {
          const invalid = [userResponse.status, tokenResponse.status].some((status) => status === 400 || status === 401 || status === 403);
          throw oauthError(invalid ? '个人令牌无效或已过期，请重新生成' : 'Bangumi 暂时无法连接，请稍后重试', invalid ? 400 : 502);
        }
        const user = await userResponse.json() as { id?: unknown; username?: unknown; nickname?: unknown };
        const token = await tokenResponse.json() as { expires?: unknown; user_id?: unknown };
        const expires = Number(token.expires);
        if (!Number.isSafeInteger(user.id) || Number(user.id) <= 0 || typeof user.username !== 'string' || !user.username.trim()
          || !Number.isFinite(expires) || expires * 1000 <= Date.now() || Number(token.user_id) !== user.id) {
          throw oauthError('个人令牌无效或已过期，请重新生成', 400);
        }
        // Only persist after both identity and the real remote expiry are verified.
        authRevision += 1;
        pendingToken = null;
        await deps.settings.set(ACCESS_TOKEN, accessToken);
        await deps.settings.set(ACCESS_TOKEN_EXPIRES_AT, String(expires * 1000));
        await deps.settings.set(AUTH_MODE, 'personal');
        await deps.settings.set(USERNAME, user.username);
        await deps.settings.set(NICKNAME, typeof user.nickname === 'string' ? user.nickname : user.username);
        await deps.settings.set(REAUTHORIZATION_REQUIRED, 'false');
      } catch (error) {
        if (error instanceof Error && 'expose' in error) throw error;
        throw oauthError(signal.aborted ? 'Bangumi 连接超时，请稍后重试' : 'Bangumi 暂时无法连接，请稍后重试', 502);
      }
    },

    async invalidateAccessToken(rejectedToken) {
      const rejectedPending = pendingToken && (!rejectedToken || pendingToken.token.access_token === rejectedToken);
      if (rejectedPending && pendingToken) pendingToken.expiresAt = 0;
      const current = await deps.settings.get(ACCESS_TOKEN);
      if (rejectedToken && rejectedToken !== current && !rejectedPending) return;
      await deps.settings.set(ACCESS_TOKEN, '');
      await deps.settings.set(ACCESS_TOKEN_EXPIRES_AT, '');
    },

    async createAuthorizationUrl() {
      const credentials = await assertConfigured();
      const state = randomState();
      await deps.settings.set(OAUTH_STATE, state);

      const url = new URL('https://bgm.tv/oauth/authorize');
      url.searchParams.set('client_id', credentials.clientId);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('state', state);
      return url;
    },

    async handleCallback(code, state) {
      const credentials = await assertConfigured();
      const expectedState = await deps.settings.get(OAUTH_STATE);
      if (!expectedState || expectedState !== state) {
        throw oauthError('Bangumi 登录链接已失效，请重新登录', 400);
      }

      const revision = authRevision;
      const token = await exchangeToken({
        grant_type: 'authorization_code',
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        code,
        redirect_uri: redirectUri,
        state
      }, revision);
      if (revision !== authRevision) return;
      const confirmedRevision = ++authRevision;
      await storeToken(token, confirmedRevision);
      if (confirmedRevision !== authRevision) return;
      await deps.settings.set(OAUTH_STATE, '');
    },

    getAccessToken() {
      return requestAccessToken().catch(async (error) => {
        const accessToken = await getCachedAccessToken();
        if (accessToken) return accessToken;
        throw error;
      });
    },

    async maintainSession() {
      if (!pendingToken && (await deps.settings.get(AUTH_MODE) === 'personal' || !await deps.settings.get(USERNAME))) return;
      await requestAccessToken(true);
    },

    async getAuthStatus() {
      const [username, nickname, lastSyncAt, accessToken, launchAgentInstalled, notificationsEnabled, credentials, savedMode, reauthorization, savedExpiry] = await Promise.all([
        deps.settings.get(USERNAME),
        deps.settings.get(NICKNAME),
        deps.settings.get(LAST_SYNC_AT),
        getCachedAccessToken(),
        deps.getLaunchAgentInstalled?.() ?? Promise.resolve(false),
        deps.notificationsEnabled?.() ?? Promise.resolve(true),
        getCredentials(),
        deps.settings.get(AUTH_MODE),
        deps.settings.get(REAUTHORIZATION_REQUIRED),
        deps.settings.get(ACCESS_TOKEN_EXPIRES_AT)
      ]);
      const mode = pendingToken ? 'oauth' : savedMode === 'personal' ? 'personal' : 'oauth';
      const reauthorizationRequired = !pendingToken && reauthorization === 'true';
      const expiresAt = pendingToken?.expiresAt ?? Number(savedExpiry);
      // A valid access token (or personal-token login) does not need Keychain access.
      // Temporary Keychain unavailability must not turn an otherwise valid session into a logout.
      const refreshToken = !accessToken && !reauthorizationRequired && username && mode !== 'personal'
        ? await deps.tokenStore.getRefreshToken()
        : null;

      return {
        authenticated: Boolean(username && (accessToken || (!reauthorizationRequired && mode !== 'personal' && refreshToken))),
        authMode: mode,
        reauthorizationRequired,
        expiresAt: Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt <= 8.64e15 ? new Date(expiresAt).toISOString() : null,
        username,
        nickname,
        lastSyncAt,
        configured: Boolean(credentials.clientId && credentials.clientSecret),
        oauthClientId: credentials.clientId || null,
        callbackUrl: redirectUri,
        notificationsEnabled,
        launchAgentInstalled,
        ...(deps.runtimePlatform ? { runtimePlatform: deps.runtimePlatform } : {})
      };
    }
  };
}

function oauthError(message: string, statusCode: number): Error {
  return Object.assign(new Error(message), { statusCode, expose: true });
}
