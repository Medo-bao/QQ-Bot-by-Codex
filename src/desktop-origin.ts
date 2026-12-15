import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CodexClient } from './codex-client.ts';
import { writeJson } from './config.ts';
import type { DesktopAppClient } from './desktop-app-client.ts';
import type { Logger } from './types.ts';

type Origin = { threadId: string; turnId: string };
const title = 'QQ Bot';

// A desktop attachment supplies transport and browser context. Only this bot-owned
// thread may be the source of a delegation, even after the user opens another chat.
export class DesktopOrigin {
  private readonly path: string;
  private readonly cwd: string;
  private pending?: Promise<Origin>;
  private saved?: Origin;

  constructor(directory: string, private readonly logger: Logger, private readonly command: () => string) {
    this.path = join(directory, 'desktop-origin.json');
    this.cwd = join(directory, 'desktop-origin');
  }

  get threadId(): string | undefined {
    if (!this.saved && existsSync(this.path)) {
      const value = JSON.parse(readFileSync(this.path, 'utf8'));
      if (typeof value?.threadId !== 'string' || !value.threadId || typeof value.turnId !== 'string' || !value.turnId)
        throw new Error('QQ Bot 派发来源记录不完整，请检查 desktop-origin.json。');
      this.saved = value;
    }
    return this.saved?.threadId;
  }

  async caller(desktop: DesktopAppClient): Promise<Origin> {
    const first = !this.threadId;
    if (first) this.pending ??= this.create().finally(() => { this.pending = undefined; });
    const origin = this.saved || await this.pending!;
    // The app's projection can trail the new rollout. Never substitute the chat
    // that happened to load the plugin, including on a failed re-attachment.
    for (let attempt = 0; ; attempt++) {
      try {
        const { thread, turns } = await desktop.call('read_thread', {
          threadId: origin.threadId, hostId: 'local', turnLimit: 1, includeOutputs: false, maxOutputCharsPerItem: 1,
        });
        if (thread?.id !== origin.threadId || thread.hostId !== 'local' || thread.kind !== 'codex' ||
            thread.title !== title || !thread.cwd || relative(this.cwd, thread.cwd) ||
            turns?.[0]?.id !== origin.turnId || turns[0].status !== 'completed')
          throw new Error('专用会话的名称、位置或初始回合已改变。');
        return origin;
      } catch (error) {
        if (!first || attempt >= 5) throw new Error('无法核实 QQ Bot 派发来源，未提交任务。' + (error instanceof Error ? error.message : error));
        await delay(300);
      }
    }
  }

  private async create(): Promise<Origin> {
    mkdirSync(this.cwd, { recursive: true });
    const client = new CodexClient({
      desktopHome: process.env.CODEX_HOME || join(homedir(), '.codex'), cwd: this.cwd,
      codexCommand: this.command(), codexArgs: [], responsesTransport: 'auto', reduceHistoryMedia: false,
    }, this.logger);
    try {
      await client.start();
      const { thread } = await client.call('thread/start', {
        cwd: this.cwd, sandbox: 'read-only', approvalPolicy: 'never', serviceName: title, historyMode: 'paginated',
      });
      const threadId = thread?.id;
      if (!threadId || thread.ephemeral) throw new Error('未能初始化 QQ Bot 专用派发会话。');
      // Desktop delegation needs an actual completed turn. This fixed local
      // greeting never interpolates user data and does not request a model turn.
      await client.call('thread/shellCommand', { threadId, command: 'echo QQ Bot', timeoutMs: 5000 });
      await client.call('thread/name/set', { threadId, name: title });
      for (let attempt = 0; attempt < 40; attempt++) {
        const result = await client.call('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'full' });
        const turn = result.data?.[0];
        if (turn?.id && turn.status === 'completed') {
          const record = { threadId, turnId: turn.id };
          writeJson(this.path, record);
          this.saved = record;
          return record;
        }
        if (turn?.status === 'failed' || turn?.status === 'interrupted') break;
        await delay(200);
      }
      throw new Error('QQ Bot 专用会话初始化未完成，未提交任务。');
    } finally { await client.close(); }
  }
}
