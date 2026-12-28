import { describe, expect, it } from 'vitest';
import { getNetworkFailure, getNetworkFailureMessage } from '../../src/server/network-errors.js';

describe('safe network diagnostics', () => {
  it('finds a nested socket reset without copying error text or credentials', () => {
    const error = new TypeError('private token', { cause: Object.assign(new Error('https://secret.example'), { code: 'ECONNRESET' }) });
    const failure = getNetworkFailure(error);
    expect(failure).toEqual({ kind: 'network', code: 'ECONNRESET' });
    expect(getNetworkFailureMessage(failure)).toBe('Bangumi 连接被中断（ECONNRESET），请稍后重试');
  });

  it('detects a timeout inside aggregate connection attempts', () => {
    const error = new TypeError('fetch failed', { cause: new AggregateError([
      Object.assign(new Error('ipv6'), { code: 'ENETUNREACH' }),
      Object.assign(new Error('ipv4'), { code: 'ETIMEDOUT' })
    ]) });
    expect(getNetworkFailure(error)).toEqual({ kind: 'timeout', code: 'ETIMEDOUT' });
  });

  it('bounds cyclic causes and rejects arbitrary diagnostic codes', () => {
    const error: { cause?: unknown; code: string } = { code: 'secret-token' };
    error.cause = error;
    expect(getNetworkFailure(error)).toEqual({ kind: 'network' });
    expect(getNetworkFailureMessage({ kind: 'network', code: 'secret-token' })).not.toContain('secret-token');
  });

  it.each(['ENOTFOUND', 'EAI_AGAIN'])('explains DNS error %s', (code) => {
    expect(getNetworkFailureMessage(getNetworkFailure({ code }))).toContain('域名解析失败');
  });

  it('explains TLS validation without weakening certificate verification', () => {
    expect(getNetworkFailureMessage(getNetworkFailure({ code: 'CERT_HAS_EXPIRED' }))).toContain('证书验证失败');
  });
});
