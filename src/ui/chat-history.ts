import { formatTurnDuration } from '../turn-timing.ts';
import { icon } from './icons.ts';
import type { App } from '@modelcontextprotocol/ext-apps';
import { assistantText } from '../message-format.ts';
import { renderMarkdown } from './markdown.ts';

const $ = (id: string) => document.getElementById(id)!;
export const sessionKey = (session: any): string => `${session.scope}:${session.peerId}`;

interface HistoryBindings {
  api: (action: string, payload: Record<string, unknown>) => Promise<any>;
  getApp: () => App | undefined;
  sessionFor: (key: string) => any;
  isSelected: (key: string) => boolean;
  submitChat: (session: any, answer?: string) => Promise<void>;
}

type ChatRecord = {
  threadId?: string | null; turnIds: string[]; messages: any[]; activities: any[]; activityOpen: Map<string, boolean>;
  previews: Map<string, string>; activeTurnId?: string; pending: any[]; optimistic: any[]; draft: string; draftRevision: number;
  scrollTop: number; followLatest: boolean; loaded: boolean; loading: boolean; olderLoaded: boolean; nextCursor?: string | null;
  lastActive?: number; desktopUpdated?: number; error?: string; historyError?: string; taskError?: string; sending?: boolean; wasBusy?: boolean; lastPartial?: string;
  loadOlder?: boolean; reload?: boolean;
};

