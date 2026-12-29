import { useState } from 'react';
import type { AuthStatus } from '../server/types.js';

export type PendingAuthAction = 'oauth' | 'token';

export function ConnectionStatus({ error, waitingForManager, onRetry }: {
  error: string | null;
  waitingForManager?: boolean;
  onRetry(): Promise<void>;
}) {
  const title = error ? '无法连接' : waitingForManager ? '等待连接 Bangumi' : '正在连接';
  const message = waitingForManager ? '请在管理设备上连接 Bangumi，再刷新此页。' : '正在检查 Bangumi 登录状态。';
  return (
    <main className="bangumi-login-shell">
      <section className="panel bangumi-login-card" aria-label={title}>
        <img className="bangumi-login-mark" src="/planner.svg" alt="" width="48" height="48" />
        <div>
          <h1>{title}</h1>
          <p>{error || message}</p>
        </div>
        {(error || waitingForManager) && <button type="button" onClick={() => void onRetry()}>
          {waitingForManager ? '刷新连接状态' : '重试'}
        </button>}
      </section>
    </main>
  );
}

export function BangumiLogin({
  auth,
  error,
  disabled,
  pendingAction,
  onSaveOAuth,
  onSaveToken
}: {
  auth: AuthStatus;
  error: string | null;
  disabled: boolean;
  pendingAction: PendingAuthAction | null;
  onSaveOAuth(clientId: string, clientSecret: string): Promise<void>;
  onSaveToken(accessToken: string): Promise<void>;
}) {
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  return (
    <main className="bangumi-login-shell">
      <section className="panel bangumi-login-card" aria-label="Bangumi 登录">
        <header className="bangumi-login-header">
          <img className="bangumi-login-mark" src="/planner.svg" alt="" width="48" height="48" />
          <h1>连接 Bangumi</h1>
        </header>
        <p className="bangumi-login-description">
          获取个人令牌，粘贴后即可连接。
        </p>
        {error ? <p className="search-error" role="alert">{error}</p> : null}
        <PersonalTokenForm disabled={disabled} pending={pendingAction === 'token'} onSave={onSaveToken} />
        <details className="bangumi-login-options">
          <summary>使用 OAuth 登录</summary>
          {auth.configured === false ? (
          <>
            <div className="oauth-guide">
              <a href="https://bgm.tv/dev" target="_blank" rel="noreferrer">打开 Bangumi 开发者平台</a>
              <p>创建应用时把回调地址填为：</p>
              <code>{auth.callbackUrl ?? 'http://127.0.0.1:3777/auth/callback'}</code>
            </div>
            <form className="oauth-form" onSubmit={(event) => {
              event.preventDefault();
              void onSaveOAuth(clientId, clientSecret);
            }}>
              <label>
                <span>Bangumi App ID</span>
                <input
                  value={clientId}
                  onChange={(event) => setClientId(event.target.value)}
                  placeholder="App ID"
                  autoComplete="off"
                  disabled={disabled}
                />
              </label>
              <label>
                <span>Bangumi App Secret</span>
                <input
                  value={clientSecret}
                  onChange={(event) => setClientSecret(event.target.value)}
                  placeholder="App Secret"
                  type="password"
                  autoComplete="off"
                  disabled={disabled}
                />
              </label>
              <button
                type="submit"
                disabled={disabled || !clientId.trim() || !clientSecret.trim()}
                aria-busy={pendingAction === 'oauth'}
              >
                {pendingAction === 'oauth' ? '保存中' : '保存 OAuth 配置'}
              </button>
            </form>
          </>
        ) : (
          <a className="button-link bangumi-login-action" href="/auth/login">使用 Bangumi 登录</a>
          )}
        </details>
      </section>
    </main>
  );
}

export function PersonalTokenForm({ disabled, pending, onSave }: { disabled: boolean; pending: boolean; onSave(accessToken: string): Promise<void> }) {
  const [personalToken, setPersonalToken] = useState('');
  return <>
    <a className="token-help-link" href="https://next.bgm.tv/demo/access-token" target="_blank" rel="noreferrer">获取个人令牌</a>
    <form className="oauth-form" onSubmit={(event) => {
      event.preventDefault();
      if (disabled || !personalToken.trim()) return;
      const accessToken = personalToken.trim();
      setPersonalToken('');
      void onSave(accessToken);
    }}>
      <label><span>个人令牌</span><input type="password" autoComplete="off" placeholder="粘贴 Access Token" value={personalToken} disabled={disabled} onChange={(event) => setPersonalToken(event.target.value)} /></label>
      <button type="submit" disabled={disabled || !personalToken.trim()} aria-busy={pending}>{pending ? '正在连接' : '连接'}</button>
    </form>
  </>;
}
