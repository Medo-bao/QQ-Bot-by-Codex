import { createWriteStream } from 'node:fs';
import { mkdir, open, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { EnvHttpProxyAgent } from 'undici';
import type { BotConfig } from './config.ts';
import { fileSendModes, type FileSendMode, type RawAttachment } from './types.ts';
import { z } from 'zod';
import { correctImageExtension, isImageContentType } from './image-format.ts';

export const fileSendModeSchema = z.enum(fileSendModes).default('auto');

export function localFilePath(path: string): string {
  return /^file:/i.test(path) ? fileURLToPath(path) : path.replace(/^sandbox:/i, '');
}

export function fileDeliveryName(requestedPath: string, actualPath: string): string {
  const requested = basename(localFilePath(requestedPath));
  const actual = basename(actualPath);
  return encodeURIComponent(requested) === actual ? requested : actual;
}

export function fileSendKind(path: string, sendAs: FileSendMode = 'auto'): 'file' | 'image' | 'video' | 'voice' {
  const mode = fileSendModeSchema.parse(sendAs);
  if (mode !== 'auto') return mode;
  const extension = extname(path).toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'].includes(extension)) return 'image';
  if (['.mp4', '.mov', '.avi', '.mkv', '.webm'].includes(extension)) return 'video';
  if (['.silk', '.amr'].includes(extension)) return 'voice';
  return 'file';
}

export type CodexInput = { type: 'text'; text: string } | { type: 'localImage'; path: string } | { type: 'skill'; name: string; path: string };

const transientDownloadCodes = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']);

let downloadAgent: EnvHttpProxyAgent | undefined;

function downloadDispatcher() {
  const httpProxy = process.env.http_proxy || process.env.HTTP_PROXY || process.env.all_proxy || process.env.ALL_PROXY;
  const httpsProxy = process.env.https_proxy || process.env.HTTPS_PROXY || httpProxy;
  if (!httpProxy && !httpsProxy) return;
  const excluded = (process.env.no_proxy || process.env.NO_PROXY || '').trim();
  const noProxy = excluded === '*' ? '*' : [excluded, 'localhost', '127.0.0.1', '[::1]'].filter(Boolean).join(',');
  try { return downloadAgent ??= new EnvHttpProxyAgent({ httpProxy, httpsProxy, noProxy }); }
  catch { throw new Error('下载代理配置无效，请检查 HTTP_PROXY、HTTPS_PROXY 和 ALL_PROXY。'); }
}

function downloadCauses(error: unknown): Array<{ message?: string; code?: string }> {
  const outer = error as Error & { code?: string; cause?: Error & { code?: string; errors?: Error[] } };
  return [outer, outer?.cause, ...(outer?.cause?.errors || [])].filter((value): value is Error & { code?: string } => Boolean(value && typeof value === 'object'));
}

function downloadFailure(url: URL, error: unknown): Error {
  const details = [...new Set(downloadCauses(error).flatMap(cause => [cause.message, cause.code]).filter(Boolean))].join('；');
  return new Error(`下载失败（${url.hostname}）：${details || String(error)}`, { cause: error });
}

async function failedTransfer(path: string, url: URL, error: unknown): Promise<never> {
  await rm(path, { force: true });
  // A broken response body can surface either a native socket reset or an
  // Undici error. Keep the real cause, and never replay a partially read body.
  if (downloadCauses(error).some(({ code }) => code && (code.startsWith('UND_ERR_') || transientDownloadCodes.has(code))))
    throw downloadFailure(url, error);
  throw error;
}

async function downloadResponse(url: URL): Promise<Response> {
  // GET is safe to retry before any response/file exists. Both attempts share
  // the original deadline, rather than extending an already slow QQ task.
  const signal = AbortSignal.timeout(60000);
  const options = { signal, dispatcher: downloadDispatcher() };
  for (let attempt = 0; ; attempt++) {
    try { return await fetch(url, options); }
    catch (error) {
      if (attempt === 0 && !signal.aborted && downloadCauses(error).some(cause => transientDownloadCodes.has(cause.code || ''))) {
        await new Promise(resolve => setTimeout(resolve, 300));
        continue;
      }
      throw downloadFailure(url, error);
    }
  }
}

async function checkDownload(response: Response, limit: number): Promise<void> {
  const failure = !response.ok || !response.body ? `下载失败 (HTTP ${response.status})`
    : Number(response.headers.get('content-length')) > limit ? '附件下载超过大小上限。' : undefined;
  if (failure) {
    await response.body?.cancel().catch(() => {});
    throw new Error(failure);
  }
}

export async function downloadFile(address: string, directory: string, maxMB: number, filename?: string): Promise<string> {
  if (!isAbsolute(directory)) throw new Error('输出目录必须是绝对路径。');
  const url = new URL(address); if (!['https:', 'http:'].includes(url.protocol)) throw new Error('下载地址须为 HTTP(S)。');
  const response = await downloadResponse(url);
  const limit = maxMB * 1024 * 1024;
  await checkDownload(response, limit);
  let label = filename || basename(url.pathname) || 'download';
  try { label = decodeURIComponent(label); } catch { /* Literal percent signs are valid names. */ }
  const extensions: Record<string, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'application/pdf': '.pdf' };
  if (!extname(label)) label += extensions[response.headers.get('content-type')?.split(';')[0] || ''] || '';
  const name = basename(label).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  await mkdir(directory, { recursive: true });
  let path = join(directory, `${randomUUID()}-${name}`); let bytes = 0;
  const limiter = new Transform({ transform(chunk: Buffer, _encoding, callback) { bytes += chunk.length; callback(bytes > limit ? new Error('附件下载超过大小上限。') : null, chunk); } });
  try {
    await pipeline(Readable.fromWeb(response.body as any), limiter, createWriteStream(path, { mode: 0o600 }));
    if (isImageContentType(response.headers.get('content-type') || '') || fileSendKind(path) === 'image') path = await correctImageExtension(path);
  }
  catch (error) { return failedTransfer(path, url, error); }
  return path;
}

