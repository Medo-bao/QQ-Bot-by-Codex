import { appendFileSync, createReadStream, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { writeJson } from './config.ts';
import type { ConversationMessage } from './conversation.ts';
import type { ConversationStorage } from './storage.ts';
import { isGroupMemberId, type GroupMember, type ReplyTarget } from './types.ts';

export interface GroupContextEntry {
  id: string; role: 'user' | 'assistant'; senderId: string; senderName?: string; text: string;
  excludeDiscussion?: boolean;
  queued?: boolean;
  timestamp?: number; files?: Array<{ path?: string; name: string; contentType?: string; unavailable?: string }>;
}
interface State { threadId?: string; entries: GroupContextEntry[]; imageInputs?: string[]; submitted?: string[]; }

// Only infer an attachment when the question points back to one. A new drawing,
// a greeting or a general question about photography must not open a previous file.
function attachmentIntent(text: string) {
  const previous = /刚才|刚刚|之前|上次|前面|上面|最近|最后|发的|发过|传的|昨天|上周|上个月|这[个份些]|那[个份些]|\b(previous|last|earlier|same|above|recent|uploaded)\b/i.test(text);
  if (/(?:这|那|上|前|刚才|刚发的|第[一二三\d]+)[几一两二三四五六七八九十\d]*张(?!表)|^(?:请|帮我)?看[下看]?图|如图|图[里中上]的|(?:分析|识别|描述|查看|看看)(?:下|一下)?(?:图片|照片|截图)|\b(read|view|recover|look at|describe|analy[sz]e)\b.{0,32}\b(image|photo|picture|screenshot)s?\b/i.test(text)
    || previous && /图(?!书|表)|相片|照片|原照|\b(image|photo|picture|screenshot)s?\b/i.test(text)) return 'image';
  if (/(?:打开|查看|读取|分析|解压)(?:下|一下)?(?:附件|文件|文档|压缩包)|\b(read|check|recover|open)\b.{0,32}\b(attachment|document|file|zip)\b/i.test(text)
    || previous && /文件|附件|压缩包|文档|表格|视频|音频|zip|pdf|docx?|xlsx?|pptx?|\b(file|attachment|document)s?\b/i.test(text)) return 'file';
}

function isImage(file: NonNullable<GroupContextEntry['files']>[number]) {
  return file.contentType?.startsWith('image/') || /\.(png|jpe?g|webp|bmp|gif|avif|heic)$/i.test(file.name);
}

export function groupHistoryBudget(usage?: { usedTokens: number; windowTokens: number | null; stale?: boolean }) {
  const ratio = usage?.windowTokens && !usage.stale ? usage.usedTokens / usage.windowTokens : 0;
  return ratio >= 0.9 ? 2000 : ratio >= 0.75 ? 4000 : 8000;
}

// This budget applies only to optional background, never the question or a QQ quote.
export function fitGroupHistory(entries: GroupContextEntry[], attachment: GroupContextEntry | undefined, budget: number) {
  const selected: GroupContextEntry[] = [];
  for (const entry of [...entries].reverse()) {
    const files = entry === attachment ? entry.files : entry.files?.map(({ name, contentType }) => ({ name, contentType }));
    const row = { ...entry, files: files?.length ? files : undefined };
    const size = JSON.stringify(row).length;
    if (size > budget) {
      if (selected.length && entry !== attachment) break;
      const room = budget - JSON.stringify({ ...row, text: '' }).length - 40;
      if (room < 100) break;
      let edge = Math.floor(room / 2);
      do {
        row.text = entry.text.slice(0, edge) + '\n…完整内容见本群存档…\n' + entry.text.slice(-edge);
        edge = Math.floor(edge / 2);
      } while (edge && JSON.stringify(row).length > budget);
      if (JSON.stringify(row).length > budget) break;
    }
    selected.unshift(row);
    budget -= JSON.stringify(row).length;
  }
  return selected;
}

/** The reply gate controls model turns; received group context survives process restarts. */
export class GroupContextStore {
  private readonly states = new Map<string, State>();
  constructor(private readonly storage: ConversationStorage, private readonly maxEntries: number) {}

  private paths(target: ReplyTarget) {
    const directory = this.storage.paths(target).directory;
    return { state: join(directory, 'context.json'), archive: join(directory, 'group-messages.jsonl') };
  }
  private state(target: ReplyTarget): State {
    const path = this.paths(target).state;
    if (!this.states.has(path)) this.states.set(path, existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { entries: [] });
    return this.states.get(path)!;
  }
  private save(target: ReplyTarget): void {
    const paths = this.paths(target); mkdirSync(dirname(paths.state), { recursive: true });
    writeJson(paths.state, this.state(target));
  }
  seed(target: ReplyTarget, threadId: string, historyPath: string): void {
    const existing = existsSync(this.paths(target).state);
    const state = this.state(target);
    if (existing && (state.imageInputs || state.threadId && state.threadId !== threadId)) return;
    const messages: ConversationMessage[] = existsSync(historyPath) ? JSON.parse(readFileSync(historyPath, 'utf8')).messages : [];
    state.threadId = threadId;
    state.imageInputs = [...new Set(messages.filter(message => message.role === 'user').flatMap(message =>
      (message.files || []).filter(file => file.image).map(file => file.path)))].slice(-this.maxEntries);
    for (const message of existing ? [] : messages) {
      if (message.phase === 'commentary' || message.phase === 'error' || (!message.text && !message.files?.length)) continue;
      this.append(target, { id: `native:${threadId}:${message.id}`, role: message.role,
        senderId: message.role === 'assistant' ? 'qqbot' : message.authorId || (message.source === 'local' ? 'qqbot-local-ui' : 'unknown'),
        senderName: message.role === 'assistant' ? 'QQ Bot' : message.authorName || (message.source === 'local' ? '本机' : undefined),
        text: message.text, files: message.files });
    }
    this.save(target);
  }

  imageInputs(target: ReplyTarget): Set<string> { return new Set(this.state(target).imageInputs); }

  submitted(target: ReplyTarget, threadId: string, ids: string[], paths: string[]): void {
    const state = this.state(target);
    if (state.threadId !== threadId) return;
    state.submitted = [...new Set([...(state.submitted || []), ...ids])].slice(-this.maxEntries);
    state.imageInputs = [...new Set([...(state.imageInputs || []), ...paths])].slice(-this.maxEntries);
    this.save(target);
  }
  append(target: ReplyTarget, entry: GroupContextEntry, submitted = false): void {
    const state = this.state(target);
    if (state.entries.some((item) => item.id === entry.id)) return;
    state.entries.push(entry); state.entries = state.entries.slice(-this.maxEntries);
    if (submitted) state.submitted = [...(state.submitted || []), entry.id].slice(-this.maxEntries);
    this.save(target);
    const record = entry.queued ? { type: 'queued', id: entry.id, timestamp: entry.timestamp } : { type: 'message', ...entry };
    appendFileSync(this.paths(target).archive, JSON.stringify(record) + '\n', { mode: 0o600 });
  }
  // Preserve the arrival boundary, but do not feed waiting or cancelled requests
  // into an earlier turn as background when the user changes the queue order.
  release(target: ReplyTarget, messages: { contextId?: string; text: string }[]) {
    const entries = this.state(target).entries;
    const records: string[] = [];
    for (const message of messages) {
      const entry = entries.find(item => item.id === message.contextId);
      if (!entry?.queued) continue;
      delete entry.queued;
      if (entry.senderId === 'qqbot-local-ui') entry.text = message.text;
      records.push(JSON.stringify({ type: 'message', ...entry }));
    }
    if (records.length) {
      this.save(target);
      appendFileSync(this.paths(target).archive, records.join('\n') + '\n', { mode: 0o600 });
    }
  }
  attach(target: ReplyTarget, id: string, files: GroupContextEntry['files']): void {
    const entry = this.state(target).entries.find((item) => item.id === id); if (!entry || !files?.length) return;
    if (JSON.stringify(entry.files) === JSON.stringify(files)) return;
    entry.files = files; this.save(target);
    appendFileSync(this.paths(target).archive, JSON.stringify({ type: 'message', ...entry }) + '\n', { mode: 0o600 });
  }
  async select(target: ReplyTarget, id: string, omit: Set<string>, text: string, limit: number, useFiles: boolean) {
    const state = this.state(target); const index = state.entries.findIndex((entry) => entry.id === id);
    if (!limit || index < 0) return { entries: [] as GroupContextEntry[] };
    const seen = new Set(state.submitted);
    // A reply completed while this question was queued belongs before the question.
    // Later user messages never do, even after a long wait for the desktop writer.
    const prior = state.entries.slice(0, index).filter(entry => !entry.queued && !omit.has(entry.id));
    const late = state.entries.slice(index + 1).filter(entry => entry.role === 'assistant');
    const recall = /回顾|回忆|翻[看查]|聊天记录|之前说|还记得|上个月|昨天|上周|\b(recall|recap|remind me)\b/i.test(text);
    const intent = useFiles && attachmentIntent(text);
    const newest = [...prior].reverse();
    const lower = text.toLowerCase();
    const named = useFiles && newest.find(entry => entry.files?.some(file => file.name.includes('.') && lower.includes(file.name.toLowerCase())));
    const filename = /([\w.-]+\.(?:zip|pdf|docx?|xlsx?|pptx?|jpg|jpeg|png|webp))\b/i.exec(text)?.[1];
    const lookup = /[“「"]([^”」"\r\n]{2,80})[”」"]/.exec(text)?.[1] || filename ||
      /(?:我发的|我说的|我传的)([^，。！？?]{2,30}?)(?:还记得吗|在哪里|是什么|[，。！？?]|$)/.exec(text)?.[1];
    const search = ((recall || intent) && (lookup || /昨天|上个月|上周/.test(text))) || (useFiles && filename && !named);
    const history = search ? await this.search(target, id, text, lookup, limit, omit, state.entries[index]!.senderId) : [];
    const extension = /(?:zip|pdf|docx?|xlsx?|pptx?)\b/i.exec(text)?.[0]?.toLowerCase();
    let attachment: GroupContextEntry | undefined;
    if (!search && named) attachment = named;
    else if (useFiles && (intent || filename)) {
      const pool = search ? [...history].reverse() : newest;
      attachment = pool.find(e => e.role === 'user' && e.files?.some(file => {
        if (filename) return file.name.toLowerCase().endsWith(filename.toLowerCase());
        if (intent === 'image') return isImage(file);
        if (extension) return file.name.toLowerCase().endsWith('.' + extension);
        return !/文档|document/i.test(text) || !isImage(file);
      }));
    }
    const selected = [...prior.slice(-limit).filter(entry => !seen.has(entry.id) || recall && !search), ...late, ...history]
      .filter(entry => entry.id !== attachment?.id);
    if (attachment) selected.push(attachment);
    const entries = [...new Map(selected.map(entry => [entry.id, entry])).values()].slice(-limit);
    return { entries, attachment, includeImage: !!attachment && (intent === 'image' || !!named || !!filename) };
  }

  // Only explicit archive queries touch the on-disk log. Respect resets, the
  // requesting message boundary and the newest copy of each attachment.
  private async search(target: ReplyTarget, id: string, question: string, lookup: string | undefined, limit: number, omit: Set<string>, sender: string) {
    const found = new Map<string, GroupContextEntry>();
    const start = new Date(); start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    if (question.includes('昨天')) start.setDate(start.getDate() - 1);
    else if (question.includes('上周')) {
      end.setDate(end.getDate() - (end.getDay() + 6) % 7);
      start.setTime(end.getTime()); start.setDate(start.getDate() - 7);
    } else if (question.includes('上个月')) {
      end.setDate(1); start.setDate(1); start.setMonth(start.getMonth() - 1);
    }
    const input = createReadStream(this.archivePath(target), { encoding: 'utf8' });
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        let entry: GroupContextEntry & { type: string };
        try { entry = JSON.parse(line); } catch { continue; }
        if (entry?.type === 'reset') { found.clear(); continue; }
        if (entry?.id === id && (entry.type === 'queued' || entry.type === 'message')) break;
        if (entry?.type !== 'message' || !entry.id) continue;
        if (entry.queued) continue;
        if (omit.has(entry.id) || start < end && (!entry.timestamp || entry.timestamp < +start || entry.timestamp >= +end)) continue;
        if (/我[发说传]的/.test(question) && entry.senderId !== sender) continue;
        if (lookup && ![entry.text, ...(entry.files || []).map(f => f.name)].some(s => s?.toLowerCase().includes(lookup.toLowerCase()))) continue;
        found.set(entry.id, entry);
        if (found.size > limit) found.delete(found.keys().next().value!);
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    finally { lines.close(); input.destroy(); }
    return [...found.values()];
  }
  recent(target: ReplyTarget, count: number, through?: string) {
    // Later attachments or reactions must not displace the text that started a review.
    const entries = this.state(target).entries;
    const end = through ? entries.findIndex(entry => entry.id === through) + 1 : entries.length;
    return entries.slice(Math.max(0, end - count), end);
  }

  get(target: ReplyTarget, id: string): GroupContextEntry | undefined { return this.state(target).entries.find(entry => entry.id === id); }

  async members(target: ReplyTarget): Promise<GroupMember[]> {
    const members = new Map<string, GroupMember>();
    const remember = (entry: GroupContextEntry) => {
      if (entry.role !== 'user' || !isGroupMemberId(entry.senderId)) return;
      const id = entry.senderId;
      const name = entry.senderName?.trim();
      const latestName = name && name !== id ? name : members.get(id)?.name;
      members.delete(id);
      members.set(id, { id, name: latestName });
    };
    // Context resets leave the group archive intact, so the picker can still find earlier senders.
    const input = createReadStream(this.archivePath(target), { encoding: 'utf8' });
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (!line.includes('"role":"user"')) continue;
        let entry: GroupContextEntry;
        try { entry = JSON.parse(line); } catch { continue; }
        remember(entry);
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    finally { lines.close(); input.destroy(); }
    for (const entry of this.state(target).entries) remember(entry);
    return [...members.values()].reverse();
  }
  bind(target: ReplyTarget, threadId: string): void {
    const state = this.state(target);
    if (state.threadId && state.threadId !== threadId) this.clear(target);
    state.threadId = threadId; this.save(target);
  }
  clear(target: ReplyTarget): void {
    const state = this.state(target); state.entries = []; state.threadId = undefined; state.imageInputs = []; state.submitted = []; this.save(target);
    appendFileSync(this.paths(target).archive, JSON.stringify({ type: 'reset', timestamp: Date.now() }) + '\n', { mode: 0o600 });
  }
  archivePath(target: ReplyTarget): string { return this.paths(target).archive; }
}
