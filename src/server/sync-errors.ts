import { BangumiApiError } from './bangumi-client.js';
import { getNetworkFailure, getNetworkFailureMessage } from './network-errors.js';

// Upstream response bodies can contain credentials; only publish known-safe messages.
export function getSafeSyncErrorMessage(error: unknown): string {
  if (error instanceof Error && [
    'Anime collection sync requires an authoritative season window',
    'Anime collection sync requires a non-empty authoritative season window',
    'Changed active collections require an authoritative season window'
  ].includes(error.message)) {
    return '无法获取季度番剧列表（Yuc Wiki），请稍后重试；已保留本地数据';
  }
  const status = error instanceof Error && 'statusCode' in error ? error.statusCode : undefined;
  if (status === 401) return 'Bangumi 授权已失效，请重新连接';
  if (status === 403) return 'Bangumi 拒绝了请求，请检查授权权限';
  if (status === 429) return 'Bangumi 请求过于频繁，请稍后重试';
  if (error instanceof BangumiApiError) {
    if (error.kind === 'authentication') return 'Bangumi 登录续期暂时失败，请稍后重试';
    if (error.kind === 'invalid-response') return 'Bangumi 返回的数据异常，请稍后重试';
    if (error.kind === 'network' || error.kind === 'timeout' || error.message === 'Bangumi API request failed') {
      const failure = getNetworkFailure({ code: error.diagnosticCode, cause: error.cause });
      return getNetworkFailureMessage({ ...failure, kind: error.kind === 'timeout' ? 'timeout' : failure.kind });
    }
    if (status === 504) return 'Bangumi 请求超时，请稍后重试';
    if (status === 404) return 'Bangumi 请求的资源不存在（HTTP 404）';
    return `Bangumi 服务暂时不可用（HTTP ${error.statusCode}），请稍后重试`;
  }
  if (error instanceof TypeError && error.message.includes('fetch')) {
    return getNetworkFailureMessage(getNetworkFailure(error));
  }
  if (error instanceof Error && 'expose' in error && error.expose === true) return error.message;
  return 'Bangumi 同步失败，请稍后再试';
}
