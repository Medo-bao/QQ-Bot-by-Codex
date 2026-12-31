import type { Logger } from './types.ts';

export const connectFailureCodes = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'LOCAL_PROXY_REFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'ENETUNREACH', 'EHOSTUNREACH']);

export function failedBeforeConnect(codes: string[]): boolean {
  return codes.length > 0 && codes.every(code => connectFailureCodes.has(code));
}

export function transportCodes(error: unknown, proxy?: string): string[] {
  const cause = error instanceof Error && !('code' in error) ? error.cause ?? error : error;
  const failures: unknown[] = cause instanceof AggregateError && cause.errors.length ? [...cause.errors] : [cause];
  if (cause instanceof AggregateError && 'code' in cause) failures.push(cause);
  return failures.map(failure => {
    const socket = failure as { code?: string; address?: string; port?: number } | null;
    const code = socket?.code;
    if (socket && code === 'ECONNREFUSED' && proxy && (socket.address === '127.0.0.1' || socket.address === '::1')) {
      const url = URL.parse(proxy);
      if (url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
          socket.port === Number(url.port || (url.protocol === 'https:' ? 443 : 80))) return 'LOCAL_PROXY_REFUSED';
    }
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : '';
  });
}

const routes: Record<string, string> = {
  '/models': '模型列表', '/responses': '对话请求', '/responses/compact': '上下文压缩',
  '/images/generations': '图片生成', '/images/edits': '图片编辑', '/alpha/search': '搜索请求',
};

function diagnosis(code: string): string {
  if (code === 'LOCAL_PROXY_REFUSED') return '连接被本机代理拒绝，请检查代理是否启动及 HTTP 端口是否与插件配置一致';
  if (code === 'ECONNREFUSED') return '连接被拒绝，请检查代理端口或上游服务';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '域名解析失败，请检查 DNS 和网络';
  if (code.includes('TIMEOUT') || code === 'ETIMEDOUT') return '连接或读取超时，请检查网络和代理';
  if (code === 'ENETUNREACH' || code === 'EHOSTUNREACH') return '网络不可达，请检查网络连接';
  if (code === 'HTTP 401' || code === 'HTTP 403') return '访问被拒绝，请检查登录状态和权限';
  if (code === 'HTTP 429') return '请求受限，请稍后再试并检查额度';
  if (code.startsWith('HTTP 5')) return '上游服务暂时异常';
  if (code.startsWith('HTTP ')) return '上游未接受请求';
  return '连接异常，请检查网络或代理';
}

// The private relay's URL contains a per-process identifier. Never send it to QQ,
// including when displaying failures recorded by older versions of the relay.
export function modelFailureMessage(message: string): string {
  if (/you['’]ve hit your usage limit|usage_limit_reached/i.test(message))
    return 'Codex 可用额度已用完，请在 Codex 中查看额度恢复时间。';
  const match = /\bModel connection failed(?: \(([A-Z0-9_]+)\))?/i.exec(message);
  if (match) {
    const code = match[1];
    const detail = code && connectFailureCodes.has(code) ? diagnosis(code) : '连接失败，请检查网络或代理';
    return '模型服务' + detail + '。恢复后请重新发送消息。';
  }
  return message.replace(/,?\s*url:\s*https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?=[:/])\S+/gi, '').trim();
}

interface Incident {
  label: string; code: string; detail: string; failedAt: number; count: number; recoveredAt?: number;
  retryAt?: number;
}

// Store only the fixed route label and error code. Never retain query strings, request headers or bodies.
export class ModelNetworkHealth {
  private readonly incidents = new Map<string, Incident>();
  private readonly lastRetry = new Map<string, number>();

  snapshot() {
    if (this.incidents.size) return [...this.incidents.values()].map(item => ({ ...item }));
  }

  // Rate limits pause only discretionary reviews. A user request can still
  // succeed and release the pause before the next scheduled check.
  discussionPause(): string | undefined {
    const item = this.incidents.get('/responses');
    if (!item?.retryAt || item.recoveredAt) return;
    const minutes = Math.ceil((item.retryAt - Date.now()) / 60000);
    if (minutes > 0) return '模型请求受限（HTTP 429），暂停主动判断约 ' + minutes + ' 分钟';
  }

  failure(path: string, code: string, logger: Logger, retryAfter?: string) {
    const previous = this.incidents.get(path);
    const count = previous && !previous.recoveredAt ? previous.count + 1 : 1;
    const item: Incident = { label: routes[path] || '模型服务', code, detail: diagnosis(code), failedAt: Date.now(), count };
    if (path === '/responses' && code === 'HTTP 429') {
      const value = retryAfter?.trim() || '';
      const wait = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - item.failedAt;
      item.retryAt = item.failedAt + (wait > 0 ? Math.min(wait, 86400000) : 30 * 60000);
    }
    this.incidents.set(path, item);
    logger.warn(item.label + '失败（' + code + '，连续 ' + count + ' 次）：' + item.detail);
  }

  success(path: string, startedAt: number, logger: Logger) {
    const item = this.incidents.get(path);
    if (!item || item.recoveredAt || startedAt < item.failedAt) return;
    item.recoveredAt = Date.now();
    logger.info(item.label + '已恢复，上次异常 ' + item.code);
  }

  // Codex has its own retry policy. Give a transient outage only one additional connection attempt.
  allowRetry(path: string, codes: string[], buffered: boolean): boolean {
    if (path !== '/models' && !buffered) return false;
    const retryCatalog = path === '/models' && codes.length > 0 && codes.every(code =>
      connectFailureCodes.has(code) || code === 'ECONNRESET' || code === 'UND_ERR_SOCKET');
    if (!failedBeforeConnect(codes) && !retryCatalog) return false;
    const now = Date.now();
    if (now - (this.lastRetry.get(path) ?? -Infinity) < 30_000) return false;
    this.lastRetry.set(path, now);
    return true;
  }
}
