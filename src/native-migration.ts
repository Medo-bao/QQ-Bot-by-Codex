import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { link, mkdir, realpath, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { CodexClient, openAIHttpProvider } from './codex-client.ts';
import { ConfigStore, writeJson } from './config.ts';
import { DesktopSidebar } from './desktop-sidebar.ts';
import { NativeConversations } from './native-conversations.ts';
import { conversationPrompt, promptPolicyVersion } from './prompt-policy.ts';
import { openRolloutStream, resolveRollout, type RolloutFile } from './rollout.ts';
import { sessionPermissions, type SavedSession } from './session-store.ts';
import { ConversationStorage } from './storage.ts';
import type { Logger, ReplyTarget } from './types.ts';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
interface Entry {
  id: string; key: string; target: ReplyTarget; current: boolean;
  source: RolloutFile; destination: string; turns: string[];
}
interface Receipt {
  key: string; sourceSize: number; sourceTime: number; destination: string;
  copied?: boolean; verified?: boolean; archived?: boolean; turns: number;
}
interface Journal {
  home: string; appId: string; entries: Record<string, Receipt>;
  previousNative?: boolean; previousSessions: Record<string, SavedSession>; phase: 'copying' | 'active' | 'rolledBack';
}
const json = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

async function turnKeys(client: CodexClient, threadId: string): Promise<string[]> {
  const keys: string[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.call('thread/turns/list', { threadId, sortDirection: 'asc', itemsView: 'notLoaded',
      limit: 100, ...(cursor ? { cursor } : {}) }, 120000);
    for (const turn of page.data) {
      if (!turn.id || turn.status === 'inProgress') throw new Error(`会话 ${threadId} 有未完成的回合，暂不迁移。`);
      keys.push(`${turn.id}/${turn.status}`);
    }
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw new Error('历史分页重复，已停止迁移。');
    if (cursor) seen.add(cursor);
  } while (cursor);
  return keys;
}

// Keep IDs, messages, compactions, file references and timestamps. Only the bot's
// HTTP transport alias is local to the old runtime. Never transform user text.
async function* nativeLines(entry: Entry) {
  const input = openRolloutStream(entry.source);
  const lines = createInterface({ input, crlfDelay: Infinity });
  let first = true;
  try {
    for await (const line of lines) {
      let output = line;
      if (first || line.slice(0, 320).includes('"thread_settings_applied"')) {
        const event = JSON.parse(line);
        if (first && (event.type !== 'session_meta' || event.payload?.id !== entry.id))
          throw new Error(`源会话身份与映射不一致：${entry.id}`);
        first = false;
        if (event.type === 'session_meta' && event.payload.model_provider === openAIHttpProvider) {
          event.payload.model_provider = 'openai';
          output = JSON.stringify(event);
        } else if (event.type === 'event_msg' && event.payload?.type === 'thread_settings_applied' &&
          event.payload.thread_settings?.model_provider_id === openAIHttpProvider) {
          event.payload.thread_settings.model_provider_id = 'openai';
          output = JSON.stringify(event);
        }
      }
      yield output + '\n';
    }
    if (first) throw new Error('源会话为空。');
  } finally { lines.close(); input.destroy(); }
}

function unchanged(entry: Entry) {
  const current = statSync(entry.source.path);
  if (current.size !== entry.source.info.size || current.mtimeMs !== entry.source.info.mtimeMs ||
      current.ino !== entry.source.info.ino || entry.source.compressed && existsSync(entry.source.plainPath))
    throw new Error(`源会话发生变化，未切换映射：${entry.id}`);
}

async function copyHistory(entry: Entry): Promise<void> {
  const temp = entry.destination + '.' + randomUUID() + '.tmp';
  await mkdir(dirname(entry.destination), { recursive: true });
  try {
    await pipeline(nativeLines(entry), createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
    unchanged(entry);
    // Same-volume, exclusive publish. The desktop copy never links to the original rollout.
    await link(temp, entry.destination);
  } finally { await unlink(temp).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; }); }
}