export function bindChatHistory({ api, getApp, sessionFor, isSelected, submitChat }: HistoryBindings) {
  const chats = new Map<string, ChatRecord>();
  const followSize = new ResizeObserver(([entry]) => {
    const key = entry?.target.closest<HTMLElement>('.chat-window')?.dataset.session;
    if (!key || !isSelected(key) || !chats.get(key)?.followLatest) return;
    const history = $('chatHistory');
    if (history?.clientHeight) history.scrollTop = history.scrollHeight;
  });
  const chatRecord = (key: string): ChatRecord => {
    if (!chats.has(key)) chats.set(key, { turnIds: [], messages: [], activities: [], activityOpen: new Map(), previews: new Map(), pending: [], optimistic: [], draft: '', draftRevision: 0, scrollTop: 0, followLatest: true, loaded: false, loading: false, olderLoaded: false });
    return chats.get(key)!;
  };

  async function loadConversation(session: any, cursor?: string, force = false): Promise<void> {
    const key = sessionKey(session); const record = chatRecord(key);
    if (record.loading) {
      if (cursor) record.loadOlder = true;
      else if (force) record.reload = true;
      return;
    }
    const busy = Boolean(session.busy || session.queued || session.desktopState?.phase === 'running' || session.desktopState?.phase === 'waiting');
    if (!force && !cursor && record.loaded && !busy && !record.wasBusy && record.lastActive === session.lastActive &&
        record.desktopUpdated === session.desktopState?.updated && record.threadId === (session.threadId || null)) return;
    const knownActiveTurnId = !cursor && !force && session.busy && record.threadId === session.threadId &&
      record.activeTurnId === record.turnIds.at(-1) ? record.activeTurnId : undefined;
    let redraw = true;
    record.loading = true; record.historyError = undefined;
    try {
      const data = await api('session', { scope: session.scope, target_id: session.peerId, action: 'history', knownActiveTurnId, ...(cursor ? { cursor } : {}) });
      const latest = sessionFor(key);
      if (!latest || (latest.threadId !== session.threadId && latest.threadId !== data.threadId)) {
        record.reload = true; record.loadOlder = false; redraw = false; return;
      }
      const partial = data.partial ? JSON.stringify(data) : undefined;
      if (partial && partial === record.lastPartial) { redraw = false; return; }
      if (record.threadId !== data.threadId) { record.turnIds = []; record.messages = []; record.activities = []; record.activityOpen.clear(); record.previews.clear(); record.scrollTop = 0; record.followLatest = true; record.olderLoaded = false; record.nextCursor = null; }
      record.threadId = data.threadId;
      const turns = new Set(data.turnIds || []);
      const order = [...(data.turnIds || [])].reverse();
      record.turnIds = [...new Set<string>(cursor ? [...order, ...record.turnIds] : [...record.turnIds.filter(id => !turns.has(id)), ...order])];
      const retained = record.messages.filter((message) => !turns.has(message.turnId));
      const combined = cursor ? [...data.messages, ...retained] : [...retained, ...data.messages];
      record.messages = [...new Map(combined.map((message: any) => [message.id, message])).values()];
      record.activities = [...new Map([...record.activities.filter((item) => !turns.has(item.turnId)), ...(data.activities || [])].map((item: any) => [item.id, item])).values()];
      record.lastPartial = partial;
      if (!data.partial && (cursor || !record.olderLoaded)) record.nextCursor = data.nextCursor;
      if (cursor) record.olderLoaded = true;
      else {
        record.activeTurnId = data.activeTurnId;
        record.lastActive = session.lastActive;
        record.desktopUpdated = session.desktopState?.updated;
        record.wasBusy = busy;
      }
      record.pending = data.pending || [];
      if (!cursor) for (const message of data.messages.filter((item: any) => item.role === 'user' && item.source === 'local')) {
        const index = record.optimistic.findIndex(item => item.text === message.text && !item.knownUserIds.includes(message.id));
        if (index < 0) continue;
        record.optimistic.splice(index, 1);
        for (const pending of record.optimistic) if (!pending.knownUserIds.includes(message.id)) pending.knownUserIds.push(message.id);
      }
      record.loaded = true;
    } catch (error) { record.lastPartial = undefined; record.historyError = error instanceof Error ? error.message : String(error); }
    finally {
      record.loading = false;
      const { loadOlder, reload } = record;
      record.loadOlder = record.reload = false;
      if (isSelected(key)) {
        const latest = sessionFor(key);
        if (redraw) renderChatMessages(key, Boolean(cursor));
        if (latest && loadOlder && record.nextCursor && latest.threadId === record.threadId) {
          record.reload = reload;
          void loadConversation(latest, record.nextCursor, true);
        } else if (latest && reload) void loadConversation(latest, undefined, true);
      }
    }
  }

  function fileCard(file: { path: string; name: string; image?: boolean }, key: string): HTMLElement {
    const record = chatRecord(key); const card = document.createElement('figure'); card.className = 'message-file';
    card.dataset.filePath = file.path;
    const image = file.image ?? /\.(png|jpe?g|gif|webp|bmp)(?:\?.*)?$/i.test(file.path);
    const show = (url: string) => {
      const img = document.createElement('img'); img.src = url; img.alt = file.name;
      const caption = document.createElement('figcaption'); caption.textContent = file.name;
      card.classList.add('is-preview'); card.replaceChildren(img, caption);
    };
    const cached = record.previews.get(file.path); if (cached && image) { show(cached); return card; }
    const remote = /^https?:/i.test(file.path);
    const type = image ? 'image' : /\.(zip|rar|7z|tar|gz)$/i.test(file.name) ? 'zip' : 'file';
    const button = document.createElement('button'); button.type = 'button'; button.className = 'file-button';
    button.title = file.path; button.dataset.type = type;
    button.innerHTML = `<span class="file-symbol">${icon(type)}</span><span class="file-info"><strong></strong><small></small></span>${icon(image || remote ? 'expand' : 'copy')}`;
    button.querySelector('strong')!.textContent = file.name;
    const action = button.querySelector('small')!;
    action.textContent = remote ? '打开链接' : image ? '查看图片' : '复制文件路径';
    button.onclick = async () => {
      if (remote) { const app = getApp(); if (app) await app.openLink({ url: file.path }); else window.open(file.path, '_blank', 'noopener,noreferrer'); return; }
      if (!image) {
        try { await navigator.clipboard.writeText(file.path); action.textContent = '路径已复制'; }
        catch { action.classList.add('file-error'); action.textContent = file.path; }
        return;
      }
      button.disabled = true; action.textContent = '正在读取图片…';
      try { const session = sessionFor(key); const result = await api('session', { scope: session.scope, target_id: session.peerId, action: 'preview', file_path: file.path }); record.previews.set(file.path, result.dataUrl); show(result.dataUrl); }
      catch (error) { action.classList.add('file-error'); action.textContent = error instanceof Error ? error.message : String(error); button.disabled = false; }
    };
    card.append(button); return card;
  }

  function localFileKey(path: string): string {
    let local = path.replace(/^sandbox:/i, '');
    if (/^file:/i.test(local)) { try { local = decodeURIComponent(new URL(local).pathname).replace(/^\/([a-z]:)/i, '$1'); } catch { /* A malformed link stays a literal file reference. */ } }
    local = local.replace(/\\/g, '/');
    return /^[a-z]:/i.test(local) ? local.toLowerCase() : local;
  }

  function richText(text: string, key: string, files: Array<{ path: string; name: string; image?: boolean; aliases?: string[] }> = []): HTMLElement {
    const rendered = renderMarkdown(text);
    const shown = new Set<string>();
    for (const file of rendered.querySelectorAll<HTMLElement>('[data-qq-file]')) {
      const path = file.dataset.qqFile!;
      const sent = files.find(entry => [entry.path, ...(entry.aliases || [])].some(alias => localFileKey(alias) === localFileKey(path)));
      const fileKey = localFileKey(sent?.path || path);
      if (shown.has(fileKey)) { file.replaceWith(document.createTextNode(file.textContent || '')); continue; }
      shown.add(fileKey);
      file.replaceWith(fileCard(sent || { path, name: file.textContent || path.replace(/\\/g, '/').split('/').pop()! }, key));
    }
    for (const link of rendered.querySelectorAll<HTMLAnchorElement>('a[href]')) link.onclick = (event) => { const app = getApp(); if (app) { event.preventDefault(); void app.openLink({ url: link.href }); } };
    return rendered;
  }

  function renderChatMessages(key: string, older = false): void {
    if ($('sessions').firstElementChild?.getAttribute('data-session') !== key) return;
    const container = $('chatHistory'); const record = chatRecord(key);
    const focus = document.activeElement as HTMLElement | null;
    const focusedActivity = focus?.tagName === 'SUMMARY' && container.contains(focus) ? focus.parentElement?.dataset.activityKey : undefined;
    const logPositions = new Map<string, number>();
    for (const log of container.querySelectorAll<HTMLElement>('.activity-tool > pre')) {
      const activityKey = log.parentElement?.dataset.activityKey; if (activityKey) logPositions.set(activityKey, log.scrollTop);
    }
    const oldHeight = container.scrollHeight; const oldTop = container.scrollTop;
    const { scrollTop, followLatest } = record;
    const messages = document.createElement('div'); messages.className = 'chat-messages';
    if (record.nextCursor) {
      const more = document.createElement('button'); more.className = 'load-history'; more.textContent = '加载更早消息';
      more.onclick = async () => { const session = sessionFor(key); if (session) { more.disabled = true; more.textContent = '正在加载…'; await loadConversation(session, record.nextCursor!, true); } };
      messages.append(more);
    }
    const all = [...record.messages, ...record.optimistic]; const activityTurns = new Set<string>();
    const groupByTurn = (items: any[]) => {
      const groups = new Map<string, any[]>();
      for (const item of items) {
        const group = groups.get(item.turnId);
        if (group) group.push(item); else groups.set(item.turnId, [item]);
      }
      return groups;
    };
    const commentsByTurn = groupByTurn(all.filter(message => message.phase === 'commentary'));
    const activitiesByTurn = groupByTurn(record.activities);
    const activityGroup = (turnId: string) => {
      if (!turnId || activityTurns.has(turnId)) return; activityTurns.add(turnId);
      const comments = commentsByTurn.get(turnId) || [];
      const activities = activitiesByTurn.get(turnId) || [];
      const terminal = activities.find(item => item.kind === 'turnStatus');
      const tools = activities.filter(item => item !== terminal);
      const timed = terminal?.durationMs != null;
      const appendTiming = (node: HTMLElement) => {
        node.classList.add('turn-timed');
        if (terminal.status !== 'completed') {
          const result = document.createElement('span');
          result.className = 'turn-result';
          result.textContent = terminal.label;
          node.append(result);
        }
        const time = document.createElement('time');
        time.dateTime = 'PT' + terminal.durationMs / 1000 + 'S';
        time.textContent = formatTurnDuration(terminal.durationMs);
        time.title = 'Codex 本轮执行 ' + terminal.durationMs.toLocaleString('zh-CN') + ' 毫秒，不含排队及结束后的 QQ 投递时间';
        node.append(time);
      };
      const appendGroup = (node: HTMLElement) => {
        if (terminal?.status !== 'interrupted' || turnId !== record.turnIds.at(-1) || record.activeTurnId || record.optimistic.length) {
          messages.append(node); return;
        }
        const wrap = document.createElement('div'); wrap.className = 'interrupted-turn';
        const resume = document.createElement('button'); resume.type = 'button'; resume.className = 'resume-turn';
        resume.title = '填入继续指令，确认后发送';
        resume.innerHTML = icon('retry') + '继续任务';
        resume.onclick = () => {
          const input = $('chatInput') as HTMLTextAreaElement;
          if (!input.value.trim()) {
            input.value = '请继续完成上一条中止的任务。';
            input.dispatchEvent(new Event('input'));
          }
          input.focus();
        };
        wrap.append(node, resume); messages.append(wrap);
      };
      if (!comments.length && !tools.length && (terminal || turnId !== record.activeTurnId)) {
        if (terminal) {
          const notice = document.createElement('p'); notice.className = 'turn-status';
          if (timed) appendTiming(notice);
          else {
            if (terminal.status === 'interrupted') notice.innerHTML = icon('stop');
            notice.append(terminal.label);
          }
          appendGroup(notice);
        }
        return;
      }
      const details = document.createElement('details'); details.className = 'turn-activity'; details.dataset.turn = turnId;
      details.dataset.activityKey = `turn:${turnId}`;
      details.open = record.activityOpen.get(turnId) ?? turnId === record.activeTurnId;
      let renderedOpen = details.open;
      details.ontoggle = () => { if (details.isConnected && details.open !== renderedOpen) { record.activityOpen.set(turnId, details.open); renderedOpen = details.open; } };
      const summary = document.createElement('summary');
      const thinking = tools.some(tool => tool.kind === 'reasoning' && tool.status === 'running');
      if (timed) {
        appendTiming(summary);
        if (tools.length) summary.append('· ' + tools.length + ' 步');
        summary.insertAdjacentHTML('beforeend', icon('down'));
      } else {
        const label = document.createElement('span'); label.className = 'activity-label';
        const active = turnId === record.activeTurnId;
        label.textContent = terminal?.label ?? (active ? thinking ? '正在思考' : '正在处理'
          : tools.length ? `查看过程 · ${tools.length} 步` : `查看进展 · ${comments.length} 条`);
        summary.innerHTML = icon('down');
        summary.append(label);
      }
      details.append(summary);
      if (terminal) details.dataset.status = terminal.status;
      const body = document.createElement('div'); body.className = 'activity-body';
      const entries = [...comments.map((comment, index) => ({ comment, tool: null as any, order: comment.order ?? index })),
        ...tools.map((tool, index) => ({ tool, comment: null as any, order: tool.order ?? comments.length + index }))].sort((a, b) => a.order - b.order);
      for (const { comment, tool } of entries) {
        if (comment) { const entry = richText(comment.text, key); entry.classList.add('activity-comment'); body.append(entry); continue; }
        const prose = tool.kind === 'reasoning' || tool.kind === 'plan';
        const entry = document.createElement('details'); entry.className = `activity-tool${prose ? ' activity-prose' : ''}`; entry.dataset.status = tool.status; entry.dataset.kind = tool.kind;
        const openKey = `tool:${tool.id}`;
        entry.dataset.activityKey = openKey;
        entry.open = record.activityOpen.get(openKey) ?? false;
        let renderedOpen = entry.open;
        entry.ontoggle = () => { if (entry.isConnected && entry.open !== renderedOpen) { record.activityOpen.set(openKey, entry.open); renderedOpen = entry.open; } };
        const title = document.createElement('summary'); title.textContent = `${tool.status === 'failed' ? '未完成 · ' : tool.status === 'interrupted' ? '已中止 · ' : ''}${tool.kind === 'reasoning' && tool.status === 'running' ? '正在思考' : tool.label}`; entry.append(title);
        if (tool.detail) {
          const detail = prose ? richText(tool.detail, key) : document.createElement('pre');
          if (!prose) detail.textContent = tool.detail;
          entry.append(detail);
        } else if (prose && tool.status === 'running') {
          const pending = document.createElement('p'); pending.className = 'activity-placeholder'; pending.textContent = tool.kind === 'reasoning' ? '正在等待思考摘要…' : '正在整理计划…'; entry.append(pending);
        }
        body.append(entry);
      }
      details.append(body); appendGroup(details);
    };
    let activityPosition = 0;
    const positions = new Map(record.turnIds.map((id, index) => [id, index]));
    for (const message of all) {
      const position = positions.get(message.turnId);
      if (position !== undefined) while (activityPosition < position) activityGroup(record.turnIds[activityPosition++]!);
      if (message.role === 'assistant') activityGroup(message.turnId || '');
      if (message.phase === 'commentary') continue;
      const article = document.createElement('article'); article.className = 'chat-message'; article.dataset.role = message.role; article.dataset.phase = message.phase || '';
      const author = document.createElement('span'); author.className = 'message-author';
      const member = (name?: string, id?: string) => name && name !== id ? name : id ? `成员 ${id.slice(-6)}` : 'QQ 用户';
      author.textContent = message.role === 'user' && message.scope === 'group' ? member(message.authorName, message.authorId) : '';
      if (record.optimistic.includes(message)) author.textContent = '已提交，等待处理';
      author.title = message.role === 'assistant' ? message.replyToId || '' : message.authorId || '';
      const text = message.role === 'assistant' ? richText(message.text, key, message.files) : document.createElement('div');
      if (message.role !== 'assistant') { text.className = 'message-text'; text.textContent = message.text; }
      article.append(author, text);
      const files = document.createElement('div'); files.className = 'message-files';
      const inside = new Set([...text.querySelectorAll<HTMLElement>('.message-file')].map(card => card.dataset.filePath));
      for (const file of message.files || []) if (!inside.has(file.path)) files.append(fileCard(file, key));
      if (files.childElementCount) article.append(files);
      if (message.role === 'assistant' && message.text) {
        const copy = document.createElement('button'); copy.className = 'copy-message tool-button'; copy.type = 'button';
        copy.innerHTML = icon('copy'); copy.title = '复制回复'; copy.setAttribute('aria-label', '复制回复');
        copy.onclick = async () => {
          try { await navigator.clipboard.writeText(assistantText(message.text, 'ui')); copy.innerHTML = icon('check'); copy.title = '已复制'; }
          catch { copy.textContent = '复制失败'; }
          setTimeout(() => { copy.innerHTML = icon('copy'); copy.title = '复制回复'; }, 1600);
        };
        article.append(copy);
      }
      messages.append(article);
    }
    while (activityPosition < record.turnIds.length) activityGroup(record.turnIds[activityPosition++]!);
    for (const tool of record.activities) activityGroup(tool.turnId || '');
    if (record.activeTurnId) activityGroup(record.activeTurnId);
    if (!record.messages.length && !record.optimistic.length && !record.historyError) {
      const emptyState = document.createElement('div'); emptyState.className = 'chat-empty';
      const title = document.createElement('strong'); title.textContent = record.loaded ? '开始这段对话' : '正在读取会话';
      const hint = document.createElement('span'); hint.textContent = 'QQ 与这里的消息会使用同一段 AI 上下文。';
      emptyState.append(title, hint); messages.append(emptyState);
    }
    for (const pending of record.pending) {
      const question = document.createElement('section'); question.className = 'chat-pending';
      const title = document.createElement('h3'); title.textContent = '等待你的回答';
      const text = document.createElement('p'); text.textContent = pending.text;
      const options = document.createElement('div'); options.className = 'row';
      for (const [index, label] of (pending.options || []).entries()) {
        if (pending.multiple) { const choice = document.createElement('span'); choice.textContent = `${index + 1}. ${label}`; options.append(choice); continue; }
        const button = document.createElement('button'); button.textContent = label;
        button.onclick = () => { const session = sessionFor(key); if (session) void submitChat(session, `/answer ${pending.token} ${index + 1}`); };
        options.append(button);
      }
      if (pending.multiple) { const hint = document.createElement('p'); hint.textContent = '在输入框填写多个编号，以逗号分隔。'; question.append(hint); }
      question.append(title, text, options); messages.append(question);
    }
    const latest = record.messages.at(-1);
    const alreadyShown = latest?.phase === 'error' && latest.text === '处理失败：' + record.taskError;
    const alert = record.historyError || (!alreadyShown && record.taskError);
    if (alert) {
      const error = document.createElement('p'); error.textContent = alert;
      error.className = 'chat-error'; error.setAttribute('role', 'alert'); messages.append(error);
    }
    followSize.disconnect();
    container.replaceChildren(messages);
    followSize.observe(container);
    followSize.observe(messages);
    for (const log of container.querySelectorAll<HTMLElement>('.activity-tool > pre')) log.scrollTop = logPositions.get(log.parentElement?.dataset.activityKey || '') || 0;
    if (focusedActivity) {
      const restored = [...container.querySelectorAll<HTMLElement>('details[data-activity-key]')].find(item => item.dataset.activityKey === focusedActivity);
      restored?.querySelector<HTMLElement>(':scope > summary')?.focus({ preventScroll: true });
    }
    if (container.clientHeight) {
      container.scrollTop = older ? oldTop + container.scrollHeight - oldHeight : followLatest ? container.scrollHeight : scrollTop;
      record.scrollTop = container.scrollTop;
      record.followLatest = container.scrollHeight - container.scrollTop - container.clientHeight < 76;
      $('scrollToLatest').hidden = record.followLatest;
    }
  }

  return { chatRecord, loadConversation, renderChatMessages };
}
