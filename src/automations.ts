import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { writeJson } from './config.ts';
import { discussionPause, discussionSchema, discussionText, meterSchema } from './group-discussion.ts';
import { localDay, localTime, nextTime, parseSchedule, repeatLabel, scheduleSchema } from './schedule.ts';
import type { IncomingMessage } from './qq-transport.ts';
import type { Logger, ReplyTarget } from './types.ts';

const jobSchema = scheduleSchema.extend({
  id: z.string(), creator: z.string().optional(), sending: z.boolean().optional(),
});
const channelSchema = z.object({
  appId: z.string(), scope: z.enum(['group', 'c2c']), targetId: z.string(),
  jobs: z.array(jobSchema), discussion: discussionSchema, meter: meterSchema,
  history: z.array(z.object({ at: z.number(), text: z.string(), error: z.string().optional() })),
});
type Channel = z.infer<typeof channelSchema>;
type Job = Channel['jobs'][number];
export type AutomationView = Pick<Channel, 'history' | 'meter' | 'discussion'> & {
  jobs: Omit<Job, 'creator'>[]; today: number; discussionStatus: string;
};

interface Hooks {
  online(): boolean;
  allowed(target: ReplyTarget, sender?: string): boolean;
  idle(target: ReplyTarget): boolean;
  canSchedule(target: ReplyTarget, creator?: string): boolean;
  canReview(): boolean;
  reviewPause(target: ReplyTarget): string | undefined;
  review(target: ReplyTarget, topics: string, signal: AbortSignal, contextId?: string): Promise<string | null>;
  send(target: ReplyTarget, text: string): Promise<void>;
}
type Pending =
  | { phase: 'waiting'; timer: NodeJS.Timeout; first: number }
  | { phase: 'checking'; abort: AbortController }
  | { phase: 'sending' };

function failure(error: unknown) {
  if (/机器人主动在群聊内发言|群聊主动消息/.test(String(error)))
    return 'QQ 拒绝主动发言，请群主在群机器人资料卡开启「机器人主动在群聊内发言」。';
  return 'QQ 未确认送达，请在原会话核对。为避免重复，本次不自动重发。';
}

export class Automations {
  private readonly path: string;
  private channels: Channel[] = [];
  private pending = new Map<string, Pending>();
  private timer?: NodeJS.Timeout;
  private running = new Set<Promise<void>>();
  private stopped = false;
  private unavailable = false;
  private ticking = false;

  constructor(directory: string, private appId: string, private hooks: Hooks, private logger: Logger) {
    this.path = join(directory, 'automations.json');
    if (!existsSync(this.path)) return;
    try { this.channels = z.array(channelSchema).parse(JSON.parse(readFileSync(this.path, 'utf8'))); }
    catch {
      this.unavailable = true;
      logger.warn('主动消息记录读取失败，已暂停主动消息，原文件保留。');
    }
  }

  private find(target: ReplyTarget) {
    return this.channels.find(c => c.appId === this.appId && c.scope === target.scope && c.targetId === target.targetId);
  }

  private save() {
    try { writeJson(this.path, this.channels); }
    catch {
      // Never dispatch a job whose claim could not be saved.
      this.unavailable = true;
      this.cancelAll();
      throw new Error('无法保存主动消息记录，已暂停主动消息。请检查本地存储并重启连接。');
    }
  }

  private ready() {
    if (this.unavailable || this.stopped) throw new Error('主动消息已暂停，请检查 automations.json 和 QQ 连接。');
  }

  private channel(target: ReplyTarget) {
    this.ready();
    let c = this.find(target);
    if (!c) {
      c = channelSchema.parse({ appId: this.appId, scope: target.scope, targetId: target.targetId,
        jobs: [], discussion: {}, meter: {}, history: [] });
      this.channels.push(c);
    }
    return c;
  }