export async function migrateNative(store: ConfigStore, mode: 'plan' | 'apply' | 'rollback', logger: Logger) {
  const config = store.read();
  if (!config.appId) throw new Error('请先配置机器人。');
  const home = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'));
  const directory = store.directory;
  const sourceRoot = join(directory, 'codex-home', 'sessions');
  const paths = new ConversationStorage(directory, config);
  const file = join(directory, 'sessions.json');
  const journalFile = join(directory, 'native-migration-' + encodeURIComponent(config.appId) + '.json');
  const rawConfig = readFileSync(store.path, 'utf8'), rawSessions = readFileSync(file, 'utf8');
  const sessions: Record<string, SavedSession> = JSON.parse(rawSessions);
  const previous: Journal | undefined = existsSync(journalFile) ? json(journalFile) : undefined;
  if (previous && (previous.appId !== config.appId || relative(previous.home, home))) throw new Error('迁移记录对应的账号或桌面目录与当前配置不一致。');
  const journal: Journal = previous || { appId: config.appId, home, entries: {}, previousSessions: {},
    previousNative: JSON.parse(rawConfig).nativeConversations, phase: 'copying' };
  const save = () => writeJson(journalFile, journal);
  const commit = (native: boolean | undefined) => {
    if (readFileSync(file, 'utf8') !== rawSessions || readFileSync(store.path, 'utf8') !== rawConfig)
      throw new Error('迁移期间设置或映射已改变，未覆盖新的内容。');
    writeJson(file, sessions);
    try { writeJson(store.path, { ...JSON.parse(rawConfig), nativeConversations: native }); }
    catch (error) { writeJson(file, JSON.parse(rawSessions)); throw error; }
  };
  if (mode === 'rollback') {
    if (journal.phase !== 'active') throw new Error('没有已完成且可回退的迁移。');
    for (const [key, old] of Object.entries(journal.previousSessions)) {
      const live = sessions[key];
      if (!live || live.threadId !== old.threadId) throw new Error('迁移后已创建新上下文，为避免覆盖，未回退。');
      live.nativeThreadIds = live.nativeThreadIds?.filter(id => !journal.entries[id]);
      live.activePrompt = old.activePrompt; live.promptPolicyVersion = old.promptPolicyVersion;
      live.sidebarPending = old.sidebarPending;
    }
    commit(journal.previousNative);
    journal.phase = 'rolledBack'; save();
    return { mode, restored: Object.keys(journal.previousSessions).length };
  }

  const entries: Entry[] = [];
  const owner = new Map<string, string>();
  const base = new CodexClient(config, logger);
  const desktop = base.desktop();
  const desktopSidebar = new DesktopSidebar(directory, logger, () => config.codexCommand);
  const native = new NativeConversations(directory, paths.root, desktopSidebar);
  try {
    for (const [key, session] of Object.entries(sessions)) {
      if (!key.startsWith(config.appId + ':')) continue;
      const [scope, ...rest] = key.slice(config.appId.length + 1).split(':');
      if ((scope !== 'group' && scope !== 'c2c') || !rest.join(':')) throw new Error('会话目标格式错误。');
      const target = { scope, targetId: rest.join(':') } as ReplyTarget;
      const history = paths.paths(target).history;
      const ids = new Set([session.threadId, session.previousThreadId]);
      if (existsSync(history)) for (const name of readdirSync(history)) {
        if (name.endsWith('.json') && uuid.test(name.slice(0, -5))) ids.add(name.slice(0, -5));
      }
      for (const id of ids) {
        if (!id) continue;
        if (!uuid.test(id) || owner.has(id)) throw new Error('会话编号无效或归属不唯一。');
        owner.set(id, key);
        if (session.nativeThreadIds?.includes(id)) continue;
        await base.start();
        const { thread } = await base.call('thread/read', { threadId: id, includeTurns: false });
        const source = thread?.id === id && thread.path ? await resolveRollout(thread.path, [sourceRoot]) : undefined;
        if (!source) throw new Error(`无法核实源会话目录：${id}`);
        const destination = join(home, 'sessions', relative(await realpath(sourceRoot), source.path.replace(/\.zst$/i, '')));
        if (!destination.startsWith(join(home, 'sessions') + sep) || !basename(destination).includes(id)) throw new Error('源会话文件名不匹配。');
        const receipt = journal.entries[id];
        if (receipt && (receipt.key !== key || receipt.sourceSize !== source.info.size ||
            receipt.sourceTime !== source.info.mtimeMs || relative(receipt.destination, destination)))
          throw new Error(`之前的迁移副本与源会话已分叉，未覆盖：${id}`);
        if (!receipt?.copied && (existsSync(destination) || existsSync(destination + '.zst'))) throw new Error(`桌面已存在同编号的会话，未覆盖：${id}`);
        const turns = await turnKeys(base, id);
        if (!turns.length) throw new Error(`未读到源会话的回合：${id}`);
        entries.push({ id, key, target, current: id === session.threadId, source, destination, turns });
      }
    }
    const summary = { mode, active: entries.filter(e => e.current).length, history: entries.filter(e => !e.current).length,
      turns: entries.reduce((n, e) => n + e.turns.length, 0), compressed: entries.filter(e => e.source.compressed).length };
    if (mode === 'plan' || !entries.length) return summary;
    await desktop.start();
    const unclaimed = entries.filter(e => !journal.entries[e.id]?.copied).map(e => e.id);
    if (unclaimed.length) {
      for (const archived of [false, true]) {
        const page = await desktop.call('thread/list', { includedThreadIds: unclaimed, archived, modelProviders: [],
          sourceKinds: ['appServer', 'cli', 'vscode', 'exec', 'unknown'], limit: 1 });
        if (page.data?.length) throw new Error('当前或已归档的桌面历史存在同编号会话，未覆盖。');
      }
    }
    for (const entry of entries) {
      if (journal.entries[entry.id]?.copied) continue;
      try {
        await desktop.call('thread/read', { threadId: entry.id, includeTurns: false });
        throw new Error(`桌面已存在同编号的会话，未覆盖：${entry.id}`);
      } catch (error) {
        if (!(error instanceof Error && /no rollout found|thread not loaded:|thread not found|no thread found|could not find thread/i.test(error.message))) throw error;
      }
    }

    const sidebar = await native.prepare(desktop);
    // Forked paginated histories depend on earlier rollouts, even on the first read.
    entries.sort((a, b) => a.id.localeCompare(b.id));
    for (const entry of entries) {
      const { id, key, source, destination } = entry;
      const receipt = journal.entries[id] ??= { key, destination, sourceSize: source.info.size,
        sourceTime: source.info.mtimeMs, turns: entry.turns.length };
      journal.previousSessions[key] ??= { ...sessions[key]! };
      if (!receipt.copied) {
        await copyHistory(entry);
        receipt.copied = true; save();
      }
    }
    for (const entry of entries) {
      const { id, key, target, current } = entry;
      const session = sessions[key]!;
      const receipt = journal.entries[id]!;
      const preset = config.presets[session.activePreset || ''];
      const prompt = conversationPrompt(config, target.scope, session, preset);
      if (!receipt.verified) {
        const permissions = sessionPermissions(config, session);
        const { thread } = await desktop.call('thread/resume', { threadId: id, path: entry.destination,
          excludeTurns: true, cwd: session.cwd || preset?.cwd || config.cwd, developerInstructions: prompt,
          sandbox: permissions.sandbox, approvalPolicy: permissions.approvalPolicy }, 120000);
        try {
          if (thread?.id !== id || !thread.path || relative(await realpath(thread.path), await realpath(entry.destination)))
            throw new Error(`桌面会话与迁移副本不一致：${id}`);
          const title = current ? session.name || '' : (session.name || target.targetId.slice(-6)) + ' · 历史 ' + basename(entry.destination).slice(8, 24).replace('T', ' ').replace(/-(\d\d)$/, ':$1');
          await native.organize(desktop, id, target, title, sidebar);
        } finally { await desktop.call('thread/unsubscribe', { threadId: id }); }
        receipt.verified = true; save();
      }
      const actual = await turnKeys(desktop, id);
      if (actual.length !== entry.turns.length || actual.some((turn, i) => turn !== entry.turns[i]))
        throw new Error(`回合编号或状态不一致，未切换映射：${id}（${entry.turns.length}/${actual.length}）`);
      if (current) {
        session.activePrompt = prompt; session.promptPolicyVersion = promptPolicyVersion;
        session.sidebarPending = undefined;
      }
      session.nativeThreadIds = [...new Set([...(session.nativeThreadIds || []), id])];
      logger.info(`${current ? '当前' : '历史'} ${id.slice(0, 8)} · ${actual.length} 回合已核对`);
    }
    // Keep one active conversation per peer. Older contexts remain available in Codex's archive.
    for (const entry of entries.filter(e => !e.current)) {
      const receipt = journal.entries[entry.id]!;
      if (receipt.archived) continue;
      await desktop.call('thread/archive', { threadId: entry.id }, 120000);
      receipt.archived = true; save();
    }
    for (const entry of entries) {
      unchanged(entry);
      const { thread } = await desktop.call('thread/read', { threadId: entry.id, includeTurns: false });
      if (thread?.id !== entry.id || thread.projectId !== sidebar.projectId || thread.modelProvider === openAIHttpProvider)
        throw new Error(`桌面会话项目或模型连接校验失败：${entry.id}`);
    }
    // Archiving can affect pagination of descendants. Check the resulting lineage too.
    for (const entry of entries.filter(e => e.current)) {
      const turns = await turnKeys(desktop, entry.id);
      if (turns.length !== entry.turns.length || turns.some((t, index) => t !== entry.turns[index]))
        throw new Error(`归档后的上下文校验失败：${entry.id}`);
    }
    for (const entry of entries.filter(e => e.current)) {
      try { await desktopSidebar.sync(sidebar.sectionName, entry.id, sidebar.projectPath); }
      catch (error) {
        sessions[entry.key]!.sidebarPending = true;
        logger.warn('桌面分组待同步，启动后将重试。' + (error instanceof Error ? error.message : error));
      }
    }
    commit(true);
    journal.phase = 'active'; save();
    return { ...summary, projectId: sidebar.projectId, sectionId: sidebar.sectionId };
  } finally { await base.close(); }
}
