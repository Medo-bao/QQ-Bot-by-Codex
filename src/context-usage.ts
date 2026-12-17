import { open } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { openRolloutStream, type RolloutFile } from './rollout.ts';

export interface ContextUsage {
  threadId: string;
  usedTokens: number;
  windowTokens: number | null;
  updatedAt: number;
  stale?: boolean;
}

export function contextUsage(threadId: string, used: unknown, window: unknown, updatedAt = Date.now()): ContextUsage | undefined {
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || !Number.isFinite(updatedAt)) return;
  return { threadId, usedTokens: used, windowTokens: typeof window === 'number' && Number.isFinite(window) && window > 0 ? window : null, updatedAt };
}

function measurement(threadId: string, line: string) {
  if (!line.includes('"token_count"') && !line.includes('"compacted"') && !line.includes('"context_compacted"')) return;
  let row: any;
  try { row = JSON.parse(line); } catch { return; }
  if (row?.type === 'compacted' || (row?.type === 'event_msg' && row.payload?.type === 'context_compacted')) return 'compact';
  if (row?.type !== 'event_msg' || row.payload?.type !== 'token_count') return;
  const info = row.payload.info;
  return contextUsage(threadId, info?.last_token_usage?.total_tokens, info?.model_context_window, Date.parse(row.timestamp));
}

// Live rollouts can contain hundreds of MB of images. Walk complete lines backwards,
// keeping only the boundary fragment of a possible statistics event in memory.
export async function rolloutUsage(threadId: string, rollout: RolloutFile): Promise<ContextUsage | undefined> {
  if (rollout.compressed) {
    let latest: ContextUsage | undefined;
    const stream = openRolloutStream(rollout);
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        const result = measurement(threadId, line);
        if (result === 'compact') { if (latest) latest.stale = true; }
        else if (result) latest = result;
      }
    } finally { lines.close(); stream.destroy(); }
    return latest;
  }
  const file = await open(rollout.path, 'r');
  try {
    let end = rollout.info.size, compacted = false;
    let tail: Buffer | undefined = Buffer.alloc(0);
    while (end > 0) {
      const buffer = Buffer.allocUnsafe(Math.min(end, 64 * 1024));
      end -= buffer.length;
      const { bytesRead } = await file.read(buffer, 0, buffer.length, end);
      if (bytesRead !== buffer.length) return; // rotated during the read
      let right = bytesRead;
      for (;;) {
        const split = right ? buffer.lastIndexOf(10, right - 1) : -1;
        const fragment = buffer.subarray(split + 1, right);
        if (split < 0 && end) {
          tail = tail && fragment.length + tail.length <= 256 * 1024 ? Buffer.concat([fragment, tail]) : undefined;
          break;
        }
        if (tail) {
          const result = measurement(threadId, (tail.length ? Buffer.concat([fragment, tail]) : fragment).toString('utf8'));
          if (result === 'compact') compacted = true;
          else if (result) return compacted ? { ...result, stale: true } : result;
        }
        if (split < 0) break;
        right = split;
        tail = Buffer.alloc(0);
      }
    }
  } finally { await file.close(); }
}