  private create(c: Channel, value: unknown, creator?: string) {
    if (!this.hooks.canSchedule(c, creator)) throw new Error('当前会话或发送者无权创建定时消息。');
    const parsed = scheduleSchema.safeParse(value);
    if (!parsed.success) throw new Error('请输入有效时间和 1 至 1000 字的文字，不支持特殊指令或全体提醒。');
    const job = parsed.data;
    const now = Date.now();
    if (job.at <= now || job.at > now + 366 * 86400000) throw new Error('请选择未来一年内的时间。');
    if (job.repeat === 'weekdays') job.at = nextTime(job, now);
    if (c.jobs.length >= 30 || creator && c.jobs.filter(j => j.creator === creator).length >= 10)
      throw new Error('定时任务已满，请取消不需要的任务。');
    if (c.jobs.some(j => j.creator === creator && j.kind === job.kind && j.text === job.text && Math.abs(j.at - job.at) < 60000))
      throw new Error('同一时间已安排这条消息。');
    const item = { ...job, id: randomUUID().slice(0, 8), creator };
    c.jobs.push(item);
    c.jobs.sort((a, b) => a.at - b.at);
    this.save();
    this.arm();
    return item;
  }

  private cancel(c: Channel, id: unknown, creator?: string) {
    const j = c.jobs.find(job => job.id === id && (!creator || job.creator === creator));
    if (!j) throw new Error('未找到可取消的任务，请确认会话和编号。');
    if (j.sending) throw new Error('本次正在发送，请稍后再操作。');
    c.jobs.splice(c.jobs.indexOf(j), 1);
    this.save();
    this.arm();
  }

  command(target: ReplyTarget, creator: string | undefined, cmd: string, args: string) {
    const c = this.channel(target);
    if (cmd === '/reminders') {
      const jobs = c.jobs.filter(job => !creator || job.creator === creator);
      return jobs.map(j => [j.id, localTime(j.at), repeatLabel[j.repeat], j.text.slice(0, 40)].join(' · ')).join('\n') || '当前会话没有待发送的定时任务。';
    }
    if (cmd === '/cancel-reminder') {
      this.cancel(c, args.trim().toLowerCase(), creator);
      return '已取消定时任务 ' + args;
    }
    const j = this.create(c, parseSchedule(cmd, args, Date.now()), creator);
    return '已安排' + (j.kind === 'reminder' ? '提醒' : '消息') + ' · ' + localTime(j.at) + ' · ' + repeatLabel[j.repeat] +
      '\n' + j.text + '\n取消请发送 /cancel-reminder ' + j.id;
  }

  manage(target: ReplyTarget, params: Record<string, unknown>): AutomationView {
    const c = this.channel(target);
    switch (params.operation) {
      case 'create': this.create(c, params.job); break;
      case 'cancel': this.cancel(c, params.id); break;
      case 'discussion': {
        const policy = discussionSchema.safeParse(params.discussion);
        if (target.scope !== 'group' || !policy.success) throw new Error('请检查群聊参与设置。');
        if (policy.data.enabled) {
          if (!this.hooks.canReview()) throw new Error('请先开启「群聊仅回复 @机器人的消息」，让 AI 选择性参与其余讨论。');
          if (!this.hooks.allowed(c)) throw new Error('请先在访问范围中允许当前群。');
          if (policy.data.quiet && policy.data.from === policy.data.to) throw new Error('免打扰起止时间不能相同。');
        }
        this.interrupt(target, '参与设置已更改');
        c.discussion = policy.data;
        this.save();
        break;
      }
      case 'list': break;
      default: throw new Error('未知的主动消息操作。');
    }
    const meter = { ...c.meter };
    if (target.scope === 'group' && this.pending.get(c.targetId)?.phase === 'sending') meter.note = '';
    return { jobs: c.jobs.map(({ creator: _creator, ...job }) => job), history: c.history,
      discussionStatus: target.scope === 'group' ? this.status(c) : '',
      discussion: c.discussion, meter, today: meter.date === localDay(new Date(Date.now())) ? meter.count : 0 };
  }

