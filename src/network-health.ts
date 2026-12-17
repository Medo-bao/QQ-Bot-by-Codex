import type { Logger } from './types.ts';

export const connectFailureCodes = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'ENETUNREACH', 'EHOSTUNREACH']);

export function failedBeforeConnect(codes: string[]): boolean {
  return codes.length > 0 && codes.every(code => connectFailureCodes.has(code));
}

export function transportCodes(error: unknown): string[] {
  const cause = error instanceof Error && !('code' in error) ? error.cause ?? error : error;
  const failures: unknown[] = cause instanceof AggregateError && cause.errors.length ? [...cause.errors] : [cause];
  if (cause instanceof AggregateError && 'code' in cause) failures.push(cause);
  return failures.map(failure => {
    const code = (failure as NodeJS.ErrnoException | null)?.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : '';
  });
}

const routes: Record<string, string> = {
  '/models': '模型列表', '/responses': '对话请求', '/responses/compact': '上下文压缩',
  '/images/generations': '图片生成', '/images/edits': '图片编辑', '/alpha/search': '搜索请求',
};

function diagnosis(code: string): string {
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
}

// Store only the fixed route label and error code. Never retain query strings, request headers or bodies.
export class ModelNetworkHealth {
  private readonly incidents = new Map<string, Incident>();
  private readonly lastRetry = new Map<string, number>();

  snapshot() {
    if (this.incidents.size) return [...this.incidents.values()].map(item => ({ ...item }));
  }

  failure(path: string, code: string, logger: Logger) {
    const previous = this.incidents.get(path);
    const count = previous && !previous.recoveredAt ? previous.count + 1 : 1;
    const item = { label: routes[path] || '模型服务', code, detail: diagnosis(code), failedAt: Date.now(), count };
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