export class MediaStore {
  readonly directory: string;
  constructor(directory: string, private readonly config: BotConfig) {
    this.directory = join(directory, 'media');
  }

  async inputs(attachments: RawAttachment[], directory = this.directory, onDownload?: (path: string, attachment: RawAttachment) => void): Promise<CodexInput[]> {
    if (!this.config.media.enabled || attachments.length === 0) return [];
    await mkdir(directory, { recursive: true });
    const inputs: CodexInput[] = [];
    for (const attachment of attachments) {
      if (attachment.asr_refer_text) inputs.push({ type: 'text', text: `语音转录：${attachment.asr_refer_text}` });
      if (!attachment.url) continue;
      const limit = this.config.media.maxMB * 1024 * 1024;
      if (attachment.size > limit) throw new Error(`附件超过 ${this.config.media.maxMB} MB：${attachment.filename}`);
      const url = new URL(attachment.url);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('附件下载地址须为 HTTP(S)。');
      const name = basename(attachment.filename || `attachment${extname(url.pathname)}`).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
      let path = join(directory, `${randomUUID()}-${name}`);
      const response = await downloadResponse(url);
      await checkDownload(response, limit);
      let bytes = 0;
      const limiter = new Transform({ transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        callback(bytes > limit ? new Error('附件下载超过大小上限。') : null, chunk);
      } });
      try {
        await pipeline(Readable.fromWeb(response.body as any), limiter, createWriteStream(path, { mode: 0o600 }));
        if (isImageContentType(attachment.content_type)) path = await correctImageExtension(path);
      }
      catch (error) { return failedTransfer(path, url, error); }
      onDownload?.(path, attachment);
      if (isImageContentType(attachment.content_type) && this.config.vision.enabled && !this.config.vision.model && !this.config.vision.provider) inputs.push({ type: 'localImage', path });
      inputs.push({ type: 'text', text: `QQ 附件：${name} (${attachment.content_type || 'file'})\n本地路径：${path}` });
    }
    return inputs;
  }

  async uploadChunk(directory: string, input: { upload_id: string; file_name: string; file_size: number; offset: number; data: string }) {
    const limit = this.config.media.maxMB * 1024 * 1024;
    if (!/^[0-9a-f-]{36}$/i.test(input.upload_id || '') || typeof input.file_name !== 'string' || !input.file_name.trim()) throw new Error('无效的上传文件。');
    if (!Number.isSafeInteger(input.file_size) || input.file_size <= 0 || input.file_size > limit) throw new Error(`文件须非空且不超过 ${this.config.media.maxMB} MB。`);
    if (!Number.isSafeInteger(input.offset) || input.offset < 0 || typeof input.data !== 'string' || input.data.length > 350000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(input.data)) throw new Error('无效的文件分片。');
    const bytes = Buffer.from(input.data, 'base64');
    const received = input.offset + bytes.length;
    if (!bytes.length || bytes.length > 256 * 1024 || received > input.file_size) throw new Error('文件分片超过大小上限。');
    const name = basename(input.file_name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '') || 'file';
    await mkdir(directory, { recursive: true });
    const temporary = join(directory, `.upload-${input.upload_id}`);
    const handle = await open(temporary, input.offset ? 'r+' : 'wx', 0o600);
    try {
      if ((await handle.stat()).size !== input.offset) throw new Error('文件上传位置不一致，请重新发送。');
      let written = 0;
      while (written < bytes.length) written += (await handle.write(bytes, written, bytes.length - written, input.offset + written)).bytesWritten;
    } finally { await handle.close(); }
    if (received === input.file_size) {
      const destination = join(directory, input.upload_id);
      await mkdir(destination, { recursive: true });
      const path = join(destination, name);
      await rename(temporary, path);
      return { received, file_path: path };
    }
    return { received };
  }

  async allowedFile(path: string, workspaceRoots: string[] = [], importExternal?: (actual: string) => Promise<string>): Promise<string> {
    path = localFilePath(path);
    if (!isAbsolute(path)) throw new Error('file_path 必须是绝对路径。');
    const actual = await realpath(path).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      const name = basename(path);
      const encoded = encodeURIComponent(name);
      if (encoded !== name) {
        // Some exporters leave the filename percent-encoded on disk.
        try { return await realpath(join(dirname(path), encoded)); }
        catch (aliasError) {
          if (!['ENOENT', 'ENAMETOOLONG'].includes((aliasError as NodeJS.ErrnoException).code || '')) throw aliasError;
        }
      }
      throw new Error('文件不存在。请使用导出工具返回的实际绝对路径，并确认文件已写入。', { cause: error });
    });
    if (!(await stat(actual)).isFile()) throw new Error('发送目标必须是普通文件。');
    if (this.config.sendFile.restrictPaths) {
      const roots = [this.config.cwd, this.directory, ...workspaceRoots, ...this.config.sendFile.extraRoots];
      let allowed = false;
      for (const root of roots) {
        let actualRoot: string;
        try { actualRoot = await realpath(resolve(root)); } catch { continue; }
        const rel = relative(actualRoot, actual);
        if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) { allowed = true; break; }
      }
      if (!allowed) {
        if (importExternal) return importExternal(actual);
        throw new Error('文件不在工作目录、媒体目录或本会话允许的发送目录内。请先将已获准读取的文件复制到本会话文件目录，再调用发送工具。');
      }
    }
    return actual;
  }

  async cleanup(directory = this.directory): Promise<void> {
    if (!this.config.media.ttlHours) return;
    let entries: string[];
    try { entries = await readdir(directory); } catch { return; }
    const cutoff = Date.now() - this.config.media.ttlHours * 3600000;
    for (const entry of entries) {
      const path = join(directory, entry);
      const info = await stat(path);
      if (info.isFile() && info.mtimeMs < cutoff) await rm(path, { force: true });
    }
  }
}
