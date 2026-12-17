import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { writeJson } from './config.ts';
import type { DesktopSidebar } from './desktop-sidebar.ts';
import type { CodexClient } from './codex-client.ts';
import type { ReplyTarget } from './types.ts';

const sectionName = 'QQ Bot';
interface Sidebar { sectionId: string; projectId: string; sectionName: string; projectPath: string }
type SavedSidebar = Partial<Sidebar> & { key?: string };

export function conversationTitle(target: ReplyTarget, name: string): string {
  const kind = target.scope === 'group' ? '群聊' : '私聊';
  const label = name.trim().replace(/[\r\n]+/g, ' ') || target.targetId.slice(-6);
  return label === kind ? kind : `${kind} · ${label}`;
}

export class DesktopTurnBusy extends Error {
  constructor() { super('此会话正在 Codex 中执行任务。'); }
}

// Resolve one shared section even if several chats arrive together. A renamed
// section keeps its ID. An ambiguous name must never redirect private messages.
export class NativeConversations {
  private readonly file: string;
  private resolving?: Promise<Sidebar>;

  constructor(directory: string, private readonly storageRoot = join(directory, 'storage'), private readonly desktop?: DesktopSidebar) {
    this.file = join(directory, 'native-section.json');
  }

  get projectPath() {
    return (existsSync(this.file) && JSON.parse(readFileSync(this.file, 'utf8')).projectPath as string) || join(this.storageRoot, sectionName);
  }

  private async resolveSidebar(client: CodexClient): Promise<Sidebar> {
    const saved: SavedSidebar = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : {};
    const section = await this.resolveSection(client, saved.sectionId);
    const sectionId = section.id;
    const projectPath = saved.projectPath || this.projectPath;
    const key = saved.key || randomUUID();
    // Persist the creation key before the RPC. A lost reply must not create a second project.
    if (!saved.key || saved.sectionId !== sectionId) writeJson(this.file, { ...saved, key, sectionId, projectPath });
    let cursor: string | undefined;
    const candidates: { id: string; owned: boolean }[] = [];
    let original = false;
    do {
      const page = await client.call('project/list', { limit: 100, ...(cursor ? { cursor } : {}) }, 5000);
      for (const project of page.data) {
        if (project.id === saved.projectId) original = true;
        if (project.roots?.some((root: { path: string }) => !relative(root.path, projectPath)))
          candidates.push({ id: project.id, owned: project.metadata?.qqbot === key });
      }
      cursor = page.nextCursor;
    } while (cursor);
    // The desktop may have registered this folder after the headless bootstrap.
    // Prefer its exact project only when confirmed by the desktop, never match the parent repository.
    const external = candidates.filter(p => !p.owned);
    const selected = external.length === 1 && external[0]!.id !== saved.projectId &&
      (await this.desktop?.snapshot([], projectPath).catch(() => undefined))?.project
      ? external[0] : candidates.find(p => p.id === saved.projectId || !saved.projectId && p.owned);
    if (selected) {
      mkdirSync(projectPath, { recursive: true });
      if (selected.id !== saved.projectId) writeJson(this.file, { key, sectionId, projectId: selected.id, projectPath });
      return { sectionId, projectId: selected.id, sectionName: section.name, projectPath };
    }
    if (original || candidates.length) throw new Error('QQ Bot 项目目录已经变化或存在同名项目，未更改归属。');
    if (saved.projectId) throw new Error('原 QQ Bot 项目已不可用，请检查当前 Codex 账号和项目。');
    mkdirSync(projectPath, { recursive: true });
    const result = await client.call('project/create', { idempotencyKey: key, name: sectionName,
      roots: [{ path: projectPath }], metadata: { qqbot: key } }, 10000);
    const projectId = result.project?.id;
    if (!projectId || typeof projectId !== 'string') throw new Error('Codex 未返回项目编号。');
    writeJson(this.file, { sectionId, projectId, projectPath, key });
    return { sectionId, projectId, sectionName: section.name, projectPath };
  }

  private async resolveSection(client: CodexClient, saved?: string, refreshed = false): Promise<{ id: string; name: string }> {
    const matching: { id: string; name: string }[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.call('threadSection/list', { limit: 100, ...(cursor ? { cursor } : {}) }, 5000);
      for (const section of page.data) {
        if (section.id && section.id === saved) return section;
        if (section.id && section.name === sectionName) matching.push(section);
      }
      cursor = page.nextCursor;
    } while (cursor);
    if (matching.length > 1) throw new Error('存在多个名为 QQ Bot 的侧栏分组，请先在 Codex 中区分名称。');
    if (matching[0]) return matching[0];
    if (refreshed) throw new Error('等待 Codex 完成侧栏同步。');
    if (await this.desktop?.sync(sectionName)) return this.resolveSection(client, saved, true);
    const sectionId = (await client.call('threadSection/create', { name: sectionName }, 5000)).section?.id;
    if (!sectionId || typeof sectionId !== 'string') throw new Error('Codex 未返回侧栏分组编号。');
    return { id: sectionId, name: sectionName };
  }

  async prepare(client: CodexClient): Promise<Sidebar> {
    await client.start();
    this.resolving ??= this.resolveSidebar(client).finally(() => { this.resolving = undefined; });
    return this.resolving;
  }

  async organize(client: CodexClient, threadId: string, target: ReplyTarget, name: string, sidebar?: Sidebar): Promise<void> {
    const { sectionId, projectId, sectionName, projectPath } = sidebar || await this.prepare(client);
    await client.call('thread/metadata/update', { threadId, projectId }, 10000);
    await client.call('thread/name/set', { threadId, name: conversationTitle(target, name) }, 5000);
    await client.call('thread/section/move', { threadId, sectionId }, 5000);
    // Batch imports finish archiving old contexts before exposing active chats to the window.
    if (!sidebar) await this.desktop?.sync(sectionName, threadId, projectPath);
  }

  async checkIdle(client: CodexClient, threadId: string): Promise<void> {
    const { data } = await client.call('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
    if (data[0]?.status === 'inProgress') throw new DesktopTurnBusy();
  }
}
