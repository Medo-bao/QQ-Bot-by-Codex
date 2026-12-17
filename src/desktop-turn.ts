import type { DesktopAppClient, DesktopCaller } from './desktop-app-client.ts';

export const relayStamp = /\n\n\[QQ 消息 · \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}\]\n/;
export const oversizedHistory = (error: unknown) => error instanceof Error &&
  error.message.startsWith('Thread history exceeds the read size limit.');

function receipt(item: any): boolean {
  return item?.type === 'functionCallOutput' && item.namespace === 'codex_app' && item.name === 'send_message_to_thread';
}

const xmlText: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", '#x27': "'" };

// Desktop previews wrap tool output in { text, truncated }. Native history uses
// a string. Only <input> is XML-escaped. Decode once so a literal "&lt;" in a
// question stays distinct from "<". Never normalize the source or a manual turn.
export function delegation(item: any) {
  if (!receipt(item)) return;
  const text = typeof item.output === 'string' ? item.output : item.output?.text;
  const header = typeof text === 'string' && /^<codex_delegation>\s*<source_thread_id>([^<]+)<\/source_thread_id>\s*<input>\s*/.exec(text);
  if (!header) return;
  const prompt = (text as string).slice(header[0].length)
    .replace(/&(amp|lt|gt|quot|apos|#39|#x27);/g, (_, name: string) => xmlText[name]!);
  return { source: header[1]!, prompt };
}

export function markedInput(items: any[], marker: string, source?: string, prompt?: string): boolean {
  const matches = (text: unknown, plain: boolean) => {
    if (typeof text !== 'string') return false;
    if (!prompt) return text.split(/\r?\n/, 1)[0]?.trim() === marker;
    const body = text.replace(/\r\n/g, '\n');
    // A desktop user can type the same question. Without a delegation source
    // require the complete request, including the sender and dispatch time.
    if (plain) return body === prompt;
    return body.startsWith(marker + '\n');
  };
  return items.some(item => {
    if (item.type === 'userMessage') return item.content?.some((part: any) => matches(part.text, true));
    const input = delegation(item);
    return input && !!source && input.source === source && matches(input.prompt, false);
  });
}

export async function readDesktopPage(app: DesktopAppClient, threadId: string, options: {
  caller?: DesktopCaller; cursor?: string; itemCursor?: string; turnLimit: number; maxOutputCharsPerItem: number; preview?: boolean;
}) {
  const { caller, cursor, itemCursor, preview } = options;
  let turnLimit = options.turnLimit, itemLimit = 100;
  let chars = options.maxOutputCharsPerItem;
  for (;;) {
    try {
      const page = await app.call('read_thread', { hostId: 'local', threadId, itemLimit,
        includeOutputs: !!preview, maxOutputCharsPerItem: chars,
        ...(itemCursor ? { itemCursor } : { turnLimit, ...(cursor ? { cursor } : {}) }) }, caller);
      const thread = page.thread;
      if (itemCursor ? page.threadId !== threadId : thread?.id !== threadId || thread.kind !== 'codex' ||
        ((caller || thread.hostId !== undefined) && thread.hostId !== 'local')) throw new Error('桌面会话身份不匹配。');
      return page;
    } catch (error) {
      if (!oversizedHistory(error)) throw error;
      if (!itemCursor && turnLimit > 1) turnLimit = Math.floor(turnLimit / 2);
      else if (chars > 512) chars = 512;
      else if (itemLimit > 1) itemLimit = Math.floor(itemLimit / 2);
      else throw error;
    }
  }
}

// read_thread pages turns and items separately. The first item page is the
// newest part of a turn. An interrupted desktop read must never change ownership.
export async function matchDesktopTurn(app: DesktopAppClient, threadId: string, page: any, options: {
  source?: string; caller?: DesktopCaller; cursor?: string; marker: string; turnId?: string; baseline?: string;
  turnLimit: number; task?: boolean; prompt?: string;
}) {
  const { marker, source, turnId, baseline, caller, cursor, turnLimit } = options;
  // The desktop truncates the serialized XML before we see it. Include space
  // for its header and entity expansion, including many mentions in one input.
  const escapedLength = marker.length + (marker.match(/[&<>"']/g)?.length || 0) * 5;
  const previewChars = Math.min(20000, Math.max(256, escapedLength + 160));
  let previews: any;
  for (const turn of page.turns || []) {
    if (turn.id === baseline) break;
    if (!turn.id || (turnId && turn.id !== turnId)) continue;
    if (turnId) return turn;
    let items = turn.items || [], itemCursor: string | undefined, next = turn.nextItemCursor;
    const visited = new Set<string>();
    let acknowledged = false, hasInput = false;
    for (;;) {
      if (markedInput(items, marker, source, options.prompt)) return turn;
      const omitted = items.filter((item: any) => receipt(item) && item.id && (item.output == null || item.output?.truncated));
      if (omitted.length && source) {
        const args = { caller, cursor, turnLimit, maxOutputCharsPerItem: previewChars, preview: true };
        const preview = itemCursor
          ? await readDesktopPage(app, threadId, { ...args, itemCursor })
          : (previews ||= await readDesktopPage(app, threadId, args));
        const shown = itemCursor ? preview.turnId === turn.id && preview : preview.turns?.find((row: any) => row.id === turn.id);
        const matching = shown?.items?.filter((item: any) => omitted.some((r: any) => r.id === item.id)) || [];
        if (markedInput(matching, marker, source, options.prompt)) return turn;
      }
      // Older task summaries have only an explicit acknowledgement. A real
      // delegation takes precedence over any marker echoed in an answer.
      hasInput ||= items.some((item: any) => receipt(item) || item.type === 'userMessage');
      if (options.task && !hasInput && items.some((item: any) =>
        item.type === 'agentMessage' && typeof item.text === 'string' &&
        item.text.split(/\r?\n/).some((line: string) => line.trim() === marker))) acknowledged = true;
      if (!next && acknowledged && !hasInput) return turn;
      itemCursor = next;
      if (!itemCursor || visited.has(itemCursor)) break;
      visited.add(itemCursor);
      const older = await readDesktopPage(app, threadId, { caller, itemCursor, turnLimit, maxOutputCharsPerItem: 512 });
      if (older.turnId !== turn.id) throw new Error('桌面回合分页不匹配。');
      items = older.items || [];
      next = older.nextItemCursor;
    }
  }
}

// Finish from the verified turn only. Select a complete projection instead of
// returning a truncated file link, the wrong page or a partial final answer.
export async function completeDesktopTurn(app: DesktopAppClient, threadId: string, turn: any, caller?: DesktopCaller) {
  if (!turn.nextItemCursor) return turn;
  const visited = new Set<string>();
  let cursor = turn.nextItemCursor;
  let items = turn.items || [];
  while (cursor) {
    if (visited.has(cursor)) throw new Error('桌面回合分页重复。');
    visited.add(cursor);
    const page = await readDesktopPage(app, threadId, { caller, itemCursor: cursor, turnLimit: 1, maxOutputCharsPerItem: 20000 });
    if (page.turnId !== turn.id) throw new Error('桌面回合分页不匹配。');
    items = [...(page.items || []), ...items];
    cursor = page.nextItemCursor;
  }
  return { ...turn, items, nextItemCursor: undefined };
}
