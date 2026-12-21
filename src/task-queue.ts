import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from './qq-transport.ts';
import type { TurnActivity } from './turn-activity.ts';

/** QQ can replay a gateway event on resume. Only the original message ID identifies a delivery. */
export class MessageReceipts {
  private readonly seen = new Map<string, number>();

  async accept(message: IncomingMessage, process: () => Promise<void>): Promise<void> {
    const { scope, targetId, msgId } = message.target;
    if (!msgId) return process();
    const key = JSON.stringify([scope, targetId, message.senderId, msgId]);
    const now = Date.now();
    if ((this.seen.get(key) || 0) > now) return;
    this.seen.set(key, Infinity);
    try { await process(); }
    finally {
      // Keep in-flight entries until completion. Move completed entries to the end in expiry order.
      this.seen.delete(key);
      this.seen.set(key, Date.now() + 300_000);
      for (const [id, until] of this.seen) {
        if (until === Infinity) continue;
        if (this.seen.size <= 2048 && until > Date.now()) break;
        this.seen.delete(id);
      }
    }
  }
}

interface Job {
  id: string;
  messages: IncomingMessage[];
  generation: number;
  queuedAt: number;
  startedAt?: number;
  mergeable: boolean;
  notice?: NodeJS.Timeout;
  finishing?: boolean;
  editable: boolean;
  run: (messages: IncomingMessage[]) => Promise<void>;
  done: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
  guidance: {
    ready: Promise<string | undefined>;
    resolveTurn: (turnId?: string) => void;
    pending: number;
    accepted: number;
  };
}

function describeJob(job: Job) {
  const message = job.messages[0]!;
  const local = message.senderId === 'qqbot-local-ui';
  return {
    id: job.id, queuedAt: job.queuedAt, startedAt: job.startedAt, editable: job.editable && !job.startedAt,
    source: local ? '本机' : message.senderName || (message.target.scope === 'group' ? '群成员 · ' + message.senderId.slice(-6) : 'QQ'),
    count: job.messages.length,
    text: job.messages.map(m => m.text.trim()).join('\n'),
    quoted: Boolean(message.reference),
    files: message.attachments.map(f => f.filename || f.content_type || '附件'),
  };
}
export type QueueItem = ReturnType<typeof describeJob>;
export type QueueView = { revision: string; current?: QueueItem; items: QueueItem[]; phase?: string };

function plainText(message: IncomingMessage): boolean {
  return !message.attachments.length && !message.reference && !message.envelope && !message.text.trimStart().startsWith('/');
}

const stages: Record<string, string> = {
  tool: '正在使用工具', command: '正在运行命令', search: '正在查找资料',
  files: '正在编辑文件', image: '正在生成图片', context: '正在压缩上下文',
};

interface TaskState {
  activity: TurnActivity;
  ending?: boolean;
  cancelled?: boolean;
  replySpeech?: string;
}

/** Only user turns occupy queue positions. Steering and thread maintenance share the serial lock separately. */
export class SessionTasks {
  private readonly pending: Job[] = [];
  private current?: Job;
  private revision: string = randomUUID();

  separate() {
    const tail = this.pending.at(-1);
    if (tail) tail.mergeable = false;
  }

  // Bind early follow-ups to this job, never to whichever turn happens to run next.
  guidance(senderId: string, generation: number) {
    const job = this.current;
    if (job && !job.finishing && job.generation === generation && job.messages[0]!.senderId === senderId)
      return job.guidance;
  }

  turnStarted(turnId: string) {
    this.current?.guidance.resolveTurn(turnId);
  }

  append(message: IncomingMessage, generation: number) {
    const tail = this.pending.at(-1);
    if (!tail?.mergeable || generation !== tail.generation || !plainText(message) ||
        tail.messages[0]!.senderId !== message.senderId || Date.now() - tail.queuedAt > 3000 ||
        tail.messages.length >= 4 || tail.messages.reduce((length, part) => length + part.text.length, message.text.length) > 2000) return;
    tail.messages.push(message);
    this.revision = randomUUID();
    return tail.done;
  }

  enqueue(message: IncomingMessage, generation: number, merge: boolean, occupied: boolean, editable: boolean, run: Job['run']) {
    const dispatch = this.current?.generation !== generation && !this.pending.some(job => job.generation === generation);
    let resolve!: () => void, reject!: (error: unknown) => void;
    const done = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
    let resolveTurn!: (turnId?: string) => void;
    const ready = new Promise<string | undefined>(resolve => { resolveTurn = resolve; });
    const job: Job = { id: randomUUID().slice(0, 8), messages: [message], generation, queuedAt: Date.now(),
      guidance: { ready, resolveTurn, pending: 0, accepted: 0 },
      mergeable: occupied && merge && plainText(message), editable, run, done, resolve, reject };
    if (occupied) this.pending.push(job);
    else this.current = job;
    this.revision = randomUUID();
    const position = occupied ? this.pending.filter(entry => entry.generation === generation).length : 0;
    return { id: job.id, done, position, dispatch };
  }

