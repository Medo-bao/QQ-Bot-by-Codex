import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { writeJson } from './config.ts';
import { SessionStore } from './session-store.ts';
import { DesktopOrigin } from './desktop-origin.ts';
import { QQDeliveryError } from './pending-replies.ts';
import { DesktopAppClient } from './desktop-app-client.ts';
import { completeDesktopTurn, matchDesktopTurn, oversizedHistory, readDesktopPage } from './desktop-turn.ts';
import { openRolloutStream, resolveRollout } from './rollout.ts';
import type { Logger, ReplyTarget } from './types.ts';

interface LocalProject {
  projectId: string; label: string; path: string;
}

function taskPrompt(job: DesktopJob): string {
  return `QQ Bot 任务 #${job.id}\n以下是用户通过 QQ Bot 下达的任务，请在当前会话中执行，沿用本会话的设置。\n为确保结果匹配正确任务，请在首次进度和最终回复中各用单独一行原样写出上面的任务标识。无需调用其他会话或 QQ 发送工具，${job.notify ? '插件会自动回传结果' : '结果仅在任务记录中显示'}。\n\n${job.prompt}`;
}

interface DesktopJob {
  id: string; threadId: string; title: string; cwd: string; prompt: string; target: ReplyTarget; projectId?: string;
  status: 'queued' | 'submitting' | 'submitted' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'unknown';
  createdAt: number; updatedAt: number; baselineTurnId?: string; turnId?: string;
  progress?: string; result?: string; error?: string; notify: boolean; delivered?: boolean; deliveryError?: string;
  remainingText?: string;
}
const terminal = (job: DesktopJob) => ['completed', 'failed', 'cancelled', 'unknown'].includes(job.status);
const sourceKey = (target: ReplyTarget) => `${target.scope}:${target.targetId}`;

