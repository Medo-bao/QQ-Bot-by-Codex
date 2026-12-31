import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import * as zlib from 'node:zlib';
import { EnvHttpProxyAgent, request, type Dispatcher } from 'undici';
import { maxWireBytes, reduceHistoryMedia } from './history-media.ts';
import { failedBeforeConnect, ModelNetworkHealth, transportCodes } from './network-health.ts';
import type { Logger } from './types.ts';

const upstream = 'https://chatgpt.com/backend-api/codex';
const postRoutes = new Set(['/responses', '/responses/compact', '/images/generations', '/images/edits', '/alpha/search']);
const hopHeaders = new Set(['host', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'content-length', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'expect', 'cookie', 'set-cookie']);

function endToEnd(headers: IncomingHttpHeaders) {
  return Object.fromEntries(Object.entries(headers).filter(([name, value]) => value !== undefined && !hopHeaders.has(name)));
}

// Never reroute API keys, custom providers, or an installation with its own endpoint.
export function usesDefaultChatGPT(home: string, args: string[]): boolean {
  if (typeof zlib.zstdDecompress !== 'function' || args.length || process.env.OPENAI_BASE_URL ||
      process.env.OPENAI_API_KEY || process.env.CHATGPT_BASE_URL || process.env.CODEX_API_KEY) return false;
  try {
    const settings = readFileSync(join(home, 'config.toml'), 'utf8');
    if (/^\s*(?:chatgpt_base_url|openai_base_url)\s*=/m.test(settings)) return false;
    return JSON.parse(readFileSync(join(home, 'auth.json'), 'utf8')).auth_mode === 'chatgpt';
  } catch { return false; }
}

async function prepare(input: IncomingMessage, logger: Logger, signal: AbortSignal) {
  const length = Number(input.headers['content-length']);
  const encoding = input.headers['content-encoding'];
  // Keep streaming unknown-length uploads and future encodings untouched.
  if (!Number.isSafeInteger(length) || length < 0 || length > maxWireBytes ||
      (encoding && encoding !== 'zstd' && encoding !== 'identity')) {
    logger.warn('模型请求未精简历史媒体，按原样转发：' +
      (!Number.isSafeInteger(length) || length < 0 ? '未提供有效长度' : length > maxWireBytes ? '传输体积超限' : '不支持的编码'));
    return;
  }
  const body = Buffer.allocUnsafe(length);
  let offset = 0;
  for await (const chunk of input) {
    signal.throwIfAborted();
    if (offset + chunk.length > length) throw new Error('模型请求长度不符');
    offset += chunk.copy(body, offset);
  }
  if (offset !== length) throw new Error('模型请求未接收完整');
  const started = Date.now();
  const result = await reduceHistoryMedia(body, encoding, signal);
  if ('skipped' in result) logger.warn('模型请求未精简历史媒体，按原样转发：' + result.skipped + '（' + length + ' 字节）');
  return { ...result, before: length, elapsed: Date.now() - started };
}

/** Private to one HTTP provider process. Authentication and request replay remain owned by Codex. */
export async function openResponsesTransport(logger: Logger, dispatcher?: Dispatcher, network = new ModelNetworkHealth()) {
  const proxy = process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.HTTP_PROXY ||
    process.env.all_proxy || process.env.ALL_PROXY;
  const client = dispatcher ?? new EnvHttpProxyAgent({ httpsProxy: proxy });
  const prefix = '/' + randomUUID();
  let host = '';
  const server = createServer(async (input, output) => {
    const route = input.url?.startsWith(prefix + '/') ? input.url.slice(prefix.length) : '';
    const path = route.split('?', 1)[0] || '';
    const allowed = input.method === 'POST' ? postRoutes.has(path)
      : input.method === 'GET' && path === '/models';
    if (!allowed || !host || input.headers.host !== host || input.headers.origin) {
      output.writeHead(404).end(); return;
    }
    const cancellation = new AbortController();
    output.on('close', () => { if (!output.writableFinished) cancellation.abort(); });
    try {
      const prepared = path === '/responses' ? await prepare(input, logger, cancellation.signal) : undefined;
      if (cancellation.signal.aborted) return;
      const headers = endToEnd(input.headers);
      if (!prepared && input.headers['content-length']) headers['content-length'] = input.headers['content-length'];
      const started = Date.now();
      const connect = () => request(upstream + route, {
        method: input.method === 'GET' ? 'GET' : 'POST', dispatcher: client, headers,
        body: prepared?.body ?? (input.method === 'POST' ? input : undefined), signal: cancellation.signal,
        headersTimeout: 300_000, bodyTimeout: 300_000,
      });
      let attempt = started;
      const response = await connect().catch(async error => {
        const codes = transportCodes(error, proxy);
        if (cancellation.signal.aborted || !network.allowRetry(path, codes, Boolean(prepared))) throw error;
        network.failure(path, codes[0]!, logger);
        await delay(350, undefined, { signal: cancellation.signal });
        attempt = Date.now();
        return connect();
      });
      if (prepared?.removed) {
        logger.info('模型请求精简历史媒体 ' + prepared.removed + ' 项，' + prepared.before + ' → ' +
          prepared.body.length + ' 字节，本机精简 ' + prepared.elapsed + ' ms，等待响应头 ' + (Date.now() - started) + ' ms，HTTP ' + response.statusCode);
      }
      if (response.statusCode >= 400) {
        const retryAfter = response.headers['retry-after'];
        network.failure(path, 'HTTP ' + response.statusCode, logger, typeof retryAfter === 'string' ? retryAfter : undefined);
      }
      // pipeline destroys the outgoing socket on a broken upstream stream. Observe it before close aborts the request.
      response.body.once('error', error => {
        if (!cancellation.signal.aborted && response.statusCode < 400) network.failure(path, transportCodes(error)[0] || 'STREAM', logger);
      });
      output.writeHead(response.statusCode, endToEnd(response.headers));
      output.flushHeaders();
      await pipeline(response.body, output);
      if (response.statusCode < 400) network.success(path, attempt, logger);
    } catch (error) {
      if (cancellation.signal.aborted) return;
      if (output.headersSent) { output.destroy(); return; }
      const codes = transportCodes(error, proxy);
      network.failure(path, codes[0] || 'NETWORK', logger);
      // On the private Codex-to-relay hop, 400 signals a terminal rejection.
      // Codex retries even 424 at the stream layer, and 502 at two layers.
      // Only end a known pre-connect failure here. Real upstream responses
      // (including 400 and 5xx) pass through above without translation.
      if (path === '/responses' && failedBeforeConnect(codes)) {
        output.writeHead(400, { 'content-type': 'text/plain' }).end('Model connection failed (' + codes[0] + ')');
      } else output.writeHead(502).end('Model connection failed');
    }
  });
  // Native openai can negotiate WebSockets first. 426 selects its HTTP fallback immediately.
  server.on('upgrade', (_request, socket) => {
    socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('本机模型连接未就绪');
    host = '127.0.0.1:' + address.port;
    return { url: 'http://' + host + prefix, network, close };
  } catch (error) { close(); throw error; }

  function close() {
    host = '';
    server.close();
    server.closeAllConnections();
    if (!dispatcher) void client.destroy();
  }
}
