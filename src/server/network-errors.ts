const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
const NETWORK_CODES = new Set([
  ...TIMEOUT_CODES, 'ECONNRESET', 'EPIPE', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN',
  'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_SOCKET', 'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'
]);

export type NetworkFailure = { kind: 'network' | 'timeout'; code?: string };

// Error messages, URLs and socket addresses are deliberately excluded from diagnostics.
export function getNetworkFailure(error: unknown): NetworkFailure {
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  let code: string | undefined;
  for (let count = 0; pending.length && count < 20; count += 1) {
    const current = pending.shift();
    if (typeof current !== 'object' || current === null || seen.has(current)) continue;
    seen.add(current);
    const item = current as { code?: unknown; name?: unknown; cause?: unknown; errors?: unknown };
    if (item.name === 'TimeoutError') return { kind: 'timeout', code: 'ETIMEDOUT' };
    if (typeof item.code === 'string' && NETWORK_CODES.has(item.code)) {
      if (TIMEOUT_CODES.has(item.code)) return { kind: 'timeout', code: item.code };
      code ??= item.code;
    }
    pending.push(item.cause);
    if (Array.isArray(item.errors)) pending.push(...item.errors.slice(0, 10));
  }
  return { kind: 'network', ...(code ? { code } : {}) };
}

export function getNetworkFailureMessage(failure: NetworkFailure): string {
  const code = failure.code && NETWORK_CODES.has(failure.code) ? failure.code : undefined;
  const suffix = code ? `（${code}）` : '';
  if (failure.kind === 'timeout') return `Bangumi 请求超时${suffix}，请稍后重试`;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `Bangumi 域名解析失败${suffix}，请检查网络后重试`;
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'UND_ERR_SOCKET') return `Bangumi 连接被中断${suffix}，请稍后重试`;
  if (code === 'ECONNREFUSED') return `Bangumi 连接被拒绝${suffix}，请检查网络后重试`;
  if (code === 'ENETUNREACH' || code === 'EHOSTUNREACH') return `无法通过当前网络访问 Bangumi${suffix}，请检查网络后重试`;
  if (code && /CERT|VERIFY|ISSUER/.test(code)) return `Bangumi 证书验证失败${suffix}，请检查系统时间和网络`;
  return `无法连接 Bangumi${suffix}，请检查网络后重试`;
}
