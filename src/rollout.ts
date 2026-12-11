import { createReadStream, type Stats } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, sep, toNamespacedPath } from 'node:path';
import * as zlib from 'node:zlib';

export interface RolloutFile {
  path: string;
  compressed: boolean;
  plainPath: string;
  info: Stats;
}

function inside(root: string, file: string): boolean {
  const child = relative(toNamespacedPath(root), toNamespacedPath(file));
  return Boolean(child) && child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child);
}

/** Codex indexes the logical .jsonl path even when the cold file is .jsonl.zst. */
export async function resolveRollout(reported: string, directories: string[]): Promise<RolloutFile | undefined> {
  if (!isAbsolute(reported) || !/\.jsonl(?:\.zst)?$/i.test(reported)) return;
  const plainPath = reported.replace(/\.zst$/i, '');
  const roots = await Promise.all(directories.map(directory => realpath(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  })));
  // A restored plain file takes precedence while Codex transitions between formats.
  let missing: unknown;
  for (const candidate of [plainPath, plainPath === reported ? plainPath + '.zst' : reported]) {
    try {
      const path = await realpath(candidate);
      if (!roots.some(root => root && inside(root, path)) || !/\.jsonl(?:\.zst)?$/i.test(path)) return;
      const info = await stat(path);
      if (!info.isFile()) return;
      return { path, compressed: /\.zst$/i.test(path), plainPath, info };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      missing ??= error;
    }
  }
  throw missing;
}

export function openRolloutStream(file: RolloutFile) {
  if (!file.compressed) return createReadStream(file.path);
  if (typeof zlib.createZstdDecompress !== 'function') throw new Error('当前 Node.js 无法读取压缩会话，请使用支持 Zstandard 的版本。');
  const decoder = zlib.createZstdDecompress();
  const source = createReadStream(file.path);
  source.once('error', error => decoder.destroy(error));
  decoder.once('close', () => source.destroy());
  return source.pipe(decoder);
}