  // One serial worker per generation. Read the order only when the next turn can start.
  async drain(generation: number, finished: () => void) {
    while (true) {
      const job = this.current ?? this.pending[0];
      if (!job || job.generation !== generation) return;
      if (!this.current) this.current = this.pending.shift();
      job.startedAt = Date.now();
      this.revision = randomUUID();
      try { await job.run(job.messages); job.resolve(); }
      catch (error) { job.reject(error); }
      finally {
        job.guidance.resolveTurn();
        clearTimeout(job.notice);
        this.current = undefined;
        this.revision = randomUUID();
        finished();
      }
    }
  }

  remind(onLongTask: () => void) {
    if (this.current) this.current.notice = setTimeout(onLongTask, 60_000).unref();
  }

  finishing() {
    if (!this.current) return;
    this.current.guidance.resolveTurn();
    clearTimeout(this.current.notice);
    this.current.finishing = true;
  }

  view(): QueueView {
    return { revision: this.revision, current: this.current && describeJob(this.current), items: this.pending.map(describeJob) };
  }

  positions(sender: string) {
    return this.pending.flatMap((job, i) => job.messages[0]!.senderId === sender
      ? ['第 ' + (i + 1) + ' 位 · ' + job.id + (job.messages.length > 1 ? ' · 合并 ' + job.messages.length + ' 条' : '')] : []);
  }

  clear() {
    const removed = this.pending.splice(0);
    for (const job of removed) job.resolve();
    this.revision = randomUUID();
    return removed.length;
  }

  manage(params: Record<string, unknown>, sender?: string) {
    const index = this.pending.findIndex(job => job.id === params.id && (!sender || job.messages[0]!.senderId === sender));
    const job = this.pending[index];
    // Other items can arrive while a local draft is open. Never overwrite another editor.
    const sameDraft = params.operation === 'edit' && job?.editable && params.previous === job.messages[0]!.text;
    if (!sender && params.revision !== this.revision && !sameDraft)
      throw new Error('队列已变化，请核对最新列表后重试。');
    if (!sender && params.operation === 'clear') return this.clear();
    if (!job) throw new Error('未找到可操作的排队项，可能已经开始执行。');
    if (params.operation === 'cancel') {
      this.pending.splice(index, 1);
      job.resolve();
    } else if (!sender && params.operation === 'edit' && job.editable) {
      const text = typeof params.text === 'string' && params.text.trim();
      if (!text || text.startsWith('/')) throw new Error('请输入普通消息，不能改为命令。');
      job.messages[0]!.text = text;
    } else {
      const to = params.operation === 'first' ? 0 : params.operation === 'up' ? index - 1 : params.operation === 'down' ? index + 1 : -1;
      if (sender || to < 0 || to >= this.pending.length) throw new Error('无效的排队操作。');
      this.pending.splice(index, 1);
      this.pending.splice(to, 0, job);
    }
    // A new burst must never merge across an explicit queue change.
    for (const entry of this.pending) entry.mergeable = false;
    this.revision = randomUUID();
    return params.operation === 'cancel' ? 1 : 0;
  }

  snapshot(generation: number, active: TaskState | undefined, awaitingAnswer: boolean) {
    const pending = this.pending.filter(job => job.generation === generation);
    if (!this.current && !pending.length) return;
    let phase = this.current?.finishing ? '正在整理记录' : this.current ? '正在准备' : '等待执行';
    let completedSteps = 0;
    if (active) {
      phase = '正在处理';
      for (const item of active.activity.activities.values()) {
        if (!stages[item.kind]) continue;
        if (item.status === 'running') phase = stages[item.kind]!;
        if (item.status === 'completed') completedSteps++;
      }
      if (active.activity.retrying) phase = 'Codex 正在重试';
      if (active.ending) phase = '正在发送回复';
      if (active.replySpeech === 'pending') phase = '正在合成语音';
      if (awaitingAnswer) phase = '等待回答或确认';
    }
    if (active?.cancelled || this.current && this.current.generation !== generation) phase = '正在中止';
    return { phase, startedAt: this.current?.startedAt, completedSteps, waiting: pending.length, revision: this.revision,
      guiding: this.current?.guidance.pending ?? 0, guided: this.current?.guidance.accepted ?? 0,
      oldestQueuedAt: pending.length ? Math.min(...pending.map(job => job.queuedAt)) : undefined,
      merged: (this.current?.messages.length || 1) - 1 };
  }
}

export function describeTask(task: ReturnType<SessionTasks['snapshot']>): string {
  if (!task) return '空闲';
  const seconds = task.startedAt ? Math.max(0, Math.floor((Date.now() - task.startedAt) / 1000)) : 0;
  const duration = seconds < 60 ? seconds + ' 秒' : Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒';
  return [task.phase, task.startedAt && '已运行 ' + duration, task.completedSteps && '已完成 ' + task.completedSteps + ' 步',
    task.guiding && '正在引导 ' + task.guiding + ' 条', task.guided && '已引导 ' + task.guided + ' 条',
    task.waiting && '排队 ' + task.waiting + ' 项'].filter(Boolean).join(' · ');
}
