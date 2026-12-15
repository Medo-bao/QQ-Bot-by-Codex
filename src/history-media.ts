import { promisify } from 'node:util';
import * as zlib from 'node:zlib';
import { storageMessagePrefix } from './conversation.ts';

// Keep small visual references. Never trim an attachment or a tool result from the current QQ turn.
const historyBudget = 512 * 1024;
export const maxRequestBytes = 128 * 1024 * 1024;

function inlineMedia(part: any): string | undefined {
  if (part?.type === 'input_image' && typeof part.image_url === 'string' && part.image_url.startsWith('data:image/')) return part.image_url;
  if (part?.type === 'input_audio') {
    if (typeof part.audio_url === 'string' && part.audio_url.startsWith('data:audio/')) return part.audio_url;
    if (typeof part.input_audio?.data === 'string') return part.input_audio.data;
  }
  return undefined;
}

/** Mutates only the decoded, disposable wire request. Never changes the native thread or its archive. */
function trimPreviousMedia(input: any[]): number {
  let current = input.length - 1;
  while (current >= 0 && input[current]?.role !== 'user') current--;
  const question = input[current]?.content;
  if (!Array.isArray(question) || !question.some(part => part?.type === 'input_text' &&
      typeof part.text === 'string' && part.text.includes(storageMessagePrefix))) return 0;

  let remaining = historyBudget, removed = 0;
  for (let i = current - 1; i >= 0; i--) {
    const item = input[i];
    const parts = item?.role === 'user' ? item.content
      : item?.type === 'function_call_output' || item?.type === 'custom_tool_call_output' ? item.output : undefined;
    if (!Array.isArray(parts)) continue;
    // Treat a set of related frames as one unit instead of leaving an arbitrary subset.
    let size = 0;
    for (const part of parts) size += inlineMedia(part)?.length || 0;
    if (size <= remaining) { remaining -= size; continue; }
    for (let j = 0; j < parts.length; j++) {
      const part = parts[j];
      if (!inlineMedia(part)) continue;
      parts[j] = { type: 'input_text', text: part.type === 'input_image'
        ? '[历史图片已省略，需要细节时请按原文件路径查看。]' : '[历史音频已省略，需要时请重新读取原文件。]' };
      removed++;
    }
  }
  return removed;
}

export async function reduceHistoryMedia(body: Buffer, encoding: string | undefined) {
  const original = { body, removed: 0 };
  const zstd = encoding === 'zstd';
  if (!zstd && ((encoding && encoding !== 'identity') || body.length <= historyBudget)) return original;
  try {
    const decoded = zstd ? await promisify(zlib.zstdDecompress)(body, { maxOutputLength: maxRequestBytes }) : body;
    if (decoded.length <= historyBudget) return original;
    const payload = JSON.parse(decoded.toString('utf8'));
    if (!Array.isArray(payload?.input)) return original;
    const removed = trimPreviousMedia(payload.input);
    if (!removed) return original;
    const json = Buffer.from(JSON.stringify(payload));
    const reduced = zstd ? await promisify(zlib.zstdCompress)(json, {
      params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 },
    }) : json;
    return reduced.length < body.length ? { body: reduced, removed } : original;
  } catch {
    // Future encodings or unsupported request shapes must still reach Codex unchanged.
    return original;
  }
}
