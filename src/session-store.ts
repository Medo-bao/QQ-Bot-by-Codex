import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJson, type BotConfig } from './config.ts';
import { z } from 'zod';
import { normalizePermissions } from './permissions.ts';
import { imageGenerationModes } from './image-generation.ts';
import type { ContextUsage } from './context-usage.ts';

export const sessionNameSchema = z.string().trim().max(80, '会话名称最多 80 个字符。');
export const sessionSettingsSchema = z.object({
  model: z.string().trim(), modelProvider: z.string().trim(), cwd: z.string().trim(), preset: z.string().trim(),
  imageMode: z.enum(['', ...imageGenerationModes]),
  effort: z.enum(['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
  prompt: z.string().nullable(),
  sandbox: z.enum(['', 'read-only', 'workspace-write', 'danger-full-access']),
  approvalPolicy: z.enum(['', 'untrusted', 'on-request', 'never']),
  approvalsReviewer: z.enum(['', 'user', 'auto_review']),
  networkAccess: z.enum(['', 'enabled', 'disabled']),
  webSearch: z.enum(['', 'disabled', 'cached', 'indexed', 'live']),
  contextWindow: z.number().int().min(0).nullable(),
}).partial().strict().transform(patch => patch.sandbox === 'danger-full-access'
  ? { ...patch, approvalPolicy: 'never' as const, approvalsReviewer: 'user' as const, networkAccess: 'enabled' as const } : patch);
export type SessionSettings = z.infer<typeof sessionSettingsSchema>;
export function sessionRole(config: BotConfig, scope: string, peerId: string) {
  const { permissionMode, ownerId, permissionUsers, permissionGroups } = config.access;
  if (!peerId || (scope !== 'c2c' && scope !== 'group')) return 'guest';
  if (scope === 'c2c' && ownerId === peerId) return 'owner';
  if (permissionMode === 'open') return 'configured';
  if (permissionMode === 'allowlist' && (scope === 'group' ? permissionGroups : permissionUsers).includes(peerId)) return 'trusted';
  return scope === 'group' ? 'group' : 'guest';
}

export function effectivePermissions(config: BotConfig, session: Parameters<typeof sessionPermissions>[1], scope: string, peerId: string) {
  const role = sessionRole(config, scope, peerId);
  return role === 'guest' || role === 'group'
    ? { sandbox: 'read-only', approvalPolicy: 'never', approvalsReviewer: 'user', webSearch: 'disabled', networkAccess: false } as const
    : sessionPermissions(config, session);
}
export function sessionPermissions(config: BotConfig, session: Pick<SessionSettings, 'sandbox' | 'approvalPolicy' | 'approvalsReviewer' | 'networkAccess' | 'webSearch'>) {
  return normalizePermissions({ sandbox: session.sandbox || config.sandbox, approvalPolicy: session.approvalPolicy || config.approvalPolicy,
    approvalsReviewer: session.approvalsReviewer || config.approvalsReviewer,
    networkAccess: session.networkAccess ? session.networkAccess === 'enabled' : config.networkAccess, webSearch: session.webSearch || config.webSearch });
}
export interface SavedSession extends Omit<SessionSettings, 'effort'> {
  name?: string;
  // Records only bot-created desktop IDs. An existing isolated thread never changes home.
  nativeThreadIds?: string[];
  sidebarPending?: boolean;
  threadId?: string; effort?: string; activePreset?: string; activePrompt?: string;
  promptPolicyVersion?: number; previousThreadId?: string;
  contextUsage?: ContextUsage;
}

export class SessionStore {
  private readonly path: string;
  private sessions: Record<string, SavedSession>;
  constructor(directory: string) {
    this.path = join(directory, 'sessions.json');
    this.sessions = this.readDisk();
    let changed = false;
    for (const session of Object.values(this.sessions)) {
      for (const key of ['autoCompact', 'autoCompactThreshold']) if (key in session) {
        delete (session as Record<string, unknown>)[key]; changed = true;
      }
    }
    if (changed) writeJson(this.path, this.sessions);
  }
  get(key: string): SavedSession { return this.sessions[key] || {}; }
  entries(): Array<[string, SavedSession]> { return Object.entries(this.sessions); }
  list(appId: string) {
    return this.entries().flatMap(([key, session]) => {
      if (!key.startsWith(`${appId}:`)) return [];
      const [scope, ...target] = key.slice(appId.length + 1).split(':');
      if ((scope !== 'c2c' && scope !== 'group') || !target.length) return [];
      return [{ ...session, scope, peerId: target.join(':'), busy: false, queued: 0, loaded: false }];
    });
  }
  private readDisk(): Record<string, SavedSession> {
    let raw: string;
    try { raw = readFileSync(this.path, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw error; }
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`会话记录格式错误：${this.path}`);
    return data;
  }
  set(key: string, session: SavedSession): void {
    // A stale store must not overwrite other peers saved by another writer.
    // A corrupt/unreadable file is an error, never an empty replacement map.
    const merged = { ...this.readDisk(), [key]: session };
    writeJson(this.path, merged);
    this.sessions = merged;
  }
}