  start() {
    if (this.unavailable) return;
    for (const c of this.channels) if (c.appId === this.appId) {
      for (const j of [...c.jobs]) if (j.sending) {
        try { this.finish(c, j, '上次发送时服务中断，结果待核实，未重复发送。'); }
        catch { this.logger.warn('主动消息记录不可写，已暂停定时任务。'); return; }
      }
    }
    this.arm();
  }

  private arm() {
    clearTimeout(this.timer);
    if (this.stopped || this.unavailable || this.ticking) return;
    let nearest = Infinity;
    for (const c of this.channels) if (c.appId === this.appId)
      for (const j of c.jobs) nearest = Math.min(nearest, j.at);
    if (!Number.isFinite(nearest)) return;
    const wait = this.hooks.online() ? Math.max(0, Math.min(nearest - Date.now(), 60000)) : 10000;
    this.timer = setTimeout(() => this.track(this.tick()), wait);
    this.timer.unref();
  }

  private track(work: Promise<void>) {
    this.running.add(work);
    void work.catch(() => this.logger.warn('主动消息执行异常，请检查本机记录。')).finally(() => this.running.delete(work));
  }

  private finish(c: Channel, j: Job, error?: string) {
    const now = Date.now();
    c.history.unshift({ at: now, text: j.text, error });
    c.history.length = Math.min(c.history.length, 10);
    if (j.repeat === 'once') c.jobs.splice(c.jobs.indexOf(j), 1);
    else { j.at = nextTime(j, Math.max(now, j.at)); delete j.sending; c.jobs.sort((a, b) => a.at - b.at); }
    this.save();
    if (error) this.logger.warn('定时任务 ' + j.id + '：' + error);
  }

  private async tick() {
    if (this.ticking || this.stopped || this.unavailable) return;
    this.ticking = true;
    try {
      for (const c of this.channels) {
        if (c.appId !== this.appId) continue;
        for (const j of [...c.jobs]) {
          if (this.stopped || this.unavailable || !this.hooks.online()) return;
          if (!c.jobs.includes(j) || j.sending || j.at > Date.now()) continue;
          if (!this.hooks.canSchedule(c, j.creator)) {
            this.finish(c, j, '消息准入或命令权限已变更，本次未发送。');
            continue;
          }
          if (Date.now() - j.at > 15 * 60000) {
            this.finish(c, j, '已超过 15 分钟补发窗口，跳过本次。');
            continue;
          }
          j.sending = true;
          this.save();
          let error: string | undefined;
          const target = { scope: c.scope, targetId: c.targetId, replyUserId: c.scope === 'group' ? j.creator : undefined,
            suppressMention: j.kind === 'message' };
          this.interrupt(target, '优先发送定时消息');
          try { await this.hooks.send(target, (j.kind === 'reminder' ? '提醒 · ' : '') + j.text); }
          catch (err) { error = failure(err); }
          this.finish(c, j, error);
        }
      }
    } finally { this.ticking = false; this.arm(); }
  }

  private record(c: Channel, note: string) {
    c.meter.note = note;
    c.meter.notedAt = Date.now();
    this.save();
  }

  interrupt(target: ReplyTarget, reason = '优先处理会话请求') {
    if (target.scope !== 'group') return;
    const p = this.pending.get(target.targetId);
    // QQ may already have accepted a send. Keep its slot until we get a receipt.
    if (!p || p.phase === 'sending') return;
    this.pending.delete(target.targetId);
    if (p.phase === 'waiting') clearTimeout(p.timer);
    else p.abort.abort();
    const c = this.find(target);
    if (c && !this.unavailable) {
      try { this.record(c, (p.phase === 'waiting' ? '等待已取消' : '判断已中断') + '，' + reason); }
      catch { this.logger.warn('群聊参与状态保存失败，已暂停主动消息。'); }
    }
  }

  private pause(c: Channel, sender?: string, sending = false) {
    if (!c.discussion.enabled) return '未开启';
    if (this.stopped || this.unavailable || !this.hooks.online()) return 'QQ 连接不可用';
    if (!this.hooks.canReview()) return '需开启群聊仅回复 @机器人的消息';
    if (!this.hooks.allowed(c, sender)) return '当前访问范围不允许参与';
    if (!this.hooks.idle(c)) return '正在处理会话请求';
    if (!sending) {
      const pause = this.hooks.reviewPause(c);
      if (pause) return pause;
    }
    return discussionPause(c.discussion, c.meter, Date.now(), sending);
  }

