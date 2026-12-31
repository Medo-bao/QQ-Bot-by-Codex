import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { setImmediate } from 'node:timers/promises';
import * as zlib from 'node:zlib';
import { storageMessagePrefix } from './conversation.ts';

// Keep small visual references. Never trim an attachment or a tool result from the current QQ turn.
const historyBudget = 512 * 1024;
// The relay retains one wire copy for a pre-connect retry. Decoded media is
// streamed, never parsed into the JS heap as a single base64-filled document.
export const maxWireBytes = 512 * 1024 * 1024;
const maxDecodedBytes = 1024 * 1024 * 1024;
const maxMetadataBytes = 16 * 1024 * 1024;
const chunkSize = 256 * 1024;

function inlineMedia(part: any): string | undefined {
  if (part?.type === 'input_image' && typeof part.image_url === 'string' && part.image_url.startsWith('data:image/')) return part.image_url;
  if (part?.type === 'input_audio') {
    if (typeof part.audio_url === 'string' && part.audio_url.startsWith('data:audio/')) return part.audio_url;
    if (typeof part.input_audio?.data === 'string') return part.input_audio.data;
  }
  return undefined;
}

/** Mutates only the decoded, disposable wire request. Never changes the native thread or its archive. */
function trimPreviousMedia(input: any[], sizeOf: (value: string) => number): number {
  // turn/steer may append more user messages without a new storage hint.
  // Keep the entire current turn, including all follow-ups and tool outputs.
  let current = input.length - 1;
  for (; current >= 0; current--) {
    const item = input[current];
    if (item?.role === 'user' && Array.isArray(item.content) &&
        item.content.some((part: any) => part?.type === 'input_text' &&
          typeof part.text === 'string' && part.text.includes(storageMessagePrefix))) break;
  }
  if (current < 0) return 0;

  let remaining = historyBudget, removed = 0;
  for (let i = current - 1; i >= 0; i--) {
    const item = input[i];
    const parts = item?.role === 'user' ? item.content
      : item?.type === 'function_call_output' || item?.type === 'custom_tool_call_output' ? item.output : undefined;
    if (!Array.isArray(parts)) continue;
    // Treat a set of related frames as one unit instead of leaving an arbitrary subset.
    let size = 0;
    for (const part of parts) {
      const value = inlineMedia(part);
      if (value) size += sizeOf(value);
    }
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

async function* slices(body: Buffer) {
  for (let start = 0; start < body.length; start += chunkSize) {
    // Plain uploads have no async decompressor yielding to status, cancel and heartbeat events.
    if (start && start % (8 * chunkSize) === 0) await setImmediate();
    yield body.subarray(start, start + chunkSize);
  }
}

function decode(body: Buffer, zstd: boolean) {
  if (!zstd) return slices(body);
  const stream = zlib.createZstdDecompress({ chunkSize });
  stream.end(body);
  return stream;
}

interface Block { start: number; end: number }

// The first pass indexes long base64 runs, leaving the MIME prefix, JSON
// syntax and escapes intact. JSON.parse still decides the role and part type.
// Text, encrypted reasoning and other opaque strings are restored verbatim too.
async function indexBody(body: Buffer, zstd: boolean, signal?: AbortSignal) {
  const tag = '~' + randomUUID() + ':';
  const blocks: Block[] = [];
  const parts: Buffer[] = [];
  let decoded = 0, metadata = 0;
  for await (const chunk of decode(body, zstd)) {
    signal?.throwIfAborted();
    if (decoded + chunk.length > maxDecodedBytes) throw new RangeError();
    // latin1 is a reversible one-byte view, even across split UTF-8 sequences.
    const raw = chunk.toString('latin1');
    const text = raw.length < 2048 ? raw : raw.replace(/[A-Za-z0-9+/_=-]+/g, (run: string, offset: number) => {
      if (run.length < 2048) return run;
      const start = decoded + offset;
      blocks.push({ start: start + 32, end: start + run.length });
      return run.slice(0, 32) + tag + (blocks.length - 1) + '~';
    });
    metadata += text.length;
    if (metadata > maxMetadataBytes) throw new RangeError();
    parts.push(Buffer.from(text, 'latin1'));
    decoded += chunk.length;
  }
  const token = new RegExp(tag + '([0-9]+)~', 'g');
  const sizeOf = (value: string) => {
    let size = value.length;
    for (const match of value.matchAll(token)) {
      const block = blocks[Number(match[1])]!;
      size += block.end - block.start - match[0].length;
    }
    return size;
  };
  return { decoded, json: Buffer.concat(parts, metadata), blocks, token, sizeOf };
}

// The second pass copies only retained ranges. With no current media we
// usually need no second decompression at all. Never send an unresolved tag.
async function* restore(json: string, token: RegExp, blocks: Block[], body: Buffer, zstd: boolean, signal?: AbortSignal) {
  const matches = json.matchAll(token);
  let match = matches.next().value;
  let position = 0, offset = 0;
  if (match) {
    for await (const chunk of decode(body, zstd)) {
      signal?.throwIfAborted();
      const end = offset + chunk.length;
      while (match) {
        const block = blocks[Number(match[1])]!;
        if (block.start >= end) break;
        if (block.start >= offset) {
          yield Buffer.from(json.slice(position, match.index));
          position = match.index + match[0].length;
        } else if (position !== match.index + match[0].length) throw new Error('Out-of-order block');
        yield chunk.subarray(Math.max(0, block.start - offset), block.end - offset);
        if (block.end > end) break;
        match = matches.next().value;
      }
      if (!match) break;
      offset = end;
    }
    if (match) throw new Error('Missing block');
  }
  yield Buffer.from(json.slice(position));
}

export async function reduceHistoryMedia(body: Buffer, encoding: string | undefined, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const original = { body, removed: 0 };
  const zstd = encoding === 'zstd';
  if (!zstd && ((encoding && encoding !== 'identity') || body.length <= historyBudget)) return original;
  try {
    const { decoded, json, blocks, token, sizeOf } = await indexBody(body, zstd, signal);
    if (decoded <= historyBudget) return original;
    const payload = JSON.parse(json.toString('utf8'));
    if (!Array.isArray(payload?.input)) return original;
    const removed = trimPreviousMedia(payload.input, sizeOf);
    if (!removed) return original;
    const source = restore(JSON.stringify(payload), token, blocks, body, zstd, signal);
    const chunks: Buffer[] = [];
    let size = 0;
    const collect = async (stream: AsyncIterable<Buffer>) => {
      for await (const chunk of stream) {
        size += chunk.length;
        if (size >= body.length) throw new RangeError();
        chunks.push(chunk);
      }
    };
    if (zstd) await pipeline(source, zlib.createZstdCompress({
      params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 },
    }), collect, { signal });
    else await collect(source);
    return { body: Buffer.concat(chunks, size), removed };
  } catch (error) {
    signal?.throwIfAborted();
    // Never log input, URLs, API headers or parser errors containing request text.
    return { ...original, skipped: error instanceof RangeError ? '超出安全预算或精简后未变小' : '解码或解析失败' };
  }
}
