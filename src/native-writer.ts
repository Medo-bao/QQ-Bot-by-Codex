import { setTimeout as delay } from 'node:timers/promises';
import type { DesktopAppClient, DesktopCaller } from './desktop-app-client.ts';
import type { CodexClient, RpcMessage } from './codex-client.ts';
import type { CodexInput } from './media.ts';
import { groupContextPrefix, localMessagePrefix, qqMessagePrefix } from './conversation.ts';
import { completeDesktopTurn, markedInput, matchDesktopTurn, readDesktopPage } from './desktop-turn.ts';

export type DesktopPhase = 'running' | 'waiting' | 'interrupted' | 'failed' | 'idle' | 'closed';
export function desktopPhase(status: any, turn?: any): DesktopPhase {
  if (status?.activeFlags?.some((flag: string) => /waiting|approval|input/i.test(flag))) return 'waiting';
  const type = typeof status === 'string' ? status : status?.type;
  if (type === 'active' || turn?.status === 'inProgress') return 'running';
  if (turn?.status === 'interrupted' || turn?.status === 'failed') return turn.status;
  return type === 'notLoaded' ? 'closed' : 'idle';
}

function promptFor(inputs: CodexInput[]) {
  const parts = [...inputs];
  const context = parts[0]?.type === 'text' && parts[0].text.startsWith(groupContextPrefix) ? parts.shift() : undefined;
  const main = parts.shift();
  if (main?.type !== 'text') throw new Error('缺少本轮 QQ 消息。');
  let question = main.text.replace(/\r\n/g, '\n');
  const notes: string[] = [];
  if (question.startsWith(qqMessagePrefix) || question.startsWith(localMessagePrefix)) {
    const cut = question.indexOf('\n');
    notes.push(question.slice(0, cut));
    question = question.slice(cut + 1);
  }
  // The desktop displays the beginning of the prompt verbatim. Correlate a
  // fresh turn by its exact message and time, without a routing UUID in chat.
  const now = new Date();
  const stamp = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, -1).replace('T', ' ');
  const marker = question.trim() + '\n\n[QQ 消息 · ' + stamp + ']';
  if (context?.type === 'text') {
    const data = JSON.parse(context.text.slice(groupContextPrefix.length));
    delete data.currentMessageId;
    if (data.messages?.length) notes.push(groupContextPrefix + JSON.stringify(data));
  }
  for (const part of parts) {
    if (part.type === 'localImage') notes.push('QQ 图片，请查看本机原图：' + part.path);
    else if (part.type === 'skill') notes.push('技能：' + part.name + ' ' + part.path);
    else notes.push(part.text);
  }
  notes.push('本轮由 QQ Bot 自动回传。请直接回答，不调用消息派发工具。交付文件时请在最终回复给出本机文件链接。');
  const prompt = (marker + '\n' + notes.join('\n\n')).replace(/\r\n/g, '\n');
  if (prompt.length > 32000) throw new Error('本轮内容超过桌面接收上限，未提交。请缩短消息。');
  return { marker, prompt };
}

