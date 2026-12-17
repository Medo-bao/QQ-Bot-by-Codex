import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { writeJson } from './config.ts';
import type { ReplyTarget } from './types.ts';

export class QQDeliveryError extends Error {
  constructor(message: string, readonly remainingText?: string) { super(message); }
}

export interface ReplyOwner extends Pick<ReplyTarget, 'scope' | 'targetId'> {
  appId: string; threadId: string; senderId: string; restricted: boolean;
}

interface PendingReply extends ReplyOwner {
  text: string; createdAt: number; turnId?: string;
}

// Store only the unsent tail. Retrying is explicit, uses the new inbound
// message's reply window, and never starts another Codex turn.
export class PendingReplies {
  private readonly folder: string;
  constructor(directory: string) { this.folder = join(directory, 'pending-replies'); }

  private path(owner: ReplyOwner) {
    return join(this.folder, 'reply-' + encodeURIComponent(owner.threadId) + '-' + encodeURIComponent(owner.senderId) + '.json');
  }

  read(owner: ReplyOwner): PendingReply | undefined {
    const path = this.path(owner);
    if (!existsSync(path)) return;
    const value: PendingReply = JSON.parse(readFileSync(path, 'utf8'));
    if (owner.appId === value.appId && owner.scope === value.scope && owner.targetId === value.targetId &&
        owner.senderId === value.senderId && owner.threadId === value.threadId &&
        (!owner.restricted || value.restricted) && typeof value.text === 'string' && value.text.trim()) return value;
  }

  save(owner: ReplyOwner, text: string, turnId?: string) {
    if (!text.trim()) return;
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    writeJson(this.path(owner), { ...owner, text, turnId, createdAt: Date.now() });
  }

  async retry(owner: ReplyOwner, send: (text: string) => Promise<void>): Promise<boolean> {
    const pending = this.read(owner);
    if (!pending) return false;
    try { await send(pending.text); }
    catch (error) {
      if (error instanceof QQDeliveryError && error.remainingText)
        writeJson(this.path(owner), { ...pending, text: error.remainingText });
      throw error;
    }
    unlinkSync(this.path(owner));
    return true;
  }
}
