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
  messages: IncomingMessage[];
  generation: number;
  queuedAt: number;
  startedAt?: number;
  mergeable: boolean;
  notice?: NodeJS.Timeout;
  finishing?: boolean;
}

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

  separate() {
    const tail = this.pending.at(-1);
    if (tail) tail.mergeable = false;
  }

  append(message: IncomingMessage, generation: number): boolean {
    const tail = this.pending.at(-1);
    if (!tail?.mergeable || generation !== tail.generation || !plainText(message) ||
        tail.messages[0]!.senderId !== message.senderId || Date.now() - tail.queuedAt > 3000 ||
        tail.messages.length >= 4 || tail.messages.reduce((length, part) => length + part.text.length, message.text.length) > 2000) return false;
    tail.messages.push(message);
    return true;
  }

  enqueue(message: IncomingMessage, generation: number, merge: boolean, occupied: boolean) {
    const job: Job = { messages: [message], generation, queuedAt: Date.now(), mergeable: occupied && merge && plainText(message) };
    if (occupied) this.pending.push(job);
    else this.current = job;
    const position = occupied ? this.pending.filter(entry => entry.generation === generation).length : 0;
    return { job, position };
  }

  start(job: Job, onLongTask?: () => void) {
    if (job !== this.current) this.pending.shift();
    job.startedAt = Date.now();
    this.current = job;
    if (onLongTask) job.notice = setTimeout(onLongTask, 60_000).unref();
  }

  finishing() {
    if (!this.current) return;
    clearTimeout(this.current.notice);
    this.current.finishing = true;
  }

  finish(job: Job) {
    clearTimeout(job.notice);
    if (this.current === job) this.current = undefined;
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
    return { phase, startedAt: this.current?.startedAt, completedSteps, waiting: pending.length,
      oldestQueuedAt: pending[0]?.queuedAt, merged: (this.current?.messages.length || 1) - 1 };
  }
}

export function describeTask(task: ReturnType<SessionTasks['snapshot']>): string {
  if (!task) return '空闲';
  const seconds = task.startedAt ? Math.max(0, Math.floor((Date.now() - task.startedAt) / 1000)) : 0;
  const duration = seconds < 60 ? seconds + ' 秒' : Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒';
  return [task.phase, task.startedAt && '已运行 ' + duration, task.completedSteps && '已完成 ' + task.completedSteps + ' 步',
    task.waiting && '排队 ' + task.waiting + ' 项'].filter(Boolean).join(' · ');
}