// This path runs only after an explicit writer conflict, never after an ambiguous turn/start.
// Use desktop history to establish ownership. A manual turn can appear before or after ours.
export async function relayDesktopTurn(app: DesktopAppClient, caller: DesktopCaller, client: CodexClient,
  threadId: string, inputs: CodexInput[], signal: AbortSignal, emit: (msg: RpcMessage) => void,
  progress: (phase: string) => void, settings: { model?: string; effort?: string } = {}) {
  const read = (cursor?: string) => readDesktopPage(app, threadId, { caller, cursor, turnLimit: 3, maxOutputCharsPerItem: 20000 });
  let base = await read();
  while (['running','waiting'].includes(desktopPhase(base.thread.status, base.turns?.[0]))) {
    progress('等待桌面任务完成');
    await delay(1200, undefined, { signal });
    base = await read();
  }
  const baseline = base.turns?.[0]?.id;
  signal.throwIfAborted();
  const { marker, prompt } = promptFor(inputs);
  progress('正在交给桌面');
  try {
    await app.call('send_message_to_thread', { threadId, hostId: 'local', prompt,
      ...(settings.model ? { model: settings.model } : {}), ...(settings.effort ? { thinking: settings.effort } : {}) }, caller);
  } catch {
    // A lost response may mean the message already arrived. Only observe, never send twice.
    progress('正在核对桌面接收结果');
  }
  let deadline = Date.now() + 90000;
  let id: string | undefined;
  const seen = new Set<string>();
  let misses = 0, nextHistoryCheck = 0, emptySince = 0;
  const nativeTurn = async () => {
    const page = await client.call('thread/turns/list', { threadId, limit: 5, sortDirection: 'desc', itemsView: 'full' }, 6000)
      .catch(() => null);
    for (const row of page?.data || []) {
      if (row.id === baseline) break;
      if (row.id && (id ? row.id === id : markedInput(row.items || [], marker, caller.threadId, prompt))) return row;
    }
  };
  for (;;) {
    signal.throwIfAborted();
    let turn: any, native = false, waiting = false;
    let readError: unknown;
    try {
      let cursor: string | undefined;
      const visited = new Set<string>();
      do {
        const page = await read(cursor);
        turn = await matchDesktopTurn(app, threadId, page, { caller, source: caller.threadId,
          marker, prompt, baseline, turnId: id, cursor, turnLimit: 3 });
        if (turn) waiting = desktopPhase(page.thread.status, turn) === 'waiting';
        if (turn || page.turns?.some((t: any) => t.id === baseline)) break;
        cursor = page.page?.nextCursor;
        if (!cursor || visited.has(cursor)) break;
        visited.add(cursor);
      } while (!signal.aborted && Date.now() < deadline);
    } catch (error) { readError = error; }
    signal.throwIfAborted();
    // The desktop socket can disappear after accepting the prompt. The local
    // app server reads the same history without taking the desktop writer.
    if (!turn && (readError || Date.now() >= nextHistoryCheck)) {
      nextHistoryCheck = Date.now() + 3500;
      turn = await nativeTurn();
      native = !!turn;
    }
    if (readError && !turn) {
      if (++misses >= 4) throw new Error('桌面连接中断，未能从原会话核对结果，未重复提交。', { cause: readError });
    } else misses = 0;
    signal.throwIfAborted();
    if (!turn) {
      if (Date.now() > deadline) throw new Error('未确认桌面接收结果，请在原会话核对，未重复提交。');
    } else {
      deadline = Date.now() + 90000;
      if (!id) {
        id = turn.id;
        emit({ method: 'turn/started', params: { threadId, turn: { id } } });
      }
      const ended = turn.status !== 'inProgress';
      if (ended) {
        const hasAnswer = (row: any) => row?.items?.some((item: any) => item.type === 'imageGeneration' ||
          (item.type === 'agentMessage' && item.phase !== 'commentary' && typeof item.text === 'string' && item.text.trim()));
        const full = native ? turn : await nativeTurn();
        if (full?.status === turn.status && hasAnswer(full)) turn = full;
        else turn = await completeDesktopTurn(app, threadId, turn, caller);
        // A completed status can precede the final message in both projections.
        if (turn.status === 'completed' && !hasAnswer(turn)) {
          emptySince ||= Date.now();
          if (Date.now() - emptySince > 10000) throw new Error('桌面任务已结束，尚未读取到可回传的最终回复。');
          await delay(650, undefined, { signal });
          continue;
        }
      }
      signal.throwIfAborted();
      progress(ended ? '正在同步回复' : waiting ? '桌面等待确认' : '桌面正在执行');
      for (const item of turn.items || []) {
        if (!item.id || seen.has(item.id)) continue;
        if (['contextCompaction', 'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch'].includes(item.type)) {
          const running = !ended && (item.status === 'inProgress' || (!item.status && item === turn.items.at(-1)));
          const key = running ? 'running:' + item.id : item.id;
          if (seen.has(key)) continue;
          seen.add(key);
          // Surface progress without forwarding desktop command arguments or output to QQ.
          emit({ method: running ? 'item/started' : 'item/completed', params: { threadId, turnId: id,
            item: { id: item.id, type: item.type, status: running ? 'inProgress' : item.status === 'failed' ? 'failed' : 'completed' } } });
          continue;
        }
        if (item.type !== 'agentMessage' && item.type !== 'imageGeneration') continue;
        // A streaming final answer is not a completed message.
        if (!ended && (item.phase !== 'commentary' || item === turn.items.at(-1))) continue;
        seen.add(item.id);
        emit({ method: 'item/completed', params: { threadId, turnId: id, item } });
      }
      if (ended) {
        const items = (turn.items || []).filter((item: any) => item.type === 'agentMessage' || item.type === 'imageGeneration');
        emit({ method: 'turn/completed', params: { threadId, turn: { ...turn, items } } });
        return;
      }
    }
    await delay(900, undefined, { signal });
  }
}