export class DesktopTasks {
  private readonly origin: DesktopOrigin;
  private client = new DesktopAppClient();
  private attachment = `${process.env.CODEX_APP_TOOLS_PIPE_PATH || ''}\0${process.env.CODEX_THREAD_ID || process.env.CODEX_SESSION_ID || ''}`;
  private jobs: DesktopJob[];
  private readonly path: string;
  private timer?: NodeJS.Timeout;
  private polling = false;
  private pollOffset = 0;
  private closed = false;
  private monitorError?: string;
  private readonly checkedRollouts = new Map<string, string>();
  private readonly delivering = new Set<string>();
  constructor(private readonly directory: string, private readonly logger: Logger,
    private readonly notify: (target: ReplyTarget, text: string) => Promise<unknown>, private readonly enabled: () => boolean,
    private readonly canNotify: () => boolean = () => true,
    command: () => string = () => 'codex') {
    this.origin = new DesktopOrigin(directory, logger, command);
    this.path = join(directory, 'desktop-jobs.json');
    this.jobs = existsSync(this.path) ? JSON.parse(readFileSync(this.path, 'utf8')) : [];
    for (const job of this.jobs) if (job.status === 'submitting') {
      job.status = 'unknown';
      job.error = job.projectId ? '创建期间后台已关闭，请在 Codex 中核实是否已创建会话。' : '后台在派发期间关闭，结果尚未确认，请查看目标会话后再决定是否重发。';
    }
    this.schedule();
  }
  get available(): boolean { return this.client.available; }
  async browserContext(): Promise<{ threadId: string; turnId: string }> {
    const threadId = this.client.callerThreadId;
    if (!threadId) throw new Error('尚未绑定桌面浏览器，请从 Codex 重新打开 QQ Bot。');
    const history = await this.client.call('read_thread', { threadId, hostId: 'local', turnLimit: 1, includeOutputs: false, maxOutputCharsPerItem: 1 });
    const turnId = history.turns?.[0]?.id;
    if (!turnId) throw new Error('无法读取绑定的桌面会话，请从 Codex 会话中重新打开 QQ Bot。');
    return { threadId, turnId };
  }
  attach(pipePath: string, threadId: string): void {
    if (!pipePath || !threadId) return;
    const attachment = `${pipePath}\0${threadId}`;
    if (attachment === this.attachment) return;
    this.attachment = attachment; this.monitorError = undefined;
    this.client.close(); this.client = new DesktopAppClient(pipePath, threadId);
    this.schedule();
  }
  private save(): void { writeJson(this.path, this.jobs); }
  private schedule(): void {
    if (this.closed || this.timer || !this.jobs.some(job => !terminal(job) || job.notify && !job.delivered && !job.deliveryError)) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.poll().finally(() => this.schedule()); }, this.monitorError ? 15000 : 3000);
    this.timer.unref();
  }
  listJobs(target: ReplyTarget) { return this.jobs.filter(job => sourceKey(job.target) === sourceKey(target)).map(job => ({ ...job, target: undefined, ...(this.monitorError && !terminal(job) ? { progress: this.monitorError } : {}) })).slice(-30).reverse(); }
  private managedThreads(): Set<string> {
    // Also exclude older QQ contexts after a reset, even when a caller supplies the ID directly.
    const ids = new Set(new SessionStore(this.directory).entries().flatMap(([, session]) => session.nativeThreadIds || []));
    // A rollback only switches routing. Previously copied histories must stay private.
    if (existsSync(this.directory)) for (const name of readdirSync(this.directory)) {
      if (!name.startsWith('native-migration-') || !name.endsWith('.json')) continue;
      const journal = JSON.parse(readFileSync(join(this.directory, name), 'utf8'));
      for (const id of Object.keys(journal.entries)) ids.add(id);
    }
    return ids;
  }
  async list(target: ReplyTarget, query = '', cursor?: string): Promise<unknown> {
    const result = await this.client.call('list_threads', { mode: 'history', source: 'codex', hostId: 'local', limit: 50, ...(cursor ? { cursor } : {}) });
    const managed = this.managedThreads();
    const threads = (result.threads || []).filter((thread: any) => !managed.has(thread.id) && thread.id !== this.client.callerThreadId && thread.id !== this.origin.threadId);
    const search = query.trim().toLowerCase();
    return { available: true, threads: threads.filter((thread: any) => !search || `${thread.title} ${thread.cwd}`.toLowerCase().includes(search)),
      nextCursor: result.nextCursor || null, jobs: this.listJobs(target) };
  }
  async read(threadId: string, cursor?: string): Promise<any> {
    if (this.managedThreads().has(threadId)) throw new Error('请选择其他桌面会话，不能通过项目调度访问 QQ 聊天。');
    return this.readPage(threadId, cursor, 8, 2500);
  }
  private async projects(query = ''): Promise<LocalProject[]> {
    const result = await this.client.call('list_projects', {});
    if (!Array.isArray(result.projects)) throw new Error('无法读取 Codex 本机项目列表。');
    const search = query.trim().toLowerCase();
    const projects: LocalProject[] = [];
    for (const item of result.projects) {
      if (item?.hostId !== 'local' || item.projectKind !== 'local' ||
          typeof item.projectId !== 'string' || !item.projectId || typeof item.path !== 'string' || !item.path) continue;
      const label = typeof item.label === 'string' && item.label.trim() ? item.label : item.path;
      if (!search || (label + ' ' + item.path).toLowerCase().includes(search)) {
        projects.push({ projectId: item.projectId, label, path: item.path });
      }
    }
    return projects;
  }
  private async create(target: ReplyTarget, params: Record<string, any>): Promise<Omit<DesktopJob, 'target'>> {
    if (params.thread_id !== undefined || typeof params.project_id !== 'string' || !params.project_id) throw new Error('新建会话需要选择一个本机项目。');
    if (typeof params.prompt !== 'string' || !params.prompt.trim() || params.prompt.length > 32000) throw new Error('请填写首条任务，最多 32000 字符。');
    if (params.title !== undefined && (typeof params.title !== 'string' || params.title.length > 120)) throw new Error('会话标题最多 120 字符。');
    if (params.notify_qq !== undefined && typeof params.notify_qq !== 'boolean') throw new Error('回传选项必须为布尔值。');
    // Recheck membership at submission. Only the desktop app resolves project IDs to workspaces.
    const project = (await this.projects()).find(item => item.projectId === params.project_id);
    if (!project) throw new Error('该本机项目已不可用，请刷新项目列表后重新选择。');
    const caller = await this.origin.caller(this.client);
    if (this.closed || !this.enabled()) throw new Error('桌面会话调度已关闭。');
    const title = params.title?.trim();
    const job: DesktopJob = { id: randomUUID(), threadId: '', projectId: project.projectId, cwd: project.path,
      title: title || project.label, target, prompt: params.prompt.trim(), notify: params.notify_qq !== false,
      status: 'submitting', progress: '正在创建本机会话…', createdAt: Date.now(), updatedAt: Date.now() };
    this.jobs.push(job); this.save();
    try {
      // Creation submits the first prompt. Never enqueue a second send_message_to_thread.
      const result = await this.client.call('create_thread', {
        target: { type: 'project', projectId: project.projectId, environment: { type: 'local' } },
        ...(title ? { title } : {}), prompt: taskPrompt(job),
      }, caller);
      const threadId = result?.threadId || result?.thread?.id || result?.id;
      if (typeof threadId !== 'string' || !threadId.trim() || threadId === caller.threadId || threadId === this.client.callerThreadId ||
          (result.hostId && result.hostId !== 'local') || (result.thread?.hostId && result.thread.hostId !== 'local')) {
        throw new Error('未返回有效的本机会话编号。');
      }
      job.threadId = threadId;
      const actualTitle = result.title || result.thread?.title;
      if (typeof actualTitle === 'string' && actualTitle.trim()) job.title = actualTitle;
      job.status = 'submitted';
      job.progress = '已新建本机会话并提交首条任务。';
    } catch (error) {
      job.status = 'unknown';
      job.progress = undefined;
      job.error = '创建结果未确认，请先在 Codex 中核实，避免重复创建。' + (error instanceof Error ? error.message : String(error));
    }
    job.updatedAt = Date.now();
    this.save(); this.schedule();
    const { target: _target, ...receipt } = job;
    return receipt;
  }
  async dispatch(target: ReplyTarget, threadId: string, prompt: string, notify = true): Promise<Omit<DesktopJob, 'target'>> {
    if (threadId === this.client.callerThreadId || threadId === this.origin.threadId) throw new Error('请选择其他桌面会话，不能向当前控制会话派发任务。');
    const history = await this.read(threadId);
    if (history.thread?.kind !== 'codex') throw new Error('只能调度已有的 Codex 会话。');
    const job: DesktopJob = { id: randomUUID(), threadId, title: history.thread.title, cwd: history.thread.cwd || '', prompt, target,
      status: 'queued', createdAt: Date.now(), updatedAt: Date.now(), notify };
    this.jobs.push(job); this.save();
    await this.poll(); this.schedule();
    const { target: _target, ...result } = job; return result;
  }
  async action(target: ReplyTarget, params: Record<string, any>): Promise<any> {
    if (params.action === 'projects') return { projects: await this.projects(params.query) };
    if (params.action === 'create') return this.create(target, params);
    if (params.action === 'list') return this.list(target, params.query, params.cursor);
    if (params.action === 'read') {
      if (typeof params.thread_id !== 'string' || !params.thread_id) throw new Error('请选择桌面会话。');
      return this.read(params.thread_id, params.cursor);
    }
    if (params.action === 'dispatch') {
      if (typeof params.thread_id !== 'string' || !params.thread_id || typeof params.prompt !== 'string' || !params.prompt.trim()) throw new Error('请选择目标会话并填写任务。');
      if (params.prompt.length > 32000) throw new Error('任务内容最多 32000 字符。');
      return this.dispatch(target, params.thread_id, params.prompt.trim(), params.notify_qq !== false);
    }
    if (params.action === 'jobs') return { available: this.available, jobs: this.listJobs(target) };
    const job = this.jobs.find(job => job.id === params.job_id && sourceKey(job.target) === sourceKey(target));
    if (!job) throw new Error('当前 QQ 会话中没有这项派发任务。');
    if (params.action === 'cancel') {
      if (job.status !== 'queued') throw new Error('任务已经交给桌面会话，请在目标会话中中止；此处只可取消尚未派发的任务。');
      job.status = 'cancelled'; job.result = '已取消等待派发的任务。'; job.notify = false; job.updatedAt = Date.now(); this.save();
    } else if (params.action === 'retry_delivery') {
      if (!terminal(job) || !job.notify || job.delivered || !job.deliveryError) throw new Error('该任务没有待重试的回传。');
      await this.deliver(job);
    }
    else throw new Error('未知桌面会话操作。');
    return { ...job, target: undefined };
  }
  private async taskHistory(threadId: string, cursor?: string): Promise<any> {
    return this.readPage(threadId, cursor, 4, 16000);
  }
  private async readPage(threadId: string, cursor: string | undefined, turnLimit: number, maxOutputCharsPerItem: number): Promise<any> {
    return readDesktopPage(this.client, threadId, { cursor, turnLimit, maxOutputCharsPerItem });
  }

  private async recoverCompletion(job: DesktopJob): Promise<boolean> {
    // Only a previously correlated, local task can use a native completion event.
    const turnId = job.turnId;
    if (!turnId) return false;
    try {
      const home = await realpath(process.env.CODEX_HOME || join(homedir(), '.codex'));
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(join(home, 'state_5.sqlite'), { readOnly: true });
      let rolloutPath: unknown;
      try { rolloutPath = db.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(job.threadId)?.rollout_path; }
      finally { db.close(); }
      if (typeof rolloutPath !== 'string') return false;
      const rollout = await resolveRollout(rolloutPath, [join(home, 'sessions'), join(home, 'archived_sessions')]);
      if (!rollout) return false;
      const { path, info } = rollout;
      const revision = `${path}\0${info.size}\0${info.mtimeMs}`;
      if (this.checkedRollouts.get(job.id) === revision) return false;
      const input = openRolloutStream(rollout);
      const lines = createInterface({ input, crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          if (!line.includes(turnId) || !line.includes('"task_complete"')) continue;
          let event;
          try { event = JSON.parse(line); } catch { continue; }
          const payload = event.payload;
          if (event.type !== 'event_msg' || payload?.type !== 'task_complete' || payload.turn_id !== turnId ||
            typeof payload.last_agent_message !== 'string' || !payload.last_agent_message.split(/\r?\n/).some((line: string) => line.trim() === `QQ Bot 任务 #${job.id}`)) continue;
          this.finish(job, { status: 'completed' }, payload.last_agent_message);
          job.progress = '已从原会话核对任务完成记录。';
          job.updatedAt = Date.now();
          this.checkedRollouts.delete(job.id);
          return true;
        }
      } finally { lines.close(); input.destroy(); }
      this.checkedRollouts.set(job.id, revision);
    } catch { /* Leave the task pending if no matching completion can be verified. */ }
    return false;
  }
  private async locate(job: DesktopJob, history: any): Promise<any> {
    const marker = `QQ Bot 任务 #${job.id}`;
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      const turns = history.turns || [];
      const baseline = turns.findIndex((turn: any) => turn.id === job.baselineTurnId);
      const turn = await matchDesktopTurn(this.client, job.threadId, history, { marker, cursor, turnLimit: 4, task: true,
        baseline: job.baselineTurnId, turnId: job.turnId, source: this.origin.threadId });
      if (turn) {
        job.turnId = turn.id;
        return turn.status === 'inProgress' ? turn : completeDesktopTurn(this.client, job.threadId, turn);
      }
      // Other desktop users can add turns between the snapshot and dispatch.
      // Only the task marker (or an already verified turn ID) establishes ownership.
      if (baseline >= 0) return;
      cursor = history.page?.nextCursor;
      if (!cursor || cursors.has(cursor)) return;
      cursors.add(cursor); history = await this.taskHistory(job.threadId, cursor);
    }
  }
  private finish(job: DesktopJob, turn: any, finalText?: string): void {
    if (turn.status === 'inProgress') return;
    job.status = turn.status === 'failed' ? 'failed' : turn.status === 'interrupted' ? 'cancelled' : 'completed';
    job.error = turn.error?.message;
    job.result = this.withoutMarker(job, finalText || (turn.items || []).filter((item: any) => item.type === 'agentMessage' && item.phase !== 'commentary').map((item: any) => item.text).join('\n\n')) || job.error || '目标会话任务已结束，请打开目标会话查看结果。';
  }
  private withoutMarker(job: DesktopJob, text: string): string {
    return text.split(/\r?\n/).filter(line => line.trim() !== `QQ Bot 任务 #${job.id}`).join('\n').trim();
  }
  async poll(): Promise<void> {
    if (this.polling || this.closed || !this.enabled() || !this.available) return;
    this.polling = true;
    try {
      const pending = this.jobs.filter(job => job.threadId && !terminal(job));
      const allTargets = [...new Set(pending.map(job => job.threadId))];
      const offset = this.pollOffset % (allTargets.length || 1);
      const targets = [...allTargets.slice(offset), ...allTargets.slice(0, offset)].slice(0, 8);
      this.pollOffset = (offset + targets.length) % (allTargets.length || 1);
      const jobs = pending.filter(job => targets.includes(job.threadId));
      if (jobs.length) {
        // Native wait_threads is bound to an active caller turn; background QQ jobs outlive that turn.
        const histories = await Promise.allSettled(targets.map(threadId => this.taskHistory(threadId)));
        const snapshots = new Map(targets.map((threadId, index) => [threadId, histories[index]]));
        this.monitorError = undefined;
        for (const job of jobs) {
          if (terminal(job)) continue;
          const snapshot = snapshots.get(job.threadId)!;
          if (snapshot.status === 'rejected') {
            if (oversizedHistory(snapshot.reason)) {
              if (!await this.recoverCompletion(job)) job.progress = '目标会话有回合超出读取上限，等待该任务的完成记录。';
            } else job.progress = `等待桌面连接恢复：${snapshot.reason instanceof Error ? snapshot.reason.message : snapshot.reason}`;
            continue;
          }
          const history = snapshot.value;
          const latest = history.turns?.[0]; job.updatedAt = Date.now();
          if (job.status === 'queued') {
            if (latest?.status === 'inProgress' || jobs.some(other => other !== job && other.threadId === job.threadId && ['submitting', 'submitted', 'running', 'waiting'].includes(other.status))) { job.progress = '目标会话正在工作，等待空闲后派发。'; continue; }
            const caller = await this.origin.caller(this.client);
            if (job.status !== 'queued' || this.closed || !this.enabled()) continue;
            if (job.threadId === caller.threadId || job.threadId === this.client.callerThreadId || this.managedThreads().has(job.threadId)) {
              job.status = 'cancelled'; job.error = '不能向控制会话派发任务。'; this.save(); continue;
            }
            job.baselineTurnId = latest?.id; job.status = 'submitting'; job.progress = '正在派发到桌面会话…'; this.save();
            try {
              await this.client.call('send_message_to_thread', { threadId: job.threadId, hostId: 'local', prompt: taskPrompt(job) }, caller);
              job.status = 'submitted'; job.progress = '已交给原会话，等待开始执行。';
            } catch (error) { job.status = 'unknown'; job.error = `派发结果未确认，请查看目标会话后再决定是否重发：${error instanceof Error ? error.message : error}`; }
            this.save(); continue;
          }
          let turn;
          try { turn = await this.locate(job, history); }
          catch (error) {
            if (!oversizedHistory(error)) throw error;
            if (!await this.recoverCompletion(job)) job.progress = '目标会话有回合超出读取上限，等待该任务的完成记录。';
            continue;
          }
          if (!turn) { job.progress = '等待目标会话确认任务标识，暂不回传其他轮次结果。'; continue; }
          const waiting = turn.status === 'inProgress' && history.thread?.status?.activeFlags?.some((flag: string) => /waiting|approval|input/i.test(flag));
          job.status = waiting ? 'waiting' : 'running';
          const message = turn.items?.findLast((item: any) => item.type === 'agentMessage');
          job.progress = waiting ? '目标会话正在等待确认，请在 Codex 中处理。' : message?.phase === 'commentary' ? this.withoutMarker(job, message.text) || '原会话正在执行任务。' : '原会话正在执行任务。';
          this.finish(job, turn);
        }
      }
      for (const job of this.jobs) {
        if (this.closed || !this.canNotify()) break;
        if (terminal(job) && job.notify && !job.delivered && !job.deliveryError) await this.deliver(job);
      }
      if (jobs.length) this.save();
    } catch (error) {
      const message = `等待桌面连接恢复：${error instanceof Error ? error.message : error}`;
      if (this.monitorError !== message) this.logger.warn(message);
      this.monitorError = message;
    } finally { this.polling = false; }
  }
  private async deliver(job: DesktopJob): Promise<void> {
    if (this.delivering.has(job.id)) return;
    this.delivering.add(job.id);
    try {
      await this.notify(job.target, job.remainingText ?? `Codex 会话「${job.title}」${job.status === 'completed' ? '已完成' : job.status === 'cancelled' ? '已中止' : '状态提醒'}\n\n${job.result || job.error || job.progress || ''}`);
      job.delivered = true; job.deliveryError = undefined; job.remainingText = undefined;
    } catch (error) {
      if (error instanceof QQDeliveryError && error.remainingText) job.remainingText = error.remainingText;
      job.deliveryError = error instanceof Error ? error.message : String(error);
    } finally { this.delivering.delete(job.id); }
    this.save();
  }
  close(): void { this.closed = true; if (this.timer) clearTimeout(this.timer); this.client.close(); }
}
