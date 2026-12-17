import { relative } from 'node:path';
import { DesktopAppClient } from './desktop-app-client.ts';
import { DesktopAttachmentStore } from './desktop-attachment.ts';
import { DesktopOrigin } from './desktop-origin.ts';
import type { Logger } from './types.ts';
import { desktopPhase, type DesktopPhase } from './native-writer.ts';

// A running desktop caches its own sidebar IDs; they are distinct from the
// app-server UUIDs. Reconcile through the desktop's own tools, never its settings DB.
export async function syncDesktopSidebar(client: DesktopAppClient, origin: DesktopOrigin, name: string,
  threadId?: string, projectPath?: string): Promise<boolean> {
  const caller = await origin.caller(client);
  const recent = await client.call('list_threads', { mode: 'recent', limit: threadId ? 50 : 1 }, caller);
  const matches = recent.sections?.filter((s: { name: string }) => s.name === name);
  if (!matches || matches.length > 1) throw new Error('桌面 QQ Bot 分组无法唯一定位。');
  const section = matches[0];
  if (!threadId) {
    // Only called when the native server has no matching section either.
    if (!section) await client.call('create_sidebar_section', { name }, caller);
    return true;
  }
  if (!section?.sectionId) throw new Error('桌面尚未显示 QQ Bot 分组，请稍后刷新。');
  const itemKey = `codex:thread:local:${threadId}`;
  const target = { threadId, source: 'codex', hostId: 'local' };
  if (projectPath) {
    const { projects } = await client.call('list_projects', {}, caller);
    const registered = projects.filter((p: any) => p.hostId === 'local' && p.projectKind === 'local' &&
      p.projectId && p.path && !relative(p.path, projectPath));
    if (registered.length === 1) {
      const current = recent.threads?.find((t: any) => t.id === threadId && t.hostId === 'local');
      if (!current || current.projectId !== registered[0].projectId)
        await client.call('move_thread_to_project', { ...target, projectId: registered[0].projectId }, caller);
    }
  }
  if (!section.itemKeys?.includes(itemKey)) {
    const moved = await client.call('move_thread_to_sidebar_section', { ...target, sectionId: section.sectionId }, caller);
    if (moved?.threadId !== threadId || moved.sectionId !== section.sectionId) throw new Error('桌面未确认会话分组。');
  }
  return true;
}

export class DesktopSidebar {
  private readonly origin: DesktopOrigin;
  constructor(private readonly directory: string, private readonly logger: Logger, command: () => string) {
    this.origin = new DesktopOrigin(directory, logger, command);
  }

  connect() {
    const attachment = new DesktopAttachmentStore(this.directory, this.logger).read();
    if (attachment) return new DesktopAppClient(attachment.pipePath, attachment.threadId);
  }

  async writer(threadId: string) {
    const app = this.connect();
    if (!app) return;
    try {
      const caller = await this.origin.caller(app);
      if (caller.threadId === threadId) throw new Error('不能把 QQ 消息发送到派发来源。');
      return { app, caller };
    } catch (error) { app.close(); throw error; }
  }

  async snapshot(ids: string[], path: string) {
    const app = this.connect();
    if (!app) return;
    try {
      const [recent, list] = await Promise.all([
        app.call('list_threads', { mode: 'recent', limit: 50 }), app.call('list_projects', {}),
      ]);
      const matches = list.projects?.filter((p: any) => p.hostId === 'local' && p.projectKind === 'local' &&
        p.projectId && p.path && !relative(p.path, path)) || [];
      const project = matches.length === 1 ? matches[0].projectId as string : undefined;
      const sessions = new Map<string, { phase: DesktopPhase; assigned: boolean; updated?: number }>();
      for (const row of recent.threads || []) {
        if (row.hostId !== 'local' || !ids.includes(row.id)) continue;
        const status = typeof row.status === 'string' ? { type: row.status } : row.status;
        sessions.set(row.id, { phase: desktopPhase(status), assigned: !!project && row.projectId === project, updated: row.updatedAt });
      }
      return { project, sessions };
    } finally { app.close(); }
  }

  async sync(name: string, threadId?: string, projectPath?: string): Promise<boolean> {
    const client = this.connect();
    if (!client) return false;
    try { return await syncDesktopSidebar(client, this.origin, name, threadId, projectPath); }
    finally { client.close(); }
  }
}