  private status(c: Channel) {
    switch (this.pending.get(c.targetId)?.phase) {
      case 'waiting': return '正在收集近期消息';
      case 'checking': return 'AI 正在判断是否参与';
      case 'sending': return '正在等待 QQ 确认发送';
      default: return this.pause(c) ?? '等待新的群聊文字';
    }
  }

  observe(message: IncomingMessage) {
    const { target, senderId, sentAt, attachments } = message;
    if (target.scope !== 'group') return;
    const c = this.find(target);
    if (!c?.discussion.enabled) return;
    const now = Date.now();
    const pending = this.pending.get(target.targetId);
    // Only eligible text extends the batch. A running decision owns its snapshot.
    if (pending && pending.phase !== 'waiting') return;
    const text = message.text.trim();
    if (message.shouldAnswer || message.botMention || message.reference || attachments.length ||
      !discussionText(text) || text === c.meter.lastText ||
      sentAt && now - sentAt > 90000 || this.pause(c, senderId)) return;
    if (pending) clearTimeout(pending.timer);
    const first = pending?.first ?? now;
    const timer = setTimeout(() => {
      const checking = { phase: 'checking' as const, abort: new AbortController() };
      this.pending.set(target.targetId, checking);
      this.track(this.review(c, message, checking.abort.signal).finally(() => {
        if (!checking.abort.signal.aborted) this.pending.delete(target.targetId);
      }));
    }, Math.max(0, Math.min(6000, first + 20000 - now)));
    timer.unref();
    this.pending.set(target.targetId, { phase: 'waiting', first, timer });
  }

  private async review(c: Channel, message: IncomingMessage, signal: AbortSignal) {
    const { senderId, target } = message;
    const paused = this.pause(c, senderId);
    if (paused) return this.record(c, '跳过判断，' + paused);
    const m = c.meter;
    // Charge the decision interval only once the check settles. An interrupt
    // may already have handed this group to a newer batch.
    const started = Date.now();
    let result: string | null;
    try { result = await this.hooks.review(target, c.discussion.topics, signal, message.contextId); }
    catch {
      if (!signal.aborted) {
        m.checked = started;
        const note = '判断失败，' + (this.hooks.reviewPause(c) || '请检查模型连接');
        this.record(c, note);
        this.logger.warn('AI 群聊参与' + note + '。');
      }
      return;
    }
    if (signal.aborted) return;
    m.checked = started;
    if (result === null) return this.record(c, '内容不符合参与条件，已过滤');
    if (!result) return this.record(c, 'AI 选择保持沉默');
    const blocked = this.pause(c, senderId, true);
    if (blocked) return this.record(c, '未发送，' + blocked);
    if (m.lastText === result && Date.now() - m.sent < 86400000) return this.record(c, '与上次发言重复，已跳过');
    this.record(c, 'QQ 发送结果待核实，请在群内确认');
    this.pending.set(target.targetId, { phase: 'sending' });
    try {
      await this.hooks.send({ ...target, replyUserId: senderId, suppressMention: true }, result);
      m.sent = Date.now();
      const day = localDay(new Date(m.sent));
      m.count = (m.date === day ? m.count : 0) + 1;
      m.date = day; m.lastText = result;
    } catch (err) {
      const reason = failure(err);
      this.logger.warn('AI 群聊参与：' + reason);
      return this.record(c, reason);
    }
    this.record(c, '已参与讨论');
  }

  private cancelAll() {
    clearTimeout(this.timer);
    for (const targetId of this.pending.keys()) this.interrupt({ scope: 'group', targetId }, '服务已暂停');
  }

  async close() {
    this.stopped = true;
    this.cancelAll();
    await Promise.allSettled([...this.running]);
  }
}
