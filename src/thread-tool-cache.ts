import { appendFile, copyFile, link, readdir, rm } from 'node:fs/promises';
import { constants, createWriteStream, existsSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import * as zlib from 'node:zlib';
import type { CodexClient } from './codex-client.ts';
import { openRolloutStream, resolveRollout, type RolloutFile } from './rollout.ts';

export interface ThreadToolSpec {
  type: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

async function readCatalog(rollout: RolloutFile, threadId: string) {
  const mismatch = '会话工具更新目标与当前会话不匹配。';
  const input = openRolloutStream(rollout);
  let lastByte: number | undefined;
  input.on('data', (chunk: Buffer) => { if (chunk.length) lastByte = chunk.at(-1); });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let tools: readonly ThreadToolSpec[] | undefined;
  let lastLine = '';
  try {
    for await (const line of lines) {
      if (line.trim()) lastLine = line;
      if (!tools) {
        const metadata = JSON.parse(line);
        if (metadata.type !== 'session_meta' || metadata.payload?.id !== threadId) throw new Error(mismatch);
        tools = metadata.payload.dynamic_tools || [];
      } else if (line.includes('"compacted"') || line.includes('"dynamic_tools_updated"')) {
        let item: any;
        try { item = JSON.parse(line); } catch { continue; }
        const snapshot = item.type === 'compacted' ? item.payload?.resume_metadata?.dynamic_tools
          : item.type === 'dynamic_tools_updated' ? item.payload : undefined;
        if (snapshot?.thread_id === threadId && Array.isArray(snapshot.tools)) tools = snapshot.tools;
      }
    }
  } finally { lines.close(); input.destroy(); }
  if (!tools) throw new Error(mismatch);
  return { tools, lastLine, needsNewline: lastByte !== 10 };
}

/** Cold resume prefers the latest owned catalog update or compaction snapshot. */
export async function refreshThreadTools(client: Pick<CodexClient, 'call'>, home: string, threadId: string, tools: readonly ThreadToolSpec[], options: { created?: boolean; restricted?: boolean } = {}): Promise<boolean> {
  const result = await client.call('thread/read', { threadId, includeTurns: false });
  let history: { rollout: RolloutFile; catalog: Awaited<ReturnType<typeof readCatalog>> } | undefined;
  if (options.created) {
    if (result.thread?.id !== threadId) throw new Error('新会话工具初始化目标与当前会话不匹配。');
    // thread/start already installed this exact catalog. Its rollout writer may still be creating the file.
    // Populate only the derived index; do not read or rewrite a not-yet-persisted rollout.
  } else {
    if (typeof result.thread?.path !== 'string') return false;
    const rollout = await resolveRollout(result.thread.path, [join(home, 'sessions')]);
    if (!rollout) {
      if (await resolveRollout(result.thread.path, [join(home, 'archived_sessions')])) {
        throw new Error('当前会话已归档。发送 /unarchive 可恢复原会话。');
      }
      throw new Error('会话工具更新目标不在 QQ Bot 会话目录内。');
    }
    history = { rollout, catalog: await readCatalog(rollout, threadId) };
  }
  const sameSpec = (value: any, tool: ThreadToolSpec) => value && isDeepStrictEqual(
    { name: value.name, description: value.description, inputSchema: value.inputSchema },
    { name: tool.name, description: tool.description, inputSchema: tool.inputSchema });
  const state = (await readdir(home)).filter(name => /^state_\d+\.sqlite$/.test(name))
    .sort((a, b) => Number(/\d+/.exec(b)![0]) - Number(/\d+/.exec(a)![0]))[0];
  const database = state ? new (await import('node:sqlite')).DatabaseSync(join(home, state)) : undefined;
  try {
    database?.exec('PRAGMA busy_timeout = 5000');
    // Native creation also defers the parent SQL row until the first turn is persisted.
    // The in-memory catalog is already usable; leave its optional index for turn completion.
    if (options.created && database && !database.prepare('SELECT id FROM threads WHERE id = ?').get(threadId)) return false;
    const rows = database?.prepare('SELECT position, name, description, input_schema FROM thread_dynamic_tools WHERE thread_id = ?').all(threadId) || [];
    const indexed = new Map(rows.map(row => [String(row.name), { name: row.name, description: row.description, inputSchema: JSON.parse(String(row.input_schema)) }]));
    const stored = history?.catalog.tools || tools;
    const revoked = (name: string) => options.restricted && name.startsWith('qqbot_') && !tools.some(tool => tool.name === name);
    const update = history && (stored.some(item => revoked(item.name)) ||
      tools.some(tool => !sameSpec(stored.find(item => item.name === tool.name), tool))) ? history : undefined;
    const indexRemovals = [...indexed.keys()].filter(revoked);
    const indexChanges = tools.filter(tool => !sameSpec(indexed.get(tool.name), tool));
    if (!update && (!database || (!indexChanges.length && !indexRemovals.length))) return false;
    if (update) {
      const loaded = await client.call('thread/loaded/list');
      if (loaded.data?.includes(threadId)) throw new Error('当前会话仍加载着旧工具定义，请重启 QQ Bot 后台后重试；会话上下文会保留。');
    }
    const temporary = update ? `${update.rollout.path}.${randomUUID()}.tools.tmp` : undefined;
    const backup = temporary && `${temporary}.bak`;
    let replaced = false, transaction = false, retainBackup = false;
    try {
      if (update && temporary && backup) {
        const updatedTools = stored.filter(item => !revoked(item.name)).map(item => tools.find(tool => tool.name === item.name) || item);
        updatedTools.push(...tools.filter(tool => !stored.some(item => item.name === tool.name)));
        const ordinal = JSON.parse(update.catalog.lastLine).ordinal;
        const event = { timestamp: new Date().toISOString(), ...(typeof ordinal === 'number' ? { ordinal: ordinal + 1 } : {}),
          type: 'dynamic_tools_updated', payload: { thread_id: threadId, tools: updatedTools } };
        const added = Buffer.from((update.catalog.needsNewline ? '\n' : '') + JSON.stringify(event) + '\n');
        const { rollout } = update;
        const { path } = rollout;
        if (rollout.compressed) {
          // Keep a single Zstandard frame and preserve every decoded byte before the new event.
          await pipeline(async function* () {
            yield* openRolloutStream(rollout);
            yield added;
          }, zlib.createZstdCompress(), createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
        } else {
          await copyFile(path, temporary, constants.COPYFILE_EXCL);
          await appendFile(temporary, added);
        }
        await link(path, backup).catch(() => copyFile(path, backup, constants.COPYFILE_EXCL));
      }
      if (database) { database.exec('BEGIN IMMEDIATE'); transaction = true; }
      if (database) {
        for (const name of indexRemovals)
          database.prepare('DELETE FROM thread_dynamic_tools WHERE thread_id = ? AND name = ?').run(threadId, name);
        let nextPosition = Math.max(-1, ...rows.map(row => Number(row.position))) + 1;
        for (const tool of indexChanges) {
          if (indexed.has(tool.name)) database.prepare('UPDATE thread_dynamic_tools SET description = ?, input_schema = ? WHERE thread_id = ? AND name = ?')
            .run(tool.description, JSON.stringify(tool.inputSchema), threadId, tool.name);
          else database.prepare('INSERT INTO thread_dynamic_tools (thread_id, position, name, description, input_schema) VALUES (?, ?, ?, ?, ?)')
            .run(threadId, nextPosition++, tool.name, tool.description, JSON.stringify(tool.inputSchema));
        }
      }
      if (update && temporary) {
        const { path, plainPath, compressed, info } = update.rollout;
        const current = statSync(path, { throwIfNoEntry: false });
        if (!current || current.ino !== info.ino || current.size !== info.size || current.mtimeMs !== info.mtimeMs ||
          compressed && existsSync(plainPath)) throw new Error('会话在工具更新期间发生变化，请重试。');
        renameSync(temporary, path);
        replaced = true;
      }
      if (database) { database.exec('COMMIT'); transaction = false; }
    } catch (error) {
      try { if (transaction) database?.exec('ROLLBACK'); }
      finally {
        if (replaced && backup && update) {
          retainBackup = true;
          renameSync(backup, update.rollout.path);
          retainBackup = false;
        }
      }
      throw error;
    } finally {
      if (temporary) await rm(temporary, { force: true });
      // Keep the original copy if restoring it fails.
      if (backup && !retainBackup) await rm(backup, { force: true });
    }
    return true;
  } finally { database?.close(); }
}
