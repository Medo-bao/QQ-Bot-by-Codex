import { conversationActivity, type ConversationActivity } from './conversation.ts';
import type { RpcMessage } from './codex-client.ts';

export class TurnActivity {
  readonly activities = new Map<string, ConversationActivity>();
  readonly itemOrder = new Map<string, number>();
  private readonly progress = new Map<string, { summary?: string[]; command?: string; output?: string }>();
  retrying = false;

  constructor(private readonly markImageReply: () => void) {}

  update(message: RpcMessage, interrupted = false): void {
    const params = message.params || {};
    if (message.method === 'error') this.retrying = params.willRetry === true;
    if (message.method?.startsWith('item/') || message.method === 'turn/completed') this.retrying = false;
    const itemId = params.item?.id || params.itemId;
    if (typeof itemId === 'string' && !this.itemOrder.has(itemId)) this.itemOrder.set(itemId, this.itemOrder.size + 1);
    if (['item/started', 'item/completed'].includes(message.method || '') && params.item) {
      this.record(params.item, message.method === 'item/started', interrupted);
    }
    if (['item/reasoning/summaryTextDelta', 'item/reasoning/summaryPartAdded'].includes(message.method || '') &&
      typeof params.itemId === 'string' && Number.isInteger(params.summaryIndex) && params.summaryIndex >= 0) {
      const progress = this.progress.get(params.itemId) || {};
      const parts = progress.summary ||= [];
      parts[params.summaryIndex] ||= '';
      if (message.method === 'item/reasoning/summaryTextDelta' && typeof params.delta === 'string') parts[params.summaryIndex] = (parts[params.summaryIndex] || '') + params.delta;
      this.progress.set(params.itemId, progress);
      this.record({ id: params.itemId, type: 'reasoning', summary: parts }, true);
      return;
    }
    if (message.method === 'item/plan/delta' && typeof params.itemId === 'string' && typeof params.delta === 'string') {
      this.record({ id: params.itemId, type: 'plan', text: (this.activities.get(params.itemId)?.detail || '') + params.delta }, true);
      return;
    }
    if (message.method === 'item/commandExecution/outputDelta' && typeof params.itemId === 'string' && typeof params.delta === 'string') {
      const progress = this.progress.get(params.itemId) || {};
      progress.output = ((progress.output || '') + params.delta).slice(0, 4000);
      this.progress.set(params.itemId, progress);
      this.record({ id: params.itemId, type: 'commandExecution', command: progress.command, aggregatedOutput: progress.output }, true);
      return;
    }
  }

  record(item: any, running = false, interrupted = false): void {
    if (item.type === 'imageGeneration') this.markImageReply();
    if (!this.itemOrder.has(item.id)) this.itemOrder.set(item.id, this.itemOrder.size + 1);
    const progress = this.progress.get(item.id) || {};
    if (item.type === 'reasoning') {
      if (Array.isArray(item.summary)) progress.summary = item.summary.map((part: unknown) => typeof part === 'string' ? part : '');
      item = { ...item, summary: progress.summary || [] };
      this.progress.set(item.id, progress);
    } else if (item.type === 'commandExecution') {
      progress.command = item.command || '';
      progress.output = item.aggregatedOutput || '';
      this.progress.set(item.id, progress);
    }
    const activity = conversationActivity({ ...item, status: item.status || (running ? 'inProgress' : 'completed') }, interrupted);
    if (activity) this.activities.set(activity.id, { ...activity, order: this.itemOrder.get(item.id) });
    else if (item.type === 'reasoning') this.activities.delete(item.id);
  }
}
