import { randomBytes } from 'node:crypto';
import type { BotConfig } from './config.ts';

export const pairingLists = { c2c: 'c2cAllow', group: 'groupAllow', command: 'commandAllow' } as const;
export type PairingScope = keyof typeof pairingLists;

export function pairingCode(text: string): string | undefined {
  return /^(?:<@!?[^>]+>\s*)?(QQ-[A-F\d]{16})$/i.exec(text.trim())?.[1]?.toUpperCase();
}

interface Invitation {
  code: string;
  expiresAt: number;
  appId: string;
  revoked: Set<string>;
}

/** One reusable, short-lived invitation per list, stored only in the daemon. */
export class PairingCodes {
  private readonly invitations = new Map<PairingScope, Invitation>();

  issue(appId: string, scope: PairingScope) {
    const code = `QQ-${randomBytes(8).toString('hex').toUpperCase()}`;
    const expiresAt = Date.now() + 10 * 60 * 1000;
    this.invitations.set(scope, { code, expiresAt, appId, revoked: new Set() });
    return { scope, code, expiresAt };
  }

  find(code: string, appId: string) {
    for (const [scope, invite] of this.invitations) {
      if (Date.now() >= invite.expiresAt) this.invitations.delete(scope);
      else if (invite.appId === appId && invite.code === code) return { scope, revoked: invite.revoked };
    }
  }

  reconcile(previous: BotConfig, current: BotConfig): void {
    if (previous.appId !== current.appId || previous.appSecret !== current.appSecret) {
      this.invitations.clear();
      return;
    }
    for (const [scope, invite] of this.invitations) {
      const key = pairingLists[scope];
      const allowed = new Set(current.access[key]);
      for (const id of previous.access[key]) if (!allowed.has(id)) invite.revoked.add(id);
    }
  }
}
