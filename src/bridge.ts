import { DesktopSidebar } from './desktop-sidebar.ts';
import { NativeConversations, DesktopTurnBusy } from './native-conversations.ts';
import { DesktopWriterBusy } from './codex-client.ts';
import { relayDesktopTurn, type DesktopPhase } from './native-writer.ts';
import { NativeReplies } from './native-replies.ts';
import { PendingReplies, QQDeliveryError } from './pending-replies.ts';
export { QQDeliveryError } from './pending-replies.ts';
import { qqCommands, scheduleCommands } from './qq-commands.ts';
import { Automations } from './automations.ts';
import { localTime, reminderShortcut, scheduleHelp } from './schedule.ts';
import { discuss, discussionText } from './group-discussion.ts';
import { dynamicTools } from './qq-tools.ts';
import { formatTurnDuration, turnDurationMs } from './turn-timing.ts';
import { TurnActivity } from './turn-activity.ts';
import { describeTask, MessageReceipts, SessionTasks } from './task-queue.ts';
import { turnHints, type TurnImageSettings } from './turn-hints.ts';
import { realpath } from 'node:fs/promises';
import { pluginVersion } from './version.ts';
import { basename, isAbsolute, relative, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { BotConfig } from './config.ts';
import { CodexClient, CodexRpcError, type RpcMessage } from './codex-client.ts';
import { InteractionBroker } from './interactions.ts';
import { MediaStore, fileDeliveryName, fileSendKind, fileSendModeSchema, localFilePath, type CodexInput } from './media.ts';
import type { ChatTransport, IncomingInteraction, IncomingMessage } from './qq-transport.ts';
import { SessionStore, sessionNameSchema, sessionSettingsSchema, effectivePermissions, sessionRole, type SessionSettings } from './session-store.ts';
import { conversationPrompt, promptPolicyVersion } from './prompt-policy.ts';
import { chunkMarkdownText } from './transport/chunker.ts';
import { groupMention } from './transport/reply-target.ts';
import { assistantText, fileCitations } from './message-format.ts';
import { StreamingWriter } from './transport/streaming-writer.ts';
import { type DirectMentions, type FileSendMode, type GroupMemberPage, type Logger, type ReplyTarget } from './types.ts';
import { describeImage } from './vision.ts';
import { autoSendGeneratedImages, generateOpenAIImage, imageGenerationInput } from './image-generation.ts';
import { localMessagePrefix, qqMessagePrefix, sentFilePrefix, generatedImagePrefix, groupContextPrefix, referenceMessagePrefix, userMessage, turnFailureMessage, type ConversationMessage } from './conversation.ts';
import { ConversationStorage } from './storage.ts';
import { fitGroupHistory, groupHistoryBudget, GroupContextStore, type GroupContextEntry } from './group-context.ts';
import { MessageReferenceStore, type MessageReference, type ReferenceFile } from './message-reference.ts';
import { contextUsage, type ContextUsage } from './context-usage.ts';
import type { ThreadToolSpec } from './thread-tool-cache.ts';
import type { LiveJob } from './gpt-live.ts';
import { speechTextLimit } from './sovits-settings.ts';

interface AgentMessage {
  text: string;
  phase?: string;
  writer?: StreamingWriter;
  delivered: boolean;
}
export { dynamicTools };
interface PreparedMessage { inputText: string; inputs: CodexInput[] }
interface ActiveTurn {
  desktop?: boolean;
  temporaryId?: string;
  id?: string;
  senderId: string;
  target: ReplyTarget;
  done: () => void;
  fail: (error: Error) => void;
  chain: Promise<void>;
  steerQueue?: Promise<void>;
  ending?: boolean;
  messages: Map<string, AgentMessage>;
  lastInterimReply?: string;
  activity: TurnActivity;
  sentFiles: Set<string>;
  presentedImages?: Set<string>;
  importedFiles?: Map<string, Promise<string>>;
  fileDelivery?: Promise<void>;
  replySpeech?: 'pending' | 'handled';
  timer: NodeJS.Timeout;
  lastToolSuccess?: number;
  graceTimer?: NodeJS.Timeout;
  graceUsed?: boolean;
  cancelled?: boolean;
  interruptSent?: boolean;
  abort: AbortController;
  inputText: string;
  imageGeneration?: TurnImageSettings;
  deferredText?: Array<{ deliver: () => Promise<void>; answer: boolean }>;
  hasNonImageFile?: boolean;
}
export interface ContextOperation {
  kind: 'reset' | 'compact'; status: 'running' | 'completed' | 'cancelled' | 'failed';
  message: string; startedAt: number; finishedAt?: number;
  automatic?: boolean;
  turnId?: string;
}
interface Peer extends Pick<SessionSettings, 'sandbox' | 'approvalPolicy' | 'approvalsReviewer' | 'networkAccess' | 'webSearch' | 'contextWindow' | 'imageMode'> {
  desktopState?: { phase: DesktopPhase; assigned: boolean; updated?: number; lastTurn?: string };
  usageRetry?: number;
  routePhase?: string;
  waiting?: AbortController;
  pendingSync?: boolean;
  syncError?: string;
  syncTimer?: NodeJS.Timeout;
  key: string;
  name: string;
  target: ReplyTarget;
  threadId?: string;
  nativeThreadIds: string[];
  sidebarPending?: boolean;
  sidebarError?: string;
  loaded: boolean;
  loadedImageMode?: BotConfig['imageGeneration']['mode'];
  model: string;
  modelProvider: string;
  preset: string;
  activePreset?: string;
  activePrompt?: string;
  preparedSkills?: CodexInput[];
  pendingToolIndex?: readonly ThreadToolSpec[];
  effort?: string;
  cwd?: string;
  prompt?: string | null;
  promptPolicyVersion?: number;
  previousThreadId?: string;
  lastActive: number;
  queue: Promise<void>;
  tasks: SessionTasks;
  queued: number;
  generation: number;
  active?: ActiveTurn;
  lastError?: string;
  contextOperation?: ContextOperation;
  contextUsage?: ContextUsage;
}

const hotSettings = new Set(['live', 'imageGeneration', 'access', 'messageHandling', 'mergeQueuedText', 'taskFeedback', 'sendInterimReplies', 'longTaskGrace']);

export class QQBridge {
  private readonly pendingReplies: PendingReplies;
  private readonly automations: Automations;
  private readonly receipts = new MessageReceipts();
  private readonly attachmentJobs = new Map<string, Promise<void>>();
  private readonly peers = new Map<string, Peer>();
  private readonly sessions: SessionStore;
  readonly broker: InteractionBroker;
  private readonly media: MediaStore;
  readonly storage: ConversationStorage;
  private readonly groupContext: GroupContextStore;
  private readonly references: MessageReferenceStore;
  private idleTimer?: NodeJS.Timeout;
  private closing = false;
  private settingsRevision = 0;
  private visionJobs = new Set<Promise<unknown>>();
  readonly observedPeers = new Map<string, { senderId: string; lastSeen: string; allowed: boolean }>();

  private readonly native: NativeConversations;
  private readonly sidebar: DesktopSidebar;
  private desktopSeen = 0;
  private refreshing?: Promise<void>;
  private projectState: 'offline' | 'register' | 'ready' = 'offline';

  constructor(readonly config: BotConfig, directory: string, private readonly transport: ChatTransport,
    readonly client: CodexClient, private readonly logger: Logger,
    private readonly desktop?: (target: ReplyTarget, params: Record<string, unknown>) => Promise<unknown>,
    private readonly inspectBrowser?: (target: ReplyTarget, url: string, action?: string, maxChars?: number) => Promise<unknown>,
    private readonly liveAudio?: (target: ReplyTarget, params: Record<string, unknown>, signal: AbortSignal, allowExcerpt?: boolean) => Promise<unknown>,
    private readonly claimPairing?: (message: IncomingMessage) => string | undefined) {
    this.sessions = new SessionStore(directory);
    this.pendingReplies = new PendingReplies(directory);
    this.broker = new InteractionBroker(transport, config.askTimeoutMs, message => this.questionReplyContext(message));
    this.media = new MediaStore(directory, config);
    this.storage = new ConversationStorage(directory, config);
    this.sidebar = new DesktopSidebar(directory, logger, () => config.codexCommand);
    this.native = new NativeConversations(directory, this.storage.root, this.sidebar);
    this.references = new MessageReferenceStore(this.storage);
    this.groupContext = new GroupContextStore(this.storage, Math.max(100, config.historyLimit * 2 + config.maxQueue + 10));
    const lookup = (t: ReplyTarget) => this.peers.get([config.appId, t.scope, t.targetId].join(':'));
    this.automations = new Automations(directory, config.appId, {
      online: () => !this.closing && (!transport.connectionStatus || transport.connectionStatus().state === 'connected'),
      allowed: (t, sender) => sender ? this.allowed(t, sender) : this.destinationAllowed(t),
      canSchedule: (target, creator) => {
        const peer = lookup(target);
        if (!peer || !this.destinationAllowed(target)) return false;
        if (!creator) return true;
        const { commandMode, commandAllow } = config.access;
        return !this.restricted(peer) && this.allowed(target, creator) &&
          (commandMode === 'open' || commandMode === 'allowlist' && commandAllow.includes(creator));
      },
      canReview: () => config.requireMention,
      reviewPause: target => {
        const peer = lookup(target);
        const provider = peer?.modelProvider || config.presets[peer?.preset || config.preset]?.modelProvider || config.modelProvider;
        if (!provider || provider === 'openai') return client.network?.discussionPause();
      },
      idle: target => {
        const peer = lookup(target);
        return !!peer && !peer.active && !peer.queued && !peer.waiting && peer.contextOperation?.status !== 'running' &&
          !this.broker.list().some(p => p.target.scope === 'group' && p.target.targetId === target.targetId);
      },
      review: (target, topics, signal, contextId) => this.reviewGroup(lookup(target)!, topics, signal, contextId),
      send: async (target, text) => {
        await this.send(target, text);
        if (target.scope === 'group') {
          try {
            this.groupContext.append(target, { id: 'proactive:' + randomUUID(), role: 'assistant', senderId: 'qqbot',
              senderName: 'QQ Bot', text, timestamp: Date.now() });
          } catch { this.logger.warn('主动消息已发送，群上下文写入失败。'); }
        }
      },
    }, logger);
    for (const [key] of this.sessions.entries()) {
      if (!key.startsWith(`${config.appId}:`)) continue;
      const [scope, ...target] = key.slice(config.appId.length + 1).split(':');
      if ((scope === 'c2c' || scope === 'group') && target.length) this.peer({ scope, targetId: target.join(':') }, 0);
    }
    client.onNotification((message) => this.notification(message));
    client.requestHandler = (message) => this.serverRequest(message);
    client.onExit((error, threads) => {
      for (const peer of this.peers.values()) if (peer.threadId && threads.has(peer.active?.temporaryId || peer.threadId)) {
        this.broker.cancelThread(peer.threadId);
        peer.loaded = false;
        peer.active?.fail(error);
      }
    });
  }

  private async prepareSidebar(): Promise<void> {
    try { await this.native.prepare(this.client.desktop()); }
    catch (error) { this.logger.warn('Codex 侧栏分组暂不可用，将在新建会话时重试。' + (error instanceof Error ? error.message : error)); }
  }

  async start(): Promise<void> {
    await this.client.start();
    if (this.config.nativeConversations) await this.prepareSidebar();
    for (const peer of this.peers.values()) {
      this.storage.saveSession(peer.target, peer.name, peer.threadId, peer.previousThreadId);
      const current = this.clientFor(peer);
      if (current !== this.client) {
        try { await current.start(); }
        catch (error) {
          peer.sidebarError = 'Codex 桌面会话暂不可用。' + (error instanceof Error ? error.message : error);
          this.logger.warn(peer.sidebarError);
          continue;
        }
        await this.organizeNative(peer);
      }
      if (peer.threadId) await this.storage.prepareImages(peer.target, peer.threadId, current.generatedImageDirectory(peer.threadId)!);
      if (peer.threadId && (this.isNative(peer) || peer.contextUsage?.threadId !== peer.threadId))
        await this.refreshUsage(peer);
      for (const threadId of new Set([peer.threadId, peer.previousThreadId].filter(Boolean) as string[])) {
        const owner = this.clientFor(peer, threadId);
        try {
          await owner.start();
          const lastActive = await this.storage.archive(owner, peer.target, threadId);
          // Current thread is visited first. A restored chat with no native turns
          // can still get its last activity from the previous thread.
          if (!peer.lastActive && peer.threadId) peer.lastActive = lastActive;
        } catch (error) { this.logger.warn(`会话归档：${error instanceof Error ? error.message : error}`); }
      }
      if (peer.target.scope === 'group' && peer.threadId) this.groupContext.seed(peer.target, peer.threadId, this.storage.historyFile(peer.target, peer.threadId));
      if (peer.threadId && this.isNative(peer) && this.replyLog(peer).pending) this.scheduleSync(peer);
      await this.media.cleanup(this.storage.paths(peer.target).attachments);
    }
    await this.transport.connect((message) => this.handleMessage(message), (event) => this.handleInteraction(event));
    this.automations.start();
    this.idleTimer = setInterval(() => { void this.evictIdle(); }, Math.min(this.config.sessionIdleTimeout || 60000, 60000));
    this.idleTimer.unref();
    await this.media.cleanup();
  }

  async refreshDesktop(force = false) {
    if (this.closing || (!this.config.nativeConversations && ![...this.peers.values()].some(p => this.isNative(p)))) return;
    if (this.refreshing) return this.refreshing;
    if (!force && Date.now() - this.desktopSeen < 2000) return;
    this.desktopSeen = Date.now();
    this.refreshing = this.readDesktopState().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  // The desktop writer doesn't emit token events on our app-server connection.
  // A late disk read must never overwrite live usage, a reset or a model change.
  private async refreshUsage(peer: Peer, requireNew = false) {
    const id = peer.threadId, prior = peer.contextUsage, revision = this.settingsRevision;
    if (!id || this.closing) return;
    const usage = await this.clientFor(peer).readContextUsage(id).catch(error => {
      this.logger.warn('上下文用量读取失败：' + (error instanceof Error ? error.message : error));
      return undefined;
    });
    if (this.closing || peer.threadId !== id || prior !== peer.contextUsage || revision !== this.settingsRevision) return;
    if (usage && (!prior || prior.threadId !== id || usage.updatedAt > prior.updatedAt ||
      (usage.stale && !prior.stale && usage.updatedAt === prior.updatedAt))) {
      peer.contextUsage = usage;
      peer.usageRetry = undefined;
      this.save(peer);
    } else if (requireNew) {
      if (prior && !prior.stale) { peer.contextUsage = { ...prior, stale: true }; this.save(peer); }
      peer.usageRetry = Date.now() + 2000;
    }
  }

  private async readDesktopState() {
    const ids = [...this.peers.values()].filter(p => this.isNative(p)).map(p => p.threadId!);
    const state = await this.sidebar.snapshot(ids, this.native.projectPath).catch(() => undefined);
    if (this.closing) return;
    const registered = this.projectState !== 'ready' && state?.project;
    this.projectState = !state ? 'offline' : state.project ? 'ready' : 'register';
    if (registered) await this.prepareSidebar();
    await Promise.all([...this.peers.values()].map(async peer => {
      if (!peer.threadId || !this.isNative(peer)) return;
      const id = peer.threadId, snapshot = state?.sessions.get(id);
      const changed = snapshot && (snapshot.updated !== peer.desktopState?.updated || snapshot.phase !== peer.desktopState?.phase);
      if (snapshot && !peer.active && changed) {
        const result = await this.clientFor(peer).call('thread/turns/list', { threadId: id, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' }, 3000).catch(() => undefined);
        if (id !== peer.threadId || peer.active || this.closing) return;
        peer.desktopState = { ...snapshot, lastTurn: result?.data?.[0]?.status ?? peer.desktopState?.lastTurn };
      } else peer.desktopState = snapshot ? { ...snapshot, lastTurn: peer.desktopState?.lastTurn } : undefined;
      if ((peer.usageRetry && Date.now() >= peer.usageRetry) || (changed && (!peer.active || peer.active.desktop))) {
        peer.usageRetry = undefined;
        await this.refreshUsage(peer);
        if (snapshot?.phase === 'running' && (!peer.active || peer.active.desktop)) peer.usageRetry = Date.now() + 10000;
      }
      if (snapshot?.assigned && peer.sidebarError?.includes('confirmation_required')) peer.sidebarError = undefined;
    }));
  }

  private taskStatus(peer: Peer) {
    const task = peer.tasks.snapshot(peer.generation, peer.active,
      this.broker.list().some(entry => entry.threadId === peer.threadId));
    if (task) {
      if (!peer.active?.cancelled && !peer.active?.ending) {
        if (peer.contextOperation?.status === 'running') task.phase = peer.contextOperation.message;
        else if (peer.routePhase) task.phase = peer.routePhase;
        if (peer.active?.graceTimer) task.phase += ' · 已延时';
      }
      return task;
    }
    const phase = peer.desktopState?.phase;
    if (phase === 'running' || phase === 'waiting') return { phase: phase === 'waiting' ? '桌面等待确认' : '桌面正在执行',
      startedAt: undefined, completedSteps: 0, waiting: 0, oldestQueuedAt: undefined, merged: 0, revision: '', guiding: 0, guided: 0 };
  }

  status() {
    return { nativeProject: this.config.nativeConversations ? { state: this.projectState, path: this.native.projectPath,
      mediaTransport: this.client.desktop().mediaTransportActive } : undefined,
      sessions: [...this.peers.values()].map((peer) => ({ scope: peer.target.scope, peerId: peer.target.targetId, name: peer.name,
      desktopState: peer.desktopState, pendingSync: peer.pendingSync, syncError: peer.syncError,
      route: peer.active?.desktop ? 'desktop' : peer.waiting ? 'waiting' : peer.active ? 'qq' : undefined,
      native: this.isNative(peer), sidebarError: peer.sidebarError,
      threadId: peer.threadId, model: peer.model || '(Codex default)', modelProvider: peer.modelProvider, effort: peer.effort, preset: peer.preset, activePreset: peer.activePreset,
      cwd: peer.cwd || '', prompt: peer.prompt ?? null, promptPolicyVersion: peer.promptPolicyVersion,
      previousThreadId: peer.previousThreadId, settings: { model: peer.model, modelProvider: peer.modelProvider,
        effort: peer.effort || '', preset: peer.preset, cwd: peer.cwd || '', prompt: peer.prompt ?? null, imageMode: peer.imageMode || '',
        sandbox: peer.sandbox || '', approvalPolicy: peer.approvalPolicy || '', approvalsReviewer: peer.approvalsReviewer || '', networkAccess: peer.networkAccess || '', webSearch: peer.webSearch || '',
        contextWindow: peer.contextWindow ?? null },
      role: sessionRole(this.config, peer.target.scope, peer.target.targetId), permissions: this.permissions(peer), lastError: peer.lastError, task: this.taskStatus(peer),
      contextOperation: peer.contextOperation ? { ...peer.contextOperation } : undefined,
      contextUsage: peer.contextUsage?.threadId === peer.threadId ? peer.contextUsage : undefined,
      contextSettings: { contextWindow: peer.contextWindow ?? this.config.contextWindow },
      imageSettings: { mode: peer.imageMode || this.config.imageGeneration.mode },
      busy: Boolean(peer.active), readingReply: peer.active?.replySpeech === 'pending', queued: peer.queued, loaded: peer.loaded, lastActive: peer.lastActive, storage: this.storage.paths(peer.target) })),
      observedPeers: Object.fromEntries(this.observedPeers), pending: this.broker.list(), connection: this.transport.connectionStatus?.(),
      modelNetwork: this.client.network?.snapshot() };
  }

  requiresRestart(config: BotConfig): boolean {
    const threadSettings = new Set(['model', 'modelProvider', 'effort', 'preset', 'presets', 'directPrompt', 'groupPrompt',
      'sandbox', 'approvalPolicy', 'approvalsReviewer', 'networkAccess', 'webSearch', 'contextWindow', 'desktopControl', 'nativeConversations', ...hotSettings]);
    return (Object.keys(config) as Array<keyof BotConfig>).some(key =>
      !threadSettings.has(key) && JSON.stringify(config[key]) !== JSON.stringify(this.config[key]));
  }

  applyThreadSettings(config: BotConfig): void {
    if (JSON.stringify(config) === JSON.stringify(this.config)) return;
    const discussionChanged = (['access', 'requireMention', 'groupPrompt', 'preset', 'presets', 'model', 'modelProvider'] as const)
      .some(key => JSON.stringify(config[key]) !== JSON.stringify(this.config[key]));
    // Invalidate only changed roles. The next load unsubscribes a cached writer
    // before resuming with its new sandbox. Keep the QQ socket and sender list.
    for (const peer of this.peers.values()) {
      const { scope, targetId } = peer.target;
      if (discussionChanged) this.automations.interrupt(peer.target, '机器人设置已更改');
      if (sessionRole(config, scope, targetId) === sessionRole(this.config, scope, targetId)) continue;
      peer.loaded = false;
      peer.preparedSkills = undefined;
      peer.pendingToolIndex = undefined;
    }
    if ((Object.keys(config) as Array<keyof BotConfig>).every(key => hotSettings.has(key) ||
        JSON.stringify(config[key]) === JSON.stringify(this.config[key]))) {
      Object.assign(this.config, config);
      return;
    }
    if (config.nativeConversations && !this.config.nativeConversations) void this.prepareSidebar();
    const modelChanged = config.model !== this.config.model || config.modelProvider !== this.config.modelProvider;
    const contextChanged = config.contextWindow !== this.config.contextWindow;
    Object.assign(this.config, config);
    this.settingsRevision++;
    for (const peer of this.peers.values()) {
      peer.loaded = false;
      if ((modelChanged || contextChanged && peer.contextWindow == null) && peer.contextUsage) peer.contextUsage.stale = true;
      const permissions = this.permissions(peer);
      if (permissions.approvalPolicy === 'never' && peer.threadId) this.broker.settleApprovals(peer.threadId, permissions.sandbox === 'danger-full-access');
    }
  }

  private permissions(peer: Peer) {
    return effectivePermissions(this.config, peer, peer.target.scope, peer.target.targetId);
  }

  private restricted(peer: Peer) {
    const role = sessionRole(this.config, peer.target.scope, peer.target.targetId);
    return role === 'group' || role === 'guest';
  }

  private replyOwner(peer: Peer, senderId: string) {
    const { scope, targetId } = peer.target;
    return peer.threadId && senderId && senderId !== 'qqbot-local-ui' ?
      { appId: this.config.appId, scope, targetId, threadId: peer.threadId, senderId, restricted: this.restricted(peer) } : undefined;
  }

  private destinationAllowed(target: ReplyTarget): boolean {
    const access = this.config.access;
    if (target.scope === 'c2c') return access.c2cMode === 'open' || (access.c2cMode === 'allowlist' && access.c2cAllow.includes(target.targetId));
    return access.groupMode === 'open' || access.groupMode === 'allowlist' && access.groupAllow.includes(target.targetId);
  }

  private allowed(target: ReplyTarget, senderId: string): boolean {
    if (!senderId || !target.targetId || (target.scope === 'c2c' && target.targetId !== senderId)) return false;
    const access = this.config.access;
    return this.destinationAllowed(target) && (target.scope === 'c2c' || access.c2cMode === 'open' || access.c2cAllow.includes(senderId));
  }

  automation(target: ReplyTarget, params: Record<string, unknown>) {
    const peer = this.peers.get([this.config.appId, target.scope, target.targetId].join(':'));
    if (params.appId !== this.config.appId || !peer) throw new Error('当前会话已变更，请刷新后重试。');
    if (params.operation === 'create' || params.operation === 'discussion') this.save(peer);
    return this.automations.manage(target, params);
  }

  manageQueue(target: ReplyTarget, params: Record<string, unknown>) {
    const peer = this.peers.get([this.config.appId, target.scope, target.targetId].join(':'));
    if (!peer || this.closing || params.appId !== this.config.appId) throw new Error('当前会话已变更，请刷新后重试。');
    if (params.operation !== 'list') peer.queued -= peer.tasks.manage(params);
    return { ...peer.tasks.view(), phase: this.taskStatus(peer)?.phase };
  }

  private cancelGeneration(peer: Peer) {
    peer.generation++;
    peer.queued -= peer.tasks.clear();
  }

  private async reviewGroup(peer: Peer, topics: string, signal: AbortSignal, contextId?: string) {
    const preset = this.config.presets[peer.preset || this.config.preset];
    const speakers = new Map<string, number>();
    const lines = this.groupContext.recent(peer.target, 10, contextId).flatMap(entry => {
      if (!entry.text || entry.excludeDiscussion || entry.files?.length || !entry.timestamp || Date.now() - entry.timestamp > 180000 ||
          entry.role !== 'user' || entry.senderId === 'qqbot-local-ui' || !this.allowed(peer.target, entry.senderId) ||
          !discussionText(entry.text)) return [];
      if (!speakers.has(entry.senderId)) speakers.set(entry.senderId, speakers.size + 1);
      return [{ speaker: speakers.get(entry.senderId)!, text: entry.text.slice(0, 360) }];
    });
    if (!lines.length) return null;
    return discuss(this.client, {
      cwd: this.storage.paths(peer.target).directory, model: peer.model || preset?.model || this.config.model,
      modelProvider: peer.modelProvider || preset?.modelProvider || this.config.modelProvider,
      role: peer.prompt ?? [this.config.groupPrompt, preset?.prompt].filter(Boolean).join('\n'), topics, lines,
    }, signal);
  }

  private peer(target: ReplyTarget, lastActive = Date.now()): Peer {
    const key = `${this.config.appId}:${target.scope}:${target.targetId}`;
    let peer = this.peers.get(key);
    if (!peer) {
      const saved = this.sessions.get(key);
      peer = { key, nativeThreadIds: saved.nativeThreadIds || [], sidebarPending: saved.sidebarPending, name: saved.name || '', target, threadId: saved.threadId, loaded: false, model: saved.model ?? '',
        modelProvider: saved.modelProvider ?? '', preset: saved.preset ?? '', activePreset: saved.activePreset, activePrompt: saved.activePrompt, imageMode: saved.imageMode,
        effort: saved.effort, cwd: saved.cwd, prompt: saved.prompt, promptPolicyVersion: saved.promptPolicyVersion,
        sandbox: saved.sandbox, approvalPolicy: saved.approvalPolicy, approvalsReviewer: saved.approvalsReviewer, networkAccess: saved.networkAccess, webSearch: saved.webSearch,
        contextWindow: saved.contextWindow, contextUsage: saved.contextUsage,
        previousThreadId: saved.previousThreadId, lastActive, queue: Promise.resolve(), tasks: new SessionTasks(), queued: 0, generation: 0 };
      this.peers.set(key, peer);
    }
    peer.target = target;
    peer.lastActive = lastActive;
    return peer;
  }

  async handleMessage(message: IncomingMessage, local = false): Promise<void> {
    if (this.closing || message.senderIsBot) return;
    if (local) return this.processMessage(message, true);
    return this.receipts.accept(message, () => this.processMessage(message, false));
  }

  private async processMessage(message: IncomingMessage, local: boolean): Promise<void> {
    const admission = local ? undefined : this.claimPairing?.(message);
    if (admission !== undefined) {
      if (admission) await this.send(message.target, admission);
      return;
    }
    const allowed = local || this.allowed(message.target, message.senderId);
    if (!local) this.observedPeers.set(`${message.target.scope}:${message.target.targetId}`, { senderId: message.senderId, lastSeen: new Date().toISOString(), allowed });
    if (this.observedPeers.size > 100) this.observedPeers.delete(this.observedPeers.keys().next().value!);
    if (!allowed) return;
    if (!local) this.rememberMessage(message);
    const original = message;
    // Keep the original QQ event in the archive. Strip only a verified leading
    // mention of this bot before interpreting commands or preparing model input.
    if (message.botMention && message.text.startsWith(message.botMention))
      message = { ...message, text: message.text.slice(message.botMention.length) };
    const answered = local ? this.broker.localText(message.target, message.text) : this.broker.text(message);
    if (message.target.scope === 'group') {
      const peer = this.peers.get(this.config.appId + ':group:' + message.target.targetId);
      const waiting = Boolean(peer?.queued && message.shouldAnswer && !answered && !qqCommands.has(message.text.trim().split(/\s+/, 1)[0]!.toLowerCase()));
      this.rememberGroupMessage(original, waiting);
      message.contextId = original.contextId;
      if (local || answered || message.shouldAnswer) this.automations.interrupt(message.target);
      else this.automations.observe(message);
    }
    if (answered || !message.shouldAnswer || message.text.trimStart().startsWith('/')) {
      const key = [this.config.appId, message.target.scope, message.target.targetId].join(':');
      this.peers.get(key)?.tasks.separate();
      if (answered) return;
    }
    if (!message.shouldAnswer) {
      if (message.target.scope === 'group' && message.attachments.length && message.contextId) {
        const entry = this.groupContext.get(message.target, message.contextId);
        if (entry) await this.prepareGroupFiles(message.target, entry, true);
      }
      return;
    }
    const peer = this.peer(message.target);
    const shortcut = !local && !message.attachments.length && !message.reference &&
      (message.target.scope === 'c2c' || this.config.requireMention || message.botMention) && reminderShortcut(message.text);
    if (shortcut) message = { ...message, text: shortcut };
    if (message.text.trim().startsWith('/')) {
      try { if (await this.command(peer, message, local)) return; }
      catch (error) {
        peer.lastError = error instanceof Error ? error.message : String(error);
        if (!(error instanceof QQDeliveryError)) await this.send(message.target, `命令失败：${peer.lastError}`).catch((failure) => { peer.lastError = String(failure); this.logger.warn(String(failure)); });
        return;
      }
    }
    if (!message.text.trim() && message.attachments.length === 0 && !message.reference) return;
    const generation = peer.generation;
    const guidance = this.guidanceFor(peer, message.senderId);
    const merge = !guidance && !local && this.config.mergeQueuedText;
    const merged = merge && peer.tasks.append(message, generation);
    if (merged) return merged;
    peer.tasks.separate();
    let prepared: PreparedMessage | undefined;
    if (guidance) {
      if (guidance.pending >= this.config.maxQueue) {
        await this.send(message.target, '待引导的消息过多，请稍后再试。');
        return;
      }
      guidance.pending++;
      try {
        const turnId = await guidance.ready;
        if (this.closing || generation !== peer.generation) return;
        const active = peer.active;
        if (turnId && active?.id === turnId && active.senderId === message.senderId && !active.desktop &&
            !active.temporaryId && active.imageGeneration && peer.threadId && !active.ending && !active.cancelled) {
          const work = (active.steerQueue || Promise.resolve()).then(() => this.steer(peer, active, message, generation));
          active.steerQueue = work.then(() => {}, () => {});
          const result = await work;
          if (result.handled) {
            if (generation === peer.generation && !this.closing) guidance.accepted++;
            return;
          }
          prepared = result.prepared;
        }
      } catch (error) {
        if (!this.closing && generation === peer.generation)
          await this.reportTaskError(peer, message.target, error, peer.active?.imageGeneration?.muteText);
        return;
      } finally { guidance.pending--; peer.lastActive = Date.now(); }
    }
    if (this.closing || generation !== peer.generation) return;
    if (peer.queued >= this.config.maxQueue) {
      await this.send(message.target, '消息队列已满，请等待当前任务完成。');
      return;
    }
    const { id, done, position, dispatch } = peer.tasks.enqueue(message, generation, merge, peer.queued > 0,
      local && !prepared && !message.attachments.length && !message.reference, async batch => {
      if (this.closing || peer.generation !== generation) return;
      const latest = batch.at(-1)!;
      if (!local && this.config.taskFeedback) peer.tasks.remind(() => this.longTaskNotice(peer, latest.target, generation));
      peer.lastError = undefined;
      const settings = this.config.imageGeneration;
      const imageGeneration: TurnImageSettings = { ...settings, mode: peer.imageMode || settings.mode,
        autoSend: autoSendGeneratedImages(settings, this.config.sendFile.sendPresentedFiles) };
      try {
        if (local && !prepared) latest.envelope = localMessagePrefix + latest.text;
        if (latest.target.scope === 'group') this.groupContext.release(latest.target, batch);
        await this.run(peer, latest, imageGeneration, batch, prepared);
      }
      catch (error) {
        peer.tasks.finishing();
        await this.reportTaskError(peer, latest.target, error, imageGeneration.muteText);
      } finally {
        peer.routePhase = undefined;
        // Attachment preparation can fail before run() starts a turn.
        if (peer.loaded && this.isNative(peer)) await this.releaseNative(peer);
      }
    });
    peer.queued++;
    if (dispatch) peer.queue = peer.queue.then(() => peer.tasks.drain(generation, () => {
      peer.queued--; peer.lastActive = Date.now();
    }));
    if (position && !local && this.config.taskFeedback)
      this.notify(message.target, '已排队，当前第 ' + position + ' 位。/bot-status 查看进度，/bot-cancel ' + id + ' 取消本项。');
    await done;
  }

  private longTaskNotice(peer: Peer, target: ReplyTarget, generation: number): void {
    if (this.closing || generation !== peer.generation || !this.config.taskFeedback) return;
    const active = peer.active;
    if (active?.ending || active?.cancelled || active?.sentFiles.size || active?.imageGeneration?.muteText) return;
    if (active?.lastInterimReply || (active && [...active.messages.values()].some(item =>
      item.writer || (item.delivered && !active.imageGeneration?.imageOnly && item.phase !== 'commentary')))) return;
    if (this.broker.list().some(entry => entry.threadId === peer.threadId)) return;
    this.notify(target, describeTask(this.taskStatus(peer)) + '。可用 /bot-status 查看进度。');
  }

  private notify(target: ReplyTarget, text: string): void {
    void this.transport.sendTaskNotice?.(target, text).catch(() => this.logger.warn('QQ 任务提醒发送失败，继续处理原任务。'));
  }

  private async reportTaskError(peer: Peer, target: ReplyTarget, error: unknown, muteText = false): Promise<void> {
    if (this.closing) return;
    peer.lastError = error instanceof Error ? error.message : String(error);
    this.logger.error(`QQ task failed: ${peer.lastError}`);
    if (!muteText && !(error instanceof QQDeliveryError)) {
      await this.send(target, `处理失败：${peer.lastError}`).catch(sendError => this.logger.error(String(sendError)));
    }
  }

  private guidanceFor(peer: Peer, senderId: string) {
    const active = peer.active;
    if (this.config.messageHandling !== 'steer' || active?.ending || active?.cancelled || active?.desktop || active?.temporaryId) return;
    return peer.tasks.guidance(senderId, peer.generation);
  }

  private async steer(peer: Peer, active: ActiveTurn, message: IncomingMessage, generation: number): Promise<{ handled: boolean; prepared?: PreparedMessage }> {
    if (this.closing || generation !== peer.generation) return { handled: true };
    if (peer.active !== active || active.ending || active.cancelled) return { handled: false };
    const prepared = await this.prepareMessage(message);
    if (this.closing || generation !== peer.generation) return { handled: true };
    if (peer.active !== active || active.ending || active.cancelled) return { handled: false, prepared };
    const inputs = [...prepared.inputs];
    const submit = await this.groupInputs(peer, message, [message], inputs, true);
    if (this.closing || generation !== peer.generation) return { handled: true };
    if (peer.active !== active || active.ending || active.cancelled) return { handled: false, prepared };
    try {
      await this.clientFor(peer).call('turn/steer', { threadId: peer.threadId!, expectedTurnId: active.id!, input: inputs }, 15000);
    } catch (error) {
      // A rejected request can be queued safely. A lost response may already have been accepted.
      if (error instanceof CodexRpcError && (error.response.code === -32601 ||
        /^(?:no active turn to steer|expected active turn id |cannot steer a )/i.test(error.response.message))) return { handled: false, prepared };
      throw error;
    }
    // Only acknowledged guidance restarts the full deadline, including during grace.
    if (peer.active === active && !active.ending && !active.cancelled && !this.closing && generation === peer.generation) {
      clearTimeout(active.graceTimer);
      active.graceTimer = undefined;
      active.timer.refresh();
    }
    if (message.target.scope === 'group') this.groupContext.release(message.target, [message]);
    submit?.();
    return { handled: true };
  }

  private rememberGroupMessage(message: IncomingMessage, waiting = false): void {
    message.contextId ||= message.senderId === 'qqbot-local-ui' ? `local:${randomUUID()}` : `qq:${message.target.msgId || randomUUID()}`;
    this.groupContext.append(message.target, { id: message.contextId, role: 'user', senderId: message.senderId,
      senderName: message.senderName || (message.senderId === 'qqbot-local-ui' ? '本机' : message.senderId),
      text: waiting && message.senderId === 'qqbot-local-ui' ? '' : message.text,
      queued: waiting || undefined, timestamp: message.sentAt || message.receivedAt || Date.now(),
      excludeDiscussion: message.reference || message.botMention || message.shouldAnswer ? true : undefined,
      files: message.attachments.map((attachment) => ({ name: attachment.filename || attachment.content_type || '附件', contentType: attachment.content_type })) });
  }

  private rememberMessage(message: IncomingMessage, files?: ReferenceFile[]): void {
    if (message.senderId === 'qqbot-local-ui') return;
    this.references.remember(message.target, [message.messageIndex, message.target.msgId], {
      key: '', text: message.text, senderId: message.senderId, senderName: message.senderName,
      timestamp: message.sentAt || message.receivedAt || Date.now(), attachments: message.attachments,
      files, references: message.reference ? [message.reference] : undefined,
    });
  }

  private async questionReplyContext(message: IncomingMessage): Promise<string> {
    const { context } = await this.referenceInputs(message.target, {
      key: message.target.msgId || message.messageIndex || '', attachments: message.attachments,
      references: message.reference ? [message.reference] : undefined,
    }, []);
    const { files, attachments, references, unavailable, note } = context;
    if (message.target.scope === 'group' && message.contextId) {
      const missing = unavailable.map((item: { name: string; reason: string }) => ({ name: item.name, unavailable: item.reason }));
      this.groupContext.attach(message.target, message.contextId, [...files, ...missing]);
    }
    return '[QQ Bot 作答中的附件与引用]\n' + JSON.stringify({ files, attachments, references, unavailable, note });
  }

  private rememberSent(target: ReplyTarget, receipt: unknown, text: string, files?: ReferenceFile[]): void {
    try { this.references.sent(target, receipt, text, files); }
    catch (error) { this.logger.warn(`引用索引保存失败：${error instanceof Error ? error.message : error}`); }
  }

  private prepareGroupFiles(target: ReplyTarget, entry: GroupContextEntry, fresh = false): Promise<void> {
    if (!this.config.media.enabled || !entry.files?.length || (!fresh && entry.files.every(file => file.unavailable))) return Promise.resolve();
    const key = `${this.storage.paths(target).directory}\0${entry.id}`;
    const pending = this.attachmentJobs.get(key); if (pending) return pending;
    const update = (files: GroupContextEntry['files']) => {
      // An explicit search can refer to an archive row outside the hot cache.
      this.groupContext.attach(target, entry.id, files);
      entry.files = files;
    };
    const work = Promise.resolve().then(async () => {
      const original = entry.files || [];
      if (original.every(file => file.path || (!fresh && file.unavailable))) {
        let readable = true;
        for (const file of original) if (file.path) {
          try {
            const path = await this.media.allowedFile(file.path, [this.storage.paths(target).directory]);
            this.storage.assertFile(target, path);
          } catch { readable = false; break; }
        }
        if (readable) return;
      }
      const result = await this.referenceInputs(target, {
        key: entry.id.startsWith('qq:') ? entry.id.slice(3) : '',
        files: original.filter(file => file.path).map(file => ({
          path: file.path!, name: file.name, contentType: file.contentType || this.sentFile(file.path!).contentType,
        })),
      }, []);
      const restored = result.context.files as NonNullable<GroupContextEntry['files']>;
      const missing = restored.length >= original.length ? [] : original.filter(file => !restored.some(item => item.name === file.name)).map(file => ({
        name: file.name, contentType: file.contentType,
        unavailable: result.context.unavailable.find((item: any) => item.name === file.name)?.reason || result.context.note || '没有可读取的本地文件或有效下载地址。',
      }));
      update([...restored, ...missing]);
    }).catch(error => {
      const reason = error instanceof Error ? error.message : String(error);
      update(entry.files!.map(file => ({ name: file.name, contentType: file.contentType, unavailable: reason })));
      this.logger.warn(`群聊附件缓存失败：${reason}`);
    }).finally(() => { this.attachmentJobs.delete(key); });
    this.attachmentJobs.set(key, work);
    return work;
  }

  private sentFile(path: string, name = basename(path)): ReferenceFile {
    return { path, name, contentType: /\.(png|jpe?g|gif|webp|bmp)$/i.test(path) ? 'image/*' : 'file' };
  }

  private async referenceInputs(target: ReplyTarget, reference: MessageReference, available: ReferenceFile[], seen = new Set<string>()): Promise<{ context: any; inputs: CodexInput[] }> {
    if (reference.key && seen.has(reference.key)) return { context: { key: reference.key, note: '循环引用已停止' }, inputs: [] };
    const visited = new Set(seen); if (reference.key) visited.add(reference.key);
    const resolved = await this.references.resolve(target, reference);
    const inputs: CodexInput[] = [], files: ReferenceFile[] = [], unavailable: Array<{ name: string; reason: string }> = [];
    const addFile = (file: ReferenceFile) => {
      if (!files.some(item => item.path === file.path)) files.push(file);
      if (file.contentType.startsWith('image/') && this.config.vision.enabled && !this.config.vision.provider && !this.config.vision.model) inputs.push({ type: 'localImage', path: file.path });
    };
    if (this.config.media.enabled) {
      for (const file of resolved.files || []) {
        const current = file.url ? available.find(item => item.url === file.url) : undefined;
        if (current) { addFile(current); continue; }
        try {
          const path = await this.media.allowedFile(file.path, [this.storage.paths(target).directory]);
          this.storage.assertFile(target, path); addFile({ ...file, path });
        }
        catch (error) { if (!resolved.attachments?.some(item => item.filename === file.name)) unavailable.push({ name: file.name, reason: error instanceof Error ? error.message : String(error) }); }
      }
      for (const attachment of resolved.attachments || []) {
        const cached = files.find(file => file.url === attachment.url || (file.name === attachment.filename && file.contentType === attachment.content_type))
          || available.find(file => file.url && file.url === attachment.url);
        if (cached) { addFile(cached); continue; }
        if (!attachment.url) {
          unavailable.push({ name: attachment.filename || '附件', reason: 'QQ 未提供附件下载地址。' });
          continue;
        }
        try {
          const downloaded = await this.media.inputs([attachment], this.storage.paths(target).attachments, (path, item) => {
            const file = { path, name: item.filename || basename(path), contentType: item.content_type || 'file', url: item.url };
            addFile(file); available.push(file);
          });
          inputs.push(...downloaded.filter(input => input.type === 'localImage'));
        } catch (error) { unavailable.push({ name: attachment.filename || '附件', reason: error instanceof Error ? error.message : String(error) }); }
      }
    }
    if (resolved.source !== 'missing') this.references.remember(target, resolved.keys || [reference.key], { ...resolved, files: this.config.media.enabled ? files : resolved.files });
    const children = [];
    for (const item of resolved.references || []) children.push(await this.referenceInputs(target, item, available, visited));
    inputs.push(...children.flatMap(item => item.inputs));
    return { context: { key: reference.key, source: resolved.source, senderId: resolved.senderId, senderName: resolved.senderName,
      isBot: resolved.isBot, timestamp: resolved.timestamp, text: resolved.text,
      files: files.map(({ path, name, contentType }) => ({ path, name, contentType })),
      attachments: [...(resolved.attachments || []).map(item => ({ name: item.filename, contentType: item.content_type, transcript: item.asr_refer_text })),
        ...(resolved.files || []).filter(file => !resolved.attachments?.some(item => item.filename === file.name)).map(file => ({ name: file.name, contentType: file.contentType }))],
      references: children.map(item => item.context), unavailable,
      ...(resolved.source === 'missing' ? { note: 'QQ 未推送被引用消息的内容，当前会话存档中也没有该消息；不要猜测引用内容。' } : {}),
      ...(!this.config.media.enabled && (resolved.attachments?.length || resolved.files?.length) ? { note: '附件接收已关闭，仅提供附件名称与转录。' } : {}) }, inputs };
  }

  private rememberGroupReply(peer: Peer, id: string, text: string): void {
    text = assistantText(text, 'qq');
    if (peer.contextOperation?.kind === 'reset' && peer.contextOperation.status === 'running') return;
    if (peer.target.scope === 'group' && text) this.groupContext.append(peer.target, {
      id: `native:${peer.threadId}:${id}`, role: 'assistant', senderId: 'qqbot', senderName: 'QQ Bot', text, timestamp: Date.now(),
    }, true);
  }

  submitLocal(scope: 'c2c' | 'group', peerId: string, text: string) {
    const peer = this.peers.get(`${this.config.appId}:${scope}:${peerId}`);
    if (!peer) throw new Error('会话不存在，请先从 QQ 发送消息。');
    const pending = this.broker.list().filter((entry) => entry.target.scope === scope && entry.target.targetId === peerId);
    if (pending.length && !/^\/(stop|new|reset|clear)\b/i.test(text)) {
      if (this.broker.localText(peer.target, text)) return;
      throw new Error('请先回答此会话正在等待的问题或操作确认。');
    }
    const guidance = this.guidanceFor(peer, 'qqbot-local-ui');
    if (!/^\/(stop|new|reset|clear)\b/i.test(text)) {
      if (guidance && guidance.pending >= this.config.maxQueue) throw new Error('待引导的消息过多，请稍后再试。');
      if (!guidance && peer.queued >= this.config.maxQueue) throw new Error('消息队列已满，请等待当前任务完成。');
    }
    const waiting = Boolean(peer.queued);
    void this.handleMessage({ target: { ...peer.target, replyUserId: undefined }, senderId: 'qqbot-local-ui', text,
      envelope: localMessagePrefix + text, attachments: [], shouldAnswer: true }, true)
      .catch((error) => this.logger.error(`本机会话请求失败：${error instanceof Error ? error.message : error}`));
    return waiting;
  }

  liveConversation(scope: 'c2c' | 'group', peerId: string) {
    const peer = this.peers.get(`${this.config.appId}:${scope}:${peerId}`);
    const active = peer?.active;
    const input = active?.inputText ? userMessage(`live-user-${active.id || 'pending'}`, [{ type: 'text', text: active.inputText }]) : undefined;
    const messages: ConversationMessage[] = active ? [...active.messages].map(([id, item]) => ({ id, role: 'assistant' as const, text: item.text, phase: item.phase, order: active.activity.itemOrder.get(id),
      replyToId: input?.scope === 'group' ? input.authorId : undefined, replyToName: input?.scope === 'group' ? input.authorName : undefined })).filter((item) => item.text) : [];
    return { native: peer ? this.isNative(peer) : false, threadId: peer?.threadId, turnId: active?.id, messages,
      activities: active ? [...active.activity.activities.values()].map((item) => ({ ...item, turnId: active.id })) : [],
      input,
      pending: this.broker.list().filter((entry) => entry.target.scope === scope && entry.target.targetId === peerId) };
  }

  handleInteraction(event: IncomingInteraction): boolean {
    return this.allowed(event.target, event.senderId) && this.broker.interaction(event);
  }

  async groupMembers(target: ReplyTarget, cursor?: string): Promise<GroupMemberPage> {
    if (target.scope !== 'group' || !this.peers.has(`${this.config.appId}:group:${target.targetId}`)) {
      throw new Error('请先选择已有的 QQ 群聊。');
    }
    if (this.transport.groupMembers) {
      try { return { ...await this.transport.groupMembers(target.targetId, cursor), source: 'qq' }; }
      catch { /* QQ restricts the group roster API. The group archive still provides known senders. */ }
    }
    return { members: await this.groupContext.members(target), source: 'history' };
  }

  async send(target: ReplyTarget, text: string, selection: DirectMentions = {}): Promise<void> {
    text = assistantText(text, 'qq');
    const mentions = selection.everyone ? '<qqbot-at-everyone />' : (selection.memberIds || []).map(groupMention).join(' ');
    if (!text.trim() && !mentions) return;
    const limit = mentions ? Math.max(100, this.config.textChunkLimit - mentions.length - 1) : this.config.textChunkLimit;
    let offset = 0;
    for (const [index, chunk] of chunkMarkdownText(text.trim() ? text : '', limit).entries()) {
      const content = index === 0 && mentions ? (chunk ? `${mentions}\n${chunk}` : mentions) : chunk;
      const start = text.indexOf(chunk, offset);
      let receipt: unknown;
      try { receipt = await this.transport.sendMarkdown(target, content); }
      catch (error) {
        throw new QQDeliveryError(`QQ 消息发送失败：${error instanceof Error ? error.message : String(error)}`,
          index > 0 ? text.slice(start) : undefined);
      }
      offset = start + chunk.length;
      try { this.rememberSent(target, receipt, content); }
      catch (error) { this.logger.warn(`已发送的 QQ 消息归档失败：${error instanceof Error ? error.message : String(error)}`); }
    }
  }

  async sendFile(target: ReplyTarget, path: string, sendAs: FileSendMode = 'auto'): Promise<unknown> {
    sendAs = fileSendModeSchema.parse(sendAs);
    const actual = await this.filePath(target, path);
    const name = fileDeliveryName(path, actual);
    const receipt = await this.transport.sendFile(target, actual, name, sendAs);
    this.rememberSent(target, receipt, '', [this.sentFile(actual, name)]);
    return receipt;
  }

  private async filePath(target: ReplyTarget, path: string, imports = new Map<string, Promise<string>>()): Promise<string> {
    const peer = this.peers.get(`${this.config.appId}:${target.scope}:${target.targetId}`);
    const importExternal = effectivePermissions(this.config, peer || {}, target.scope, target.targetId).sandbox === 'danger-full-access'
      ? (source: string) => {
        if (!imports.has(source)) imports.set(source, this.storage.importFile(target, source, peer?.threadId).catch(error => { imports.delete(source); throw error; }));
        return imports.get(source)!;
      } : undefined;
    const actual = await this.media.allowedFile(path, this.workspaceRoots(target), importExternal);
    if (this.config.sendFile.restrictPaths) this.storage.assertFile(target, actual);
    return actual;
  }

  private workspaceRoots(target: ReplyTarget): string[] {
    const peer = this.peers.get(`${this.config.appId}:${target.scope}:${target.targetId}`);
    const presetId = peer?.threadId ? peer.activePreset : peer?.preset || this.config.preset;
    const cwd = this.config.presets[presetId || '']?.cwd;
    const roots = peer?.cwd ? [peer.cwd] : cwd ? [cwd] : [];
    const generated = peer?.threadId ? this.clientFor(peer).generatedImageDirectory(peer.threadId) : undefined;
    if (generated) roots.push(generated);
    roots.push(this.storage.paths(target).directory);
    return roots;
  }

  private isNative(peer: Peer, id = peer.threadId): boolean {
    return Boolean(id && peer.nativeThreadIds.includes(id));
  }

  private clientFor(peer: Peer, id = peer.threadId): CodexClient {
    return this.isNative(peer, id) ? this.client.desktop() : this.client;
  }

  private async organizeNative(peer: Peer): Promise<void> {
    if (!peer.sidebarPending || !peer.threadId || !this.isNative(peer)) return;
    const { threadId, name } = peer;
    try {
      await this.native.organize(this.clientFor(peer), threadId, peer.target, name);
      if (threadId !== peer.threadId || name !== peer.name) return;
      peer.sidebarPending = undefined; peer.sidebarError = undefined;
      this.save(peer);
    } catch (error) {
      // A sidebar failure must never replay a task, create a second thread or hide the response.
      peer.sidebarError = `Codex 侧栏同步待重试：${error instanceof Error ? error.message : error}`;
      this.logger.warn(peer.sidebarError);
    }
  }

  private async releaseNative(peer: Peer): Promise<void> {
    if (!peer.threadId || !this.isNative(peer)) return;
    peer.loaded = false;
    try { await this.clientFor(peer).call('thread/unsubscribe', { threadId: peer.threadId }); }
    catch (error) { this.logger.warn(`释放桌面会话失败：${error instanceof Error ? error.message : error}`); }
  }

  private save(peer: Peer): void {
    if (!this.isNative(peer)) { peer.sidebarPending = undefined; peer.sidebarError = undefined; }
    this.sessions.set(peer.key, { name: peer.name,
      nativeThreadIds: peer.nativeThreadIds.length ? peer.nativeThreadIds : undefined, sidebarPending: peer.sidebarPending, threadId: peer.threadId, model: peer.model, modelProvider: peer.modelProvider,
      effort: peer.effort, preset: peer.preset, activePreset: peer.activePreset, activePrompt: peer.activePrompt, cwd: peer.cwd, prompt: peer.prompt, imageMode: peer.imageMode,
      sandbox: peer.sandbox, approvalPolicy: peer.approvalPolicy, approvalsReviewer: peer.approvalsReviewer, networkAccess: peer.networkAccess, webSearch: peer.webSearch,
      contextWindow: peer.contextWindow, contextUsage: peer.contextUsage,
      promptPolicyVersion: peer.promptPolicyVersion, previousThreadId: peer.previousThreadId });
    this.storage.saveSession(peer.target, peer.name, peer.threadId, peer.previousThreadId);
  }

  private async load(peer: Peer, imageMode = peer.imageMode || this.config.imageGeneration.mode): Promise<void> {
    if (peer.loaded && peer.loadedImageMode === imageMode && !this.isNative(peer)) return;
    const revision = this.settingsRevision;
    await this.client.start();
    this.storage.saveSession(peer.target, peer.name, peer.threadId, peer.previousThreadId);
    if (!peer.preset && peer.threadId && (peer.activePreset || '') !== this.config.preset) {
      peer.previousThreadId = peer.threadId; peer.threadId = undefined;
    }
    const presetId = peer.threadId ? peer.activePreset || '' : peer.preset || this.config.preset;
    const preset = this.config.presets[presetId];
    if (presetId && !preset) throw new Error(`预设不存在：${presetId}，请切换预设或 /preset reset 后 /new。`);
    const prompt = conversationPrompt(this.config, peer.target.scope, peer, preset);
    // Resume keeps a thread's original developer instructions. A changed role needs
    // a new thread, as does legacy context containing personal instructions.
    if (peer.threadId && (peer.promptPolicyVersion !== promptPolicyVersion || peer.activePrompt !== prompt)) {
      if (peer.pendingSync) throw new Error('请先等待受限聊天同步完成，再切换会话。');
      peer.previousThreadId = peer.threadId;
      peer.threadId = undefined;
    }
    const native = peer.threadId ? this.isNative(peer) : this.config.nativeConversations;
    const client = native ? this.client.desktop() : this.client;
    if (native) {
      await client.start();
      if (peer.threadId) await this.native.checkIdle(client, peer.threadId);
      if (!peer.sidebarPending) peer.sidebarError = undefined;
    }
    const selectedModel = peer.model || preset?.model || this.config.model;
    const selectedProvider = peer.modelProvider || preset?.modelProvider || this.config.modelProvider;
    const permissions = this.permissions(peer);
    const contextWindow = peer.contextWindow ?? this.config.contextWindow;
    const restricted = this.restricted(peer);
    const restrictions = restricted ? client.chatRestrictions() : {};
    const imageFeatures = imageMode === 'api' || peer.imageMode === 'codex' ? { 'features.image_generation': imageMode === 'codex' } : {};
    const project = native && !peer.threadId ? await this.native.prepare(client) : undefined;
    const params = { cwd: peer.cwd || preset?.cwd || project?.projectPath || (native && peer.desktopState?.assigned ? this.native.projectPath : this.config.cwd), ...(selectedModel ? { model: selectedModel } : {}),
      ...(selectedProvider ? { modelProvider: selectedProvider } : {}),
      approvalPolicy: permissions.approvalPolicy, sandbox: permissions.sandbox,
      config: { ...preset?.config, ...imageFeatures,
        ...(contextWindow > 0 ? { model_context_window: contextWindow } : {}), approvals_reviewer: permissions.approvalsReviewer, web_search: permissions.webSearch, 'sandbox_workspace_write.network_access': permissions.networkAccess, 'sandbox_workspace_write.writable_roots': [
        ...(Array.isArray(preset?.config?.['sandbox_workspace_write.writable_roots']) ? preset.config['sandbox_workspace_write.writable_roots'] as string[] : []),
        this.storage.paths(peer.target).files,
      ], ...restrictions }, developerInstructions: prompt };
    const tools = dynamicTools.filter((tool) => restricted ? tool.name === 'qqbot_ask_question' :
      tool.name !== 'qqbot_describe_image' || this.config.vision.enabled);
    // A subscribed, loaded thread treats resume as a rejoin and ignores overrides.
    // Release this idle peer's subscription so Codex can reload its configuration.
    if (peer.threadId) {
      if (!native || peer.loaded) await client.call('thread/unsubscribe', { threadId: peer.threadId });
      if (!native && await client.refreshThreadTools(peer.threadId, tools, { restricted })) this.logger.info('QQ 会话工具定义与索引已更新，原上下文已保留。');
      peer.pendingToolIndex = undefined;
    }
    const result = peer.threadId
      ? await client.call('thread/resume', { threadId: peer.threadId, excludeTurns: true, ...params })
      : await client.call('thread/start', { ...params, dynamicTools: tools,
        ...(project ? { historyMode: 'paginated', serviceName: 'QQ Bot', projectId: project.projectId } : {}) });
    if (!peer.threadId) {
      // thread/start installs the usable catalog immediately, but persistence is deferred.
      // Populate its derived index after the first turn, without delaying the initial reply.
      peer.pendingToolIndex = native ? undefined : tools;
      peer.activePreset = presetId;
      if (!restricted && preset?.skills.length) {
        const available = await client.call('skills/list', { cwds: [params.cwd] });
        const skills = available.data?.flatMap((item: any) => item.skills || []) || [];
        peer.preparedSkills = preset.skills.map((name) => {
          const skill = skills.find((item: any) => item.name === name && item.enabled !== false);
          if (!skill) throw new Error(`预设中的技能不可用：${name}`);
          return { type: 'skill', name, path: skill.path };
        });
      }
    }
    if (peer.threadId && peer.threadId !== result.thread.id) peer.previousThreadId = peer.threadId;
    if (peer.contextUsage?.threadId !== result.thread.id) peer.contextUsage = undefined;
    if (native && result.thread.id !== peer.threadId) {
      peer.nativeThreadIds.push(result.thread.id);
      peer.sidebarPending = true;
    }
    peer.threadId = result.thread.id;
    peer.promptPolicyVersion = promptPolicyVersion;
    peer.activePrompt = prompt;
    peer.loaded = revision === this.settingsRevision;
    peer.loadedImageMode = imageMode;
    this.save(peer);
    await this.storage.prepareImages(peer.target, peer.threadId!, client.generatedImageDirectory(peer.threadId!)!);
    if (peer.target.scope === 'group') this.groupContext.bind(peer.target, peer.threadId!);
  }

  private async prepareMessage(message: IncomingMessage, batch?: IncomingMessage[]): Promise<PreparedMessage> {
    if (message.target.scope === 'group') this.rememberGroupMessage(message);
    let inputText = message.envelope || message.text || (message.reference ? '请查看引用消息。' : '请查看附件。');
    if (batch && batch.length > 1) inputText = batch.map(part => part.text).join('\n');
    if (message.reference && message.envelope && !message.text.trim() && !message.attachments.length) inputText += '\n\n<message>\n请查看引用消息。\n</message>';
    if (message.target.scope === 'group' && message.senderId !== 'qqbot-local-ui') {
      inputText = `${qqMessagePrefix}${JSON.stringify({ scope: 'group', senderId: message.senderId, senderName: message.senderName || message.senderId })}\n${inputText}`;
    }
    const paths = this.storage.paths(message.target);
    const files: ReferenceFile[] = [];
    const receivedFiles = await this.media.inputs(message.attachments, paths.attachments, (path, attachment) => files.push({
      path, name: attachment.filename || basename(path), contentType: attachment.content_type || 'file', url: attachment.url,
    }));
    this.rememberMessage(message, files);
    const inputs: CodexInput[] = [{ type: 'text', text: inputText }, ...receivedFiles];
    if (message.reference) {
      const quoted = await this.referenceInputs(message.target, message.reference, [...files]);
      inputs.push({ type: 'text', text: referenceMessagePrefix + JSON.stringify({ reference: quoted.context, archivePath: this.references.path(message.target) }) }, ...quoted.inputs);
      const images = new Set<string>();
      for (let index = inputs.length - 1; index >= 0; index--) {
        const input = inputs[index]!;
        if (input.type !== 'localImage') continue;
        if (images.has(input.path)) inputs.splice(index, 1); else images.add(input.path);
      }
    }
    if (message.target.scope === 'group') {
      this.groupContext.attach(message.target, message.contextId!, [...new Map(files.map(file => [file.path, file])).values()]);
    }
    return { inputText, inputs };
  }

  private async groupInputs(peer: Peer, message: IncomingMessage, batch: IncomingMessage[], inputs: CodexInput[], steering = false) {
    if (message.target.scope !== 'group') return;
    const target = message.target, threadId = peer.threadId!, generation = peer.generation;
    const ids = batch.map(m => m.contextId!);
    const omit = new Set(ids);
    if (message.reference?.key) omit.add('qq:' + message.reference.key);
    const query = batch.map(m => m.text).join('\n');
    const { entries, attachment, includeImage } = await this.groupContext.select(target, message.contextId!, omit,
      query, this.config.historyLimit, this.config.media.enabled && !message.reference && !message.attachments.length);
    if (attachment) {
      await this.prepareGroupFiles(target, attachment);
      if (includeImage && this.config.vision.enabled && !this.config.vision.provider && !this.config.vision.model) {
        const images = this.groupContext.imageInputs(target);
        for (const file of attachment.files || []) if (file.path && !file.unavailable &&
          (file.contentType || this.sentFile(file.path).contentType).startsWith('image/') && !images.has(file.path)) {
          inputs.push({ type: 'localImage', path: file.path });
          images.add(file.path);
        }
      }
    }
    const required = inputs.reduce((total, part) => total + (part.type === 'text' ? part.text.length : part.path.length) + 30, 0);
    // Steering continues an active question. Do not pull other queued senders
    // into that turn or mark their messages as submitted ahead of their queue.
    const background = steering ? entries.filter(row => row === attachment) : entries;
    const messages = fitGroupHistory(background, attachment, Math.min(groupHistoryBudget(peer.contextUsage), 30500 - required));
    if (!steering || messages.length) inputs.splice(steering ? inputs.length : 0, 0, { type: 'text', text: groupContextPrefix + JSON.stringify({
      currentMessageId: message.contextId, messages,
      ...(attachment && { fileNote: '仅在问题涉及附件时查看 files.path 原件。unavailable 表示不可用。' }),
      ...(messages.length && { archivePath: this.groupContext.archivePath(target),
        archiveNote: '按需查找本群原文，同 id 取最后一条。仅明确要求旧存档时可读取 reset 前记录。' }),
    }) });
    // Keep this acknowledgement tied to the original thread. A rejected submission,
    // transient read-only chat or unrelated desktop turn must not advance it.
    const paths = inputs.flatMap(input => input.type === 'localImage' ? [input.path] : []);
    return () => {
      if (peer.generation !== generation || peer.threadId !== threadId) return;
      try { this.groupContext.submitted(target, threadId, [...messages.map(m => m.id), ...ids], paths); }
      catch (error) { this.logger.warn('群聊同步记录保存失败：' + (error instanceof Error ? error.message : String(error))); }
    };
  }

  private replyLog(peer: Peer) {
    return new NativeReplies(this.storage.paths(peer.target).directory, peer.threadId!);
  }

  private async flushReplies(peer: Peer) {
    // Resume the original provider and thread without applying a new preset. A
    // later settings change must not fork a pending exchange into another chat.
    const client = this.clientFor(peer), threadId = peer.threadId!;
    await client.start();
    await this.native.checkIdle(client, threadId);
    const result = await client.call('thread/resume', { threadId, excludeTurns: true, sandbox: 'read-only',
      approvalPolicy: 'never', config: { ...client.chatRestrictions(), web_search: 'disabled' } });
    if (result.thread.id !== threadId) throw new Error('待同步消息的目标会话已变化。');
    try { await this.replyLog(peer).sync(client); }
    finally { await this.releaseNative(peer); }
    peer.pendingSync = false; peer.syncError = undefined;
    clearTimeout(peer.syncTimer);
    peer.syncTimer = undefined;
  }

  private scheduleSync(peer: Peer) {
    peer.pendingSync = true;
    if (this.closing || peer.syncTimer) return;
    const threadId = peer.threadId;
    peer.syncTimer = setTimeout(() => {
      peer.syncTimer = undefined;
      if (this.closing || !peer.pendingSync || threadId !== peer.threadId) return;
      if (peer.active || peer.queued) { this.scheduleSync(peer); return; }
      peer.queued++;
      peer.queue = peer.queue.then(async () => {
        if (this.closing || threadId !== peer.threadId) return;
        try {
          await this.flushReplies(peer);
        } catch (error) {
          if (error instanceof DesktopWriterBusy || error instanceof DesktopTurnBusy) this.scheduleSync(peer);
          else {
            peer.syncError = '待同步的 QQ 回复已在本机保留。' + (error instanceof Error ? error.message : String(error));
            this.logger.warn(peer.syncError);
          }
        } finally { if (peer.loaded) await this.releaseNative(peer); }
      }).finally(() => { peer.queued--; });
    }, 12000).unref();
  }

  private async acquireWriter(peer: Peer, target: ReplyTarget, mode: TurnImageSettings['mode']) {
    const generation = peer.generation;
    const started = Date.now();
    let notified = false;
    for (;;) {
      try {
        if (peer.pendingSync && this.isNative(peer)) await this.flushReplies(peer);
        await this.load(peer, mode);
        return;
      } catch (error) {
        if (!(error instanceof DesktopWriterBusy || error instanceof DesktopTurnBusy) || !peer.threadId || !this.isNative(peer)) throw error;
        if (this.closing || generation !== peer.generation) return;
        if (error instanceof DesktopWriterBusy && this.restricted(peer)) return 'temporary' as const;
        // The desktop can only accept plain text with its own permissions. Never route a
        // restricted user through a more privileged desktop turn.
        if (error instanceof DesktopWriterBusy && !peer.pendingSync && this.config.desktopControl && this.permissions(peer).sandbox === 'danger-full-access') {
          const writer = await this.sidebar.writer(peer.threadId);
          if (writer) return writer;
        }
        if (error instanceof DesktopWriterBusy && this.config.access.isolateRoles) return 'temporary' as const;
        const attached = this.sidebar.connect();
        if (!attached && (!this.config.nativeConversations || (error instanceof DesktopWriterBusy && Date.now() - started > 2500))) throw error;
        attached?.close();
        if (Date.now() - started > this.config.processingTimeoutMs) throw new Error('桌面任务等待超时，本次消息尚未提交。');
        peer.routePhase = error instanceof DesktopTurnBusy ? '等待桌面任务完成' : '等待桌面释放会话';
        if (!notified && this.config.taskFeedback && Date.now() - started > 1000) {
          notified = true;
          this.notify(target, peer.routePhase + '，已排队，空闲后会自动继续。');
        }
        peer.waiting = new AbortController();
        try { await delay(1200, undefined, { signal: peer.waiting.signal }); }
        catch (cause) { if (!peer.waiting.signal.aborted) throw cause; return; }
        finally { peer.waiting = undefined; peer.routePhase = undefined; }
      }
    }
  }

  private async run(peer: Peer, message: IncomingMessage, imageGeneration: TurnImageSettings, batch: IncomingMessage[], prepared?: PreparedMessage): Promise<void> {
    const generation = peer.generation;
    const writer = await this.acquireWriter(peer, message.target, imageGeneration.mode);
    try {
      if (!this.closing && generation === peer.generation)
        await this.executeTurn(peer, message, imageGeneration, batch, prepared, writer);
    } finally { if (writer && writer !== 'temporary') writer.app.close(); }
  }

  private async executeTurn(peer: Peer, message: IncomingMessage, imageGeneration: TurnImageSettings, batch: IncomingMessage[],
    prepared: PreparedMessage | undefined, writer: Awaited<ReturnType<DesktopSidebar['writer']>> | 'temporary'): Promise<void> {
    const generation = peer.generation;
    if (this.closing || generation !== peer.generation) return;
    const { inputText, inputs: incoming } = prepared || await this.prepareMessage(message, batch);
    const inputs = [...incoming];
    const output = this.storage.files(peer.target, peer.threadId!);
    const quote = inputs.findIndex(input => input.type === 'text' && input.text.startsWith(referenceMessagePrefix));
    const hint = this.restricted(peer) || writer === 'temporary' ? { type: 'text' as const, text: '[QQ Bot 本轮文件目录]\n本轮仅允许对话和理解收到的图片，不可操作电脑、发送文件或代为审批。' }
      : turnHints(output, imageGeneration, this.config.media.maxMB,
        !message.reference && !message.attachments.length && batch.length === 1 ? message.text : '', !!writer);
    inputs.splice(quote < 0 ? inputs.length : quote, 0, ...(peer.preparedSkills || []), hint);
    if (this.closing || generation !== peer.generation) return;
    const submitted = await this.groupInputs(peer, message, batch, inputs);
    if (this.closing || generation !== peer.generation) return;
    const preset = this.config.presets[peer.activePreset || ''];
    const model = peer.model || preset?.model || this.config.model;
    const effort = peer.effort || preset?.effort || this.config.effort;
    let done!: () => void;
    let fail!: (error: Error) => void;
    const completed = new Promise<void>((resolve, reject) => { done = resolve; fail = reject; });
    // Register before turn/start: short turns can emit completion before the RPC response.
    const expire = () => {
      fail(new Error('任务处理超时，已请求中止。'));
      void this.interrupt(peer, '任务超时').catch((error) => this.logger.warn(String(error)));
    };
    const timeout = this.config.processingTimeoutMs;
    const active: ActiveTurn = { senderId: message.senderId, target: message.target, inputText, imageGeneration, done, fail,
      chain: Promise.resolve(), messages: new Map(), activity: new TurnActivity(() => this.markImageReply(active)), sentFiles: new Set(), abort: new AbortController(),
      timer: setTimeout(() => {
        // peer.queued includes the current job. Neither retries nor token deltas count as progress.
        const grace = Math.min(600000, Math.floor(timeout / 3));
        if (!this.config.longTaskGrace || active.graceUsed || active.ending || active.cancelled || this.closing ||
            peer.queued !== 1 || !active.lastToolSuccess || Date.now() - active.lastToolSuccess > grace / 2 ||
            this.broker.list().some(p => p.threadId === peer.threadId)) return expire();
        active.graceUsed = true;
        active.graceTimer = setTimeout(expire, grace);
        this.logger.info('QQ 长任务近期有工具执行成功，延时 ' + grace + ' ms，仅延时一次。');
      }, timeout),
    };
    active.desktop = !!writer && writer !== 'temporary';
    peer.active = active;
    const previousUsage = peer.contextUsage;
    let sidebarSync: Promise<void> | undefined;
    // The completion can reject while turn/start is still pending.
    void completed.catch(() => {});
    try {
      if (writer === 'temporary') {
        const client = this.clientFor(peer);
        const prior = await this.replyLog(peer).context(client);
        const modelProvider = peer.modelProvider || preset?.modelProvider || this.config.modelProvider;
        const result = await client.call('thread/start', { ephemeral: true, cwd: this.storage.paths(peer.target).directory,
          sandbox: 'read-only', approvalPolicy: 'never', config: { ...client.chatRestrictions(), web_search: 'disabled' },
          developerInstructions: conversationPrompt(this.config, message.target.scope, peer, preset),
          ...(model ? { model } : {}), ...(modelProvider ? { modelProvider } : {}) });
        active.temporaryId = result.thread.id;
        if (active.cancelled || this.closing) return;
        inputs.unshift({ type: 'text', text: prior });
        peer.routePhase = '受限聊天 · 桌面占用中';
      } else if (writer) {
        const relay = relayDesktopTurn(writer.app, writer.caller, this.clientFor(peer), peer.threadId!, inputs,
          active.abort.signal, event => {
            if (peer.active !== active || this.closing || active.abort.signal.aborted) return;
            if (event.method === 'turn/started') { submitted?.(); peer.preparedSkills = undefined; }
            this.notification(event, true);
          }, phase => { peer.routePhase = phase; }, { model, effort });
        await Promise.race([relay, completed]);
        await completed;
        await active.chain;
        return;
      }
      const result = await this.clientFor(peer).call('turn/start', { threadId: active.temporaryId || peer.threadId!, input: inputs, summary: 'auto',
        ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
      peer.preparedSkills = undefined;
      active.id = result.turn.id;
      if (!active.temporaryId) peer.tasks.turnStarted(result.turn.id);
      // The first turn makes the thread durable. Show it during long jobs without delaying delivery.
      if (peer.sidebarPending) sidebarSync = this.organizeNative(peer);
      if (!active.temporaryId) submitted?.();
      if (active.cancelled && !active.interruptSent) await this.interrupt(peer);
      await completed;
      await active.chain;
      if (active.temporaryId && !active.cancelled) {
        const answer = [...active.messages.values()].filter(m => m.phase !== 'commentary').map(m => m.text).join('\n');
        if (answer) {
          this.replyLog(peer).save(inputText, answer);
          this.scheduleSync(peer);
        }
      }
    } finally {
      active.ending = true;
      peer.tasks.finishing();
      clearTimeout(active.timer);
      clearTimeout(active.graceTimer);
      const operation = peer.contextOperation;
      if (operation?.automatic && operation.status === 'running' && operation.turnId === active.id) {
        operation.status = active.cancelled ? 'cancelled' : 'failed'; operation.finishedAt = Date.now();
        operation.message = active.cancelled ? 'Codex 自动压缩已中止。' : 'Codex 自动压缩未完成，可继续聊天或重试。';
      }
      for (const item of active.messages.values()) if (!item.delivered) item.writer?.abort();
      this.broker.cancelThread(peer.threadId!);
      active.abort.abort();
      await active.steerQueue;
      // The desktop can take over as soon as the turn ends, even if its sidebar is still refreshing.
      if (!writer) await this.releaseNative(peer);
      if (active.temporaryId) await this.clientFor(peer).releaseTemporary(active.temporaryId).catch(error => this.logger.warn(String(error)));
      await sidebarSync;
      if (active.desktop && active.id && generation === peer.generation) {
        await this.refreshUsage(peer, previousUsage === peer.contextUsage && !active.cancelled)
          .catch(error => this.logger.warn('桌面用量同步失败：' + String(error)));
      }
      peer.active = undefined;
      if (peer.sidebarPending && !peer.sidebarError) await this.organizeNative(peer);
      await this.storage.archive(this.clientFor(peer), peer.target, peer.threadId!).catch((error) => this.logger.warn(`会话归档：${error instanceof Error ? error.message : error}`));
      if (peer.pendingToolIndex) {
        try {
          if (await this.client.refreshThreadTools(peer.threadId!, peer.pendingToolIndex, { created: true })) peer.pendingToolIndex = undefined;
        } catch (error) { this.logger.warn(`会话工具索引补齐：${error instanceof Error ? error.message : error}`); }
      }
    }
  }

  private notification(message: RpcMessage, desktop = false): void {
    const params = message.params || {};
    if (message.method === 'serverRequest/resolved') { this.broker.cancelRequest(params.requestId); return; }
    if (!params.threadId) return;
    const peer = [...this.peers.values()].find((item) => (item.active?.temporaryId || item.threadId) === params.threadId);
    if (peer && (message.method === 'thread/archived' || message.method === 'thread/unarchived')) {
      peer.loaded = false;
      return;
    }
    if (peer && !peer.active?.temporaryId && message.method === 'thread/tokenUsage/updated') {
      const usage = contextUsage(params.threadId, params.tokenUsage?.last?.totalTokens, params.tokenUsage?.modelContextWindow);
      if (usage) { peer.contextUsage = usage; peer.usageRetry = undefined; this.save(peer); }
      return;
    }
    // Native compaction notifications only report progress; Codex owns every automatic trigger.
    if (peer && params.item?.type === 'contextCompaction' && ['item/started', 'item/completed'].includes(message.method || '')) {
      const operation = peer.contextOperation;
      if (operation?.status === 'running' && !operation.automatic) {
        if (operation.kind === 'compact') operation.message = message.method === 'item/completed' ? '正在完成压缩…' : '正在压缩历史，整理早期上下文…';
      } else if (message.method === 'item/started') {
        peer.contextOperation = { kind: 'compact', automatic: true, turnId: params.turnId, status: 'running',
          startedAt: Date.now(), message: 'Codex 正在自动压缩上下文…' };
      } else if (desktop || operation?.automatic && operation.status === 'running' && operation.turnId === params.turnId) {
        // Desktop snapshots may first show a compaction after it has finished.
        const failed = params.item.status === 'failed';
        peer.contextOperation = { kind: 'compact', automatic: true, turnId: params.turnId, status: failed ? 'failed' : 'completed',
          startedAt: operation && operation.turnId === params.turnId ? operation.startedAt : Date.now(), finishedAt: Date.now(),
          message: failed ? 'Codex 自动压缩失败。' : 'Codex 自动压缩已完成，聊天记录已保留。' };
        if (!failed && peer.contextUsage) { peer.contextUsage.stale = true; this.save(peer); }
      }
    }
    const operation = peer?.contextOperation;
    if (operation?.automatic && operation.status === 'running' && message.method === 'turn/completed' && operation.turnId === params.turn?.id) {
      operation.status = params.turn.status === 'failed' ? 'failed' : params.turn.status === 'interrupted' ? 'cancelled' : 'completed';
      operation.finishedAt = Date.now();
      operation.message = operation.status === 'failed' ? `Codex 自动压缩失败：${turnFailureMessage(params.turn.error?.message || '请稍后重试。')}`
        : operation.status === 'cancelled' ? 'Codex 自动压缩已中止。' : 'Codex 自动压缩已完成，聊天记录已保留。';
    }
    const active = peer?.active;
    if (!peer || !active || !!active.desktop !== desktop) return;
    const eventTurnId = params.turnId || params.turn?.id;
    if (eventTurnId && active.id && eventTurnId !== active.id) return;
    if (message.method === 'turn/completed' && !active.id) return;
    active.activity.update(message, active.cancelled);
    if (message.method === 'item/completed' && params.item) {
      const step = active.activity.activities.get(params.item.id);
      if (step?.status === 'completed' && ['command', 'files', 'tool', 'image'].includes(step.kind))
        active.lastToolSuccess = Date.now();
    }
    if (message.method === 'turn/started') {
      active.id = params.turn.id;
      if (!active.desktop && !active.temporaryId && active.imageGeneration) peer.tasks.turnStarted(params.turn.id);
      if (active.cancelled && !active.interruptSent) void this.interrupt(peer).catch(active.fail);
      return;
    }
    if (message.method === 'item/started' && params.item?.type === 'agentMessage') {
      const item = params.item;
      if (active.messages.get(item.id)?.delivered) return;
      active.messages.set(item.id, { text: '', phase: item.phase, delivered: false });
    } else if (message.method === 'item/agentMessage/delta') {
      let item = active.messages.get(params.itemId);
      if (!item) { item = { text: '', delivered: false }; active.messages.set(params.itemId, item); }
      if (item.delivered) return;
      item.text += params.delta;
      if (!active.imageGeneration?.imageOnly && item.phase !== 'commentary' && this.config.streaming &&
          active.target.scope === 'c2c' && active.target.msgId) {
        // Wait for a distinct answer before opening a stream that could repeat an interim reply.
        if (!item.writer && active.lastInterimReply?.startsWith(item.text)) return;
        const delta = item.writer ? params.delta : item.text;
        item.writer ||= new StreamingWriter({ bot: this.transport, target: active.target, logger: this.logger, throttleMs: 800,
          formatText: (text, partial) => assistantText(text, 'qq', partial),
          onComplete: (receipt, text) => this.rememberSent(active.target, receipt, text) });
        // Some servers announce the phase only with item/completed. Wait for it before streaming.
        if (item.phase === 'final_answer') item.writer.append(delta);
      }
    } else if (message.method === 'item/completed' && params.item?.type === 'agentMessage') {
      const completedItem = params.item;
      const item = active.messages.get(completedItem.id) || { text: '', delivered: false };
      if (item.delivered) return;
      item.text = completedItem.text || item.text;
      item.phase = completedItem.phase || item.phase;
      active.messages.set(completedItem.id, item);
      this.enqueue(active, () => this.deliverAgentMessage(peer, active, completedItem.id, item));
    } else if (message.method === 'item/completed' && params.item?.type === 'imageGeneration') {
      if (!active.temporaryId && !this.restricted(peer)) this.enqueue(active, () => this.deliverGeneratedImage(active, params.item));
    } else if (message.method === 'item/completed' && ['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall'].includes(params.item?.type)) {
      const item = params.item;
      const activity = active.activity.activities.get(item.id);
      if (activity?.status === 'interrupted') return;
      const failed = activity?.status === 'failed';
      if (failed) {
        // Keep the exit code and final diagnostic, without duplicating scripts in runtime.log.
        let detail = '';
        if (item.type === 'commandExecution') {
          const reason = String(item.error?.message || item.aggregatedOutput || '').trimEnd().slice(-384).split(/[\r\n]+/).at(-1);
          if (typeof item.exitCode === 'number') detail += ' (exit ' + item.exitCode + ')';
          if (reason) detail += ': ' + reason;
        } else if (activity?.detail) detail = '\n' + activity.detail;
        this.logger.warn(`QQ tool failed: ${item.tool || item.type}${detail}`);
      }
      if (!desktop && !active.temporaryId && !this.restricted(peer) && this.config.showToolResults) this.enqueue(active, () => this.deliverTurnText(active, async () => {
        const detail = item.command || item.tool || item.type;
        const output = item.aggregatedOutput || item.error?.message || item.failure?.message || item.result?.error?.message ||
          (item.contentItems || item.result?.content || []).filter((entry: any) => ['inputText', 'text'].includes(entry.type)).map((entry: any) => entry.text).join('\n') ||
          (item.result ? JSON.stringify(item.result) : '');
        await this.send(active.target, `${failed ? '工具执行失败' : '工具执行完成'}：${detail}\n${String(output).slice(0, 8000)}`)
          .catch(error => this.logger.warn(String(error)));
      }));
    } else if (message.method === 'turn/completed') {
      active.ending = true;
      const turn = params.turn;
      if (!active.temporaryId && peer.desktopState) {
        peer.desktopState.lastTurn = turn.status;
        if (desktop) peer.desktopState.phase = turn.status === 'completed' ? 'idle' : turn.status;
      }
      for (const item of turn.items || []) active.activity.record(item, false, turn.status === 'interrupted');
      this.enqueue(active, async () => {
        // Deliver any final text present in the terminal turn payload but missing item notifications.
        for (const item of turn.items || []) {
          if (item.type === 'imageGeneration' && !active.temporaryId && !this.restricted(peer)) await this.deliverGeneratedImage(active, item);
          if (item.type === 'agentMessage' && item.phase !== 'commentary' && !active.messages.get(item.id)?.delivered) {
            const reply = active.messages.get(item.id) || { text: '', delivered: false };
            reply.text = item.text || reply.text;
            reply.phase = item.phase || reply.phase;
            active.messages.set(item.id, reply);
            await this.deliverAgentMessage(peer, active, item.id, reply);
          }
        }
        if (turn.status === 'completed' && active.imageGeneration && !active.cancelled &&
          !active.imageGeneration.muteText && !active.sentFiles.size &&
          ![...active.messages.values()].some(item => item.phase !== 'commentary' && item.delivered))
          await this.recoverFinalReply(peer, active);
        if (active.deferredText) {
          await active.fileDelivery;
          // A preview image should not hide the instructions for a document delivered in the same turn.
          for (const { deliver, answer } of active.deferredText) {
            if (!active.imageGeneration?.muteText || (answer && active.hasNonImageFile)) await deliver();
          }
          active.deferredText = undefined;
        }
        if (turn.status === 'completed' && !active.imageGeneration?.muteText) await this.readReply(active, turn.items || []);
      });
      void active.chain.then(() => {
        if (turn.status === 'failed') active.fail(new Error(turnFailureMessage(turn.error?.message)));
        else { if (turn.status === 'interrupted') active.cancelled = true; active.done(); }
      }, active.fail);
    } else if (message.method === 'error' && params.willRetry !== true) {
      active.fail(new Error(turnFailureMessage(params.error?.message)));
    }
  }

  private enqueue(active: ActiveTurn, action: () => Promise<void>): void {
    active.chain = active.chain.then(action);
    void active.chain.catch(active.fail);
  }

  // A missing item/completed event must not silently swallow a saved answer.
  // Only consult the exact completed turn. Never use a nearby manual reply.
  private async recoverFinalReply(peer: Peer, active: ActiveTurn): Promise<void> {
    const candidate = [...active.messages].reverse().find(([, item]) => item.phase === 'final_answer' && item.text.trim());
    if (!active.desktop && !active.temporaryId && peer.threadId && active.id) {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt) await delay(300, undefined, { signal: active.abort.signal });
        const page = await this.clientFor(peer).call('thread/turns/list', {
          threadId: peer.threadId, limit: 3, sortDirection: 'desc', itemsView: 'full',
        }, 4000).catch(() => undefined);
        if (active.cancelled || active.abort.signal.aborted) return;
        const turn = page?.data?.find((row: any) => row.id === active.id && row.status === 'completed');
        for (const item of turn?.items || []) {
          if (item.type !== 'imageGeneration' || this.restricted(peer) || item.status === 'failed' || item.error || item.failure) continue;
          this.markImageReply(active);
          await this.deliverGeneratedImage(active, item);
        }
        if (active.imageGeneration?.muteText) return;
        const saved = turn?.items?.findLast((item: any) => item.type === 'agentMessage' &&
          item.phase !== 'commentary' && typeof item.text === 'string' && item.text.trim());
        if (saved) {
          const reply = active.messages.get(saved.id) || { text: '', delivered: false };
          reply.text = saved.text; reply.phase = 'final_answer';
          active.messages.set(saved.id, reply);
          await this.deliverAgentMessage(peer, active, saved.id, reply);
          return;
        }
        if (candidate || !page) break;
      }
    }
    if (candidate) await this.deliverAgentMessage(peer, active, ...candidate);
    else if (!active.lastInterimReply) this.logger.warn('QQ 会话已完成，但未找到本轮可回传的最终文字。');
  }

  private markImageReply(active: ActiveTurn): void {
    if (!active.imageGeneration?.imageOnly) return;
    active.imageGeneration.muteText = true;
  }

  private async deliverTurnText(active: ActiveTurn, deliver: () => Promise<void>, answer = false): Promise<void> {
    if (active.imageGeneration?.imageOnly) {
      // A later image tool may make earlier text part of an image reply.
      if (answer || !active.imageGeneration.muteText) (active.deferredText ||= []).push({ deliver, answer });
      return;
    }
    await deliver();
  }

  private async deliverInterimReply(peer: Peer, active: ActiveTurn, id: string, text: string): Promise<void> {
    if (!this.config.sendInterimReplies || !active.imageGeneration || active.imageGeneration.muteText) return;
    const rendered = assistantText(text, 'qq');
    const visible = rendered.trim();
    if (!visible || active.lastInterimReply === visible) return;
    // An image call can immediately follow its preamble in the same model response.
    // Allow that event to set muteText without holding ordinary updates until turn/completed.
    if (active.imageGeneration.imageOnly && !active.ending) await delay(200);
    if (active.ending || active.cancelled || active.abort.signal.aborted || active.imageGeneration.muteText || !this.config.sendInterimReplies) return;
    const parts = chunkMarkdownText(rendered, this.config.textChunkLimit).length;
    if (this.transport.canSendInterimReply?.(active.target, parts) === false) return;
    try {
      await this.send(active.target, text);
      active.lastInterimReply = visible;
      this.rememberGroupReply(peer, id, text);
    } catch (error) {
      this.logger.warn('QQ 中途回复发送失败，继续处理任务：' + (error instanceof Error ? error.message : String(error)));
    }
  }

  private async deliverAgentMessage(peer: Peer, active: ActiveTurn, id: string, item: AgentMessage): Promise<void> {
    if (item.delivered || !item.text.trim()) return;
    if (item.phase === 'commentary') {
      item.writer?.abort();
      await this.deliverInterimReply(peer, active, id, item.text);
    } else {
      await this.deliverTurnText(active, async () => {
        if (active.lastInterimReply && active.lastInterimReply === assistantText(item.text, 'qq').trim()) {
          item.writer?.abort();
          return;
        }
        if (item.writer) { item.writer.reset(); item.writer.append(item.text); await item.writer.finish(); }
        if (!item.writer || item.writer.shouldFallback) {
          try { await this.send(active.target, item.text); }
          catch (error) {
            const owner = this.replyOwner(peer, active.senderId);
            if (owner && error instanceof QQDeliveryError) {
              this.pendingReplies.save(owner, error.remainingText ?? item.text, active.id);
              error.message += ' 可由原发言人在当前聊天发送 /bot-retry 补发。';
            }
            throw error;
          }
        }
        this.rememberGroupReply(peer, id, item.text);
      }, true);
      if (!active.temporaryId && !this.restricted(peer) && this.config.sendFile.sendPresentedFiles) await this.deliverLinks(active, peer.threadId!, item.text);
    }
    item.delivered = true;
  }

  private autoSpeakEnabled(): boolean {
    const { enabled, provider, sovits } = this.config.live;
    return enabled && provider === 'sovits' && sovits.autoSpeak;
  }

  private async readReply(active: ActiveTurn, items: any[]): Promise<void> {
    if (!this.liveAudio || !this.autoSpeakEnabled() || active.replySpeech || active.cancelled || active.abort.signal.aborted
      || active.sentFiles.size >= this.config.sendFile.maxFiles) return;
    const final = [...items].reverse().find(item => item.type === 'agentMessage' && item.phase !== 'commentary' && typeof item.text === 'string' && item.text.trim())
      || [...active.messages.values()].reverse().find(item => item.delivered && item.phase !== 'commentary' && item.text.trim());
    const text = final ? assistantText(final.text, 'qq').trim() : '';
    if (!text || text.length > speechTextLimit) return;
    active.replySpeech = 'pending';
    try {
      const job = await this.liveAudio(active.target, { action: 'generate', text }, active.abort.signal, true) as LiveJob;
      if (job.status === 'failed') throw new Error(job.error || '语音生成失败。');
      if (job.result && this.autoSpeakEnabled()) await this.deliverFile(active, job.result.path, 'voice');
    } catch (error) {
      if (!active.abort.signal.aborted) this.logger.warn(`自动朗读失败：${error instanceof Error ? error.message : error}`);
    } finally { active.replySpeech = 'handled'; }
  }

  private async deliverLinks(active: ActiveTurn, threadId: string, text: string): Promise<void> {
    const presented = [...text.matchAll(/!?\[[^\]]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+"[^"]*")?\)/g)].map(match => match[1] || match[2]!);
    presented.push(...fileCitations(text).filter(citation => citation.purpose === 'output').map(citation => citation.path));
    const imageRoot = presented.length && active.imageGeneration?.delivery === 'manual'
      ? await realpath(this.storage.imageDirectory(active.target, threadId)).catch(() => undefined) : undefined;
    for (const raw of presented) {
      if (/^(?:https?:|mailto:|#)/i.test(raw)) continue;
      let path = raw;
      if (!/^file:/i.test(path)) {
        try { path = decodeURIComponent(path); } catch { /* A literal percent sign is valid in a local filename. */ }
      }
      if (active.sentFiles.size >= this.config.sendFile.maxFiles) break;
      try {
        if (imageRoot) {
          // Native output and its archive may use different paths to the same file.
          const actual = await realpath(localFilePath(path)).catch(() => undefined);
          const child = actual && relative(imageRoot, actual);
          if (child && child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child)) continue;
        }
        await this.deliverFile(active, path);
      }
      catch (error) {
        const detail = `附件未能发送：${path}\n${error instanceof Error ? error.message : error}`;
        if (active.imageGeneration?.imageOnly) this.logger.warn(detail);
        await this.deliverTurnText(active, () => this.send(active.target, detail));
      }
    }
  }

  private async deliverGeneratedImage(active: ActiveTurn, item: any): Promise<void> {
    if (!active.imageGeneration?.autoSend || active.cancelled || active.abort.signal.aborted ||
      item.status === 'failed' || item.failure || item.error || typeof item.savedPath !== 'string' || !item.savedPath) return;
    const key = item.id || item.savedPath;
    const presented = active.presentedImages ||= new Set<string>();
    if (presented.has(key)) return;
    presented.add(key);
    try { await this.deliverFile(active, item.savedPath); }
    catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.logger.warn(`生成图片发送失败：${detail}`);
      await this.deliverTurnText(active, () => this.send(active.target, `图片已生成，但发送到 QQ 失败：${detail}\n可以要求重发这张图片。`));
    }
  }

  private async deliverFile(active: ActiveTurn, path: string, sendAs?: FileSendMode): Promise<string> {
    const delivery = (active.fileDelivery || Promise.resolve()).then(async () => {
      if (active.abort.signal.aborted || active.cancelled) throw new Error('文件发送已取消。');
      const actual = await this.filePath(active.target, path, active.importedFiles ||= new Map());
      if (sendAs === undefined && [...active.sentFiles].some(key => key.endsWith(`\0${actual}`))) return actual;
      const kind = fileSendKind(actual, sendAs);
      if (kind === 'image') this.markImageReply(active);
      const key = `${kind}\0${actual}`;
      if (!active.sentFiles.has(key)) {
        if (active.sentFiles.size >= this.config.sendFile.maxFiles) throw new Error('已达到单轮文件发送数量上限。');
        const name = fileDeliveryName(path, actual);
        const receipt = await this.transport.sendFile(active.target, actual, name, sendAs);
        this.rememberSent(active.target, receipt, '', [this.sentFile(actual, name)]);
        active.sentFiles.add(key);
        if ((kind === 'file' || kind === 'video') && fileSendKind(actual) !== 'image') active.hasNonImageFile = true;
        if (kind === 'voice') active.replySpeech = 'handled';
      }
      return actual;
    });
    active.fileDelivery = delivery.then(() => {}, () => {});
    return delivery;
  }

  private async interrupt(peer: Peer, source?: string): Promise<void> {
    peer.waiting?.abort();
    if (source && peer.active && !peer.active.cancelled) {
      this.logger.info(`QQ 会话请求中止（${peer.target.scope}，${source}）`);
    }
    this.broker.cancelThread(peer.threadId || '');
    if (peer.active?.desktop) {
      peer.active.cancelled = true;
      peer.active.done();
      peer.active.abort.abort();
      return;
    }
    peer.active?.abort.abort();
    if (peer.active) peer.active.cancelled = true;
    if (peer.active?.id && !peer.active.interruptSent) {
      peer.active.interruptSent = true;
      await this.clientFor(peer).call('turn/interrupt', { threadId: peer.active.temporaryId || peer.threadId!, turnId: peer.active.id });
    }
  }

  private async evictIdle(): Promise<void> {
    for (const peer of this.peers.values()) {
      if (this.config.sessionIdleTimeout && peer.loaded && !peer.queued && Date.now() - peer.lastActive > this.config.sessionIdleTimeout) {
        try { await this.clientFor(peer).call('thread/unsubscribe', { threadId: peer.threadId! }); peer.loaded = false; }
        catch (error) { this.logger.warn(String(error)); }
      }
    }
    try { await this.media.cleanup(); } catch (error) { this.logger.warn(String(error)); }
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.broker.close();
    for (const peer of this.peers.values()) { clearTimeout(peer.syncTimer); this.cancelGeneration(peer); peer.waiting?.abort(); peer.active?.abort.abort(); peer.active?.fail(new Error('QQ bridge stopped')); }
    await this.automations.close();
    await Promise.all([...this.peers.values()].map((peer) => peer.queue));
    await Promise.allSettled([...this.visionJobs]);
    await Promise.allSettled([...this.attachmentJobs.values()]);
    await this.client.close();
    this.transport.close();
  }

  async manageSession(scope: 'c2c' | 'group', peerId: string, action: string, settings: Record<string, unknown> = {}): Promise<unknown> {
    const peer = this.peer({ scope, targetId: peerId });
    this.automations.interrupt(peer.target);
    if (peer.pendingSync && (action === 'configure' || action === 'reset'))
      throw new Error('请先等待受限聊天同步完成再更改会话。');
    if (action === 'rename') {
      peer.name = sessionNameSchema.parse(settings.name);
      if (this.isNative(peer)) { peer.sidebarPending = true; peer.sidebarError = undefined; }
      this.save(peer);
      if (!peer.active) await this.organizeNative(peer);
    } else if (action === 'configure') {
      if (peer.queued || peer.active) throw new Error('请等待此会话的当前任务与排队消息处理完成后保存。');
      const patch = sessionSettingsSchema.parse(settings);
      if (patch.preset && !this.config.presets[patch.preset]) throw new Error(`预设不存在：${patch.preset}`);
      if (peer.loaded && peer.threadId) await this.clientFor(peer).call('thread/unsubscribe', { threadId: peer.threadId });
      if (patch.preset !== undefined && patch.preset !== peer.preset) {
        peer.previousThreadId = peer.threadId || peer.previousThreadId;
        peer.threadId = undefined; peer.activePreset = undefined;
      }
      if ((patch.model !== undefined && patch.model !== peer.model || patch.modelProvider !== undefined && patch.modelProvider !== peer.modelProvider) && peer.contextUsage) peer.contextUsage.stale = true;
      if (patch.contextWindow !== undefined && patch.contextWindow !== peer.contextWindow) {
        if (peer.contextUsage) peer.contextUsage.stale = true;
      }
      Object.assign(peer, patch); peer.loaded = false; this.save(peer);
    } else if (action === 'stop') {
      this.cancelGeneration(peer); await this.interrupt(peer, '会话管理'); await peer.queue;
    } else if (action === 'reset' || action === 'compact') {
      await this.beginContextOperation(peer, action);
    } else throw new Error(`未知会话操作：${action}`);
    return this.status();
  }

  startContextOperation(scope: 'c2c' | 'group', peerId: string, kind: 'reset' | 'compact'): void {
    this.automations.interrupt({ scope, targetId: peerId });
    const work = this.beginContextOperation(this.peer({ scope, targetId: peerId }), kind);
    void work.catch(error => this.logger.warn(`上下文操作失败：${error instanceof Error ? error.message : error}`));
  }

  private beginContextOperation(peer: Peer, kind: 'reset' | 'compact', notifyTarget?: ReplyTarget): Promise<void> {
    if (peer.contextOperation?.status === 'running') throw new Error('上下文操作正在进行，请等待完成。');
    if (kind === 'compact' && (peer.queued || peer.active)) throw new Error('请等待当前任务完成后再压缩历史。');
    const operation: ContextOperation = { kind, status: 'running', startedAt: Date.now(),
      message: kind === 'reset' ? '正在重置上下文…' : '正在准备压缩历史…' };
    peer.contextOperation = operation; peer.lastError = undefined;
    const previousQueue = peer.queue;
    peer.queued++;
    if (kind === 'reset') this.cancelGeneration(peer);
    const report = async (text: string) => {
      if (notifyTarget && !this.closing) await this.send(notifyTarget, text).catch(error => this.logger.warn(String(error)));
    };
    const work = (async () => {
      try {
        if (kind === 'reset' && peer.target.scope === 'group') this.groupContext.clear(peer.target);
        if (kind === 'reset') await this.interrupt(peer, '重置上下文');
        await report(operation.message);
        await previousQueue;
        if (this.closing) throw new Error('QQ 连接已停止。');
        if (kind === 'reset') {
          if (peer.loaded && peer.threadId) await this.clientFor(peer).call('thread/unsubscribe', { threadId: peer.threadId });
          peer.previousThreadId = peer.threadId || peer.previousThreadId;
          peer.threadId = undefined; peer.activePreset = undefined; peer.preparedSkills = undefined; peer.loaded = false;
          peer.contextUsage = undefined;
          this.save(peer);
          operation.message = '上下文已重置，下一条消息将开始新会话；历史存档与会话设置已保留。';
        } else if (!peer.threadId) {
          operation.message = '当前没有可压缩的历史，可以直接开始聊天。';
        } else {
          const completed = await this.compact(peer);
          operation.status = completed ? 'completed' : 'cancelled';
          operation.message = completed ? '历史压缩已完成，对话记录已保留，可以继续聊天。' : '历史压缩已中止，可以继续聊天或重新压缩。';
        }
        if (operation.status === 'running') operation.status = 'completed';
        // The result is already visible to the UI while QQ delivery is pending.
        operation.finishedAt = Date.now();
        await report(kind === 'compact' && peer.threadId
          ? operation.status === 'cancelled' ? '会话压缩已中止。' : '会话压缩完成。' : operation.message);
      } catch (error) {
        operation.status = 'failed';
        operation.message = `${kind === 'reset' ? '重置上下文' : '压缩历史'}失败：${error instanceof Error ? error.message : error}`;
        peer.lastError = operation.message;
        throw error;
      } finally { operation.finishedAt ??= Date.now(); peer.queued--; peer.lastActive = Date.now(); }
    })();
    // A failed maintenance request must not reject the queue used by subsequent messages.
    peer.queue = work.catch(() => {});
    return work;
  }

  private async describeSessionTask(peer: Peer): Promise<string> {
    await this.refreshDesktop();
    const task = this.taskStatus(peer);
    const threadId = peer.threadId;
    if (task || !threadId) return describeTask(task);
    // Only an explicit idle /bot-status needs this local lookup. No message bodies or model call.
    const page = await this.clientFor(peer).call('thread/turns/list',
      { threadId, sortDirection: 'desc', limit: 1, itemsView: 'notLoaded' }, 2500).catch(() => undefined);
    const current = this.taskStatus(peer);
    if (current || threadId !== peer.threadId) return describeTask(current);
    const last = page?.data?.[0];
    const ms = turnDurationMs(last);
    if (ms === undefined) return describeTask(current);
    const outcome = last.status === 'interrupted' ? '（已中止）' : last.status === 'failed' ? '（失败）' : '';
    return '空闲 · 上一轮' + formatTurnDuration(ms) + outcome;
  }

  private async command(peer: Peer, message: IncomingMessage, local: boolean): Promise<boolean> {
    const [raw = '', ...rest] = message.text.trim().split(/\s+/);
    const command = raw.toLowerCase();
    if (!qqCommands.has(command)) return false;
    const { commandMode, commandAllow } = this.config.access;
    if (!local && (commandMode === 'disabled' || commandMode === 'allowlist' && !commandAllow.includes(message.senderId))) {
      await this.send(message.target, commandMode === 'disabled' ? 'QQ 命令已关闭。' : '当前发送者没有 QQ 命令权限。');
      return true;
    }
    if (command === '/bot-queue') {
      const rows = peer.tasks.positions(message.senderId);
      await this.send(message.target, rows.length ? '你的排队消息\n' + rows.join('\n') + '\n发送 /bot-cancel 编号 取消对应项。' : '你在当前会话没有排队消息。');
      return true;
    }
    if (command === '/bot-cancel') {
      const id = rest.join(' ').toLowerCase();
      if (!/^[a-f0-9]{8}$/.test(id)) {
        await this.send(message.target, '请用 /bot-queue 查看自己的排队编号，再发送 /bot-cancel 编号。');
        return true;
      }
      peer.queued -= peer.tasks.manage({ operation: 'cancel', id }, message.senderId);
      await this.send(message.target, '已取消排队项 ' + id + '，当前任务继续执行。');
      return true;
    }
    const owner = this.replyOwner(peer, message.senderId);
    if (command === '/bot-retry') {
      if (!owner || !this.pendingReplies.read(owner)) {
        await this.send(message.target, '当前会话没有你可补发的文字回复。');
        return true;
      }
      if (peer.active || peer.queued || peer.contextOperation?.status === 'running') {
        await this.send(message.target, '当前会话正在处理消息，请稍后再补发。');
        return true;
      }
      peer.queued++;
      const retry = peer.queue.then(async () => {
        const sent = await this.pendingReplies.retry(owner, text => this.send(message.target, text));
        if (sent && peer.lastError?.includes('/bot-retry')) peer.lastError = undefined;
      });
      peer.queue = retry.catch(() => {}).finally(() => { peer.queued--; });
      await retry;
      return true;
    }
    const unsent = command === '/bot-status' && owner && this.pendingReplies.read(owner);
    const pending = unsent ? '\n有未送达的文字（' + localTime(unsent.createdAt) + '），发送 /bot-retry 补发。' : '';
    if (!local && this.restricted(peer)) {
      if (command === '/bot-status') {
        await this.send(message.target, '当前任务：' + (await this.describeSessionTask(peer)) + pending);
        return true;
      }
      if (command === '/bot-help') {
        await this.send(message.target, '受限会话可直接聊天，或用 /bot-status 查看任务、/bot-queue 查看自己的排队消息、/bot-cancel 编号 取消自己的排队项、/bot-retry 补发未送达的文字、/bot-ping 检查连接、/bot-me 查看身份、/bot-version 查看版本。');
        return true;
      }
      if (!['/bot-me', '/bot-ping', '/bot-version', '/answer'].includes(command)) {
        await this.send(message.target, '当前会话仅允许聊天和查询状态。请在插件的「访问范围」中调整本机权限。');
        return true;
      }
    }
    if (scheduleCommands.includes(command)) {
      if (command === '/remind' || command === '/schedule') this.save(peer);
      const reply = this.automations.command(message.target, local ? undefined : message.senderId, command,
        message.text.trim().slice(raw.length).trim());
      await this.send(message.target, reply);
      return true;
    }
    const arg = rest.join(' ');
    if (['/new', '/reset', '/clear'].includes(command)) {
      await this.beginContextOperation(peer, 'reset', message.target);
    } else if (command === '/stop') {
      this.cancelGeneration(peer);
      const running = Boolean(peer.active || peer.waiting);
      const relayed = peer.active?.desktop;
      await this.interrupt(peer, local ? '本机 /stop' : 'QQ /stop');
      await this.send(message.target, relayed ? '已停止回传并取消排队，已交给桌面的任务请在 Codex 中停止。' :
        running ? '已请求中止当前任务。' : '当前没有正在执行的任务。');
    } else if (command === '/model') {
      const result = await this.client.call('model/list', {});
      if (!arg) await this.send(message.target, `当前模型：${peer.model || this.config.model || '(Codex 默认)'}\n${result.data.map((model: any) => model.model || model.id).join('\n')}\n使用 /model 模型名称 或 /model 提供商/模型 切换；/model reset 恢复默认。`);
      else {
        if (arg === 'reset' || arg === 'default') { peer.model = ''; peer.modelProvider = ''; peer.effort = undefined; peer.loaded = false; this.save(peer); await this.send(message.target, '后续任务恢复部署默认模型。'); return true; }
        const separator = arg.indexOf('/');
        const selected = result.data.find((model: any) => (model.model || model.id) === arg);
        if (!selected && separator < 1) throw new Error('模型不在当前 Codex 可用列表中；自定义提供商使用 提供商/模型 格式。');
        if (!selected) {
          const effective = await this.client.call('config/read', { includeLayers: false });
          const provider = arg.slice(0, separator);
          if (!effective.config.model_providers?.[provider] && provider !== 'openai') throw new Error(`Codex 未配置提供商：${provider}`);
          peer.modelProvider = provider; peer.model = arg.slice(separator + 1); peer.loaded = false;
        } else { if (peer.modelProvider) peer.loaded = false; peer.modelProvider = ''; peer.model = arg; }
        if (peer.effort && !selected?.supportedReasoningEfforts?.some((item: any) => item.reasoningEffort === peer.effort)) peer.effort = undefined;
        this.save(peer); await this.send(message.target, `后续任务使用模型：${arg}`);
      }
    } else if (command === '/preset') {
      if (!arg) {
        await this.send(message.target, `当前预设：${peer.preset || '默认'}\n${Object.entries(this.config.presets).map(([id, preset]) => `${id} · ${preset.name || id}`).join('\n') || '暂无自定义预设'}\n/preset 预设ID 切换；/preset reset 恢复默认；新会话生效。`);
      } else {
        const id = arg === 'reset' || arg === 'default' ? this.config.preset : arg;
        if (id && !this.config.presets[id]) throw new Error(`预设不存在：${id}`);
        peer.preset = id; this.save(peer); await this.send(message.target, `预设已切换为 ${id || '默认'}，发送 /new 后生效。`);
      }
    } else if (command === '/effort') {
      if (!arg) await this.send(message.target, `当前推理强度：${peer.effort || '(Codex 默认)'}\n使用 /effort low|medium|high|xhigh|max|ultra 切换。`);
      else {
        const result = await this.client.call('model/list', {});
        const model = result.data.find((item: any) => peer.model ? (item.model || item.id) === peer.model : item.isDefault);
        if (!model?.supportedReasoningEfforts?.some((item: any) => item.reasoningEffort === arg)) throw new Error('当前模型不支持这个推理强度。');
        peer.effort = arg; this.save(peer); await this.send(message.target, `后续任务的推理强度：${arg}`);
      }
    } else if (command === '/compact') {
      await this.beginContextOperation(peer, 'compact', message.target);
    } else if (command === '/unarchive' || command === '/restore') {
      if (!peer.threadId) throw new Error('当前 QQ 会话还没有可恢复的 Codex 会话。');
      if (peer.active || peer.queued) throw new Error('请等待当前任务与排队消息处理完成。');
      await this.clientFor(peer).start();
      await this.clientFor(peer).call('thread/unarchive', { threadId: peer.threadId });
      peer.loaded = false;
      await this.send(message.target, '原会话已恢复，可以继续聊天。');
    } else if (command === '/bot-status') {
      const task = await this.describeSessionTask(peer);
      const usage = peer.contextUsage;
      const tokens = !usage || usage.stale || usage.threadId !== peer.threadId ? '等待统计'
        : usage.usedTokens + (usage.windowTokens ? ' / ' + usage.windowTokens + ' Tokens · ' + Math.round(100 * usage.usedTokens / usage.windowTokens) + '%' : ' Tokens');
      await this.send(message.target, `QQ Bot\n会话：${peer.threadId || '尚未创建'}\n模型：${peer.model || '(Codex 默认)'}\n任务：${peer.contextOperation?.status === 'running' ? peer.contextOperation.message : task}\n上下文：${tokens}\n用户 OpenID：${message.senderId}\n会话目标：${message.target.scope}:${message.target.targetId}${pending}`);
    } else if (command === '/bot-ping') {
      const receivedAt = message.receivedAt || Date.now();
      const transmission = message.sentAt && Number.isFinite(message.sentAt) ? `${Math.max(0, receivedAt - message.sentAt)} ms（按消息时间估算）` : '无消息时间';
      await this.send(message.target, `pong · QQ Bot\n传输耗时：${transmission}\n接收至处理：${Math.max(0, Date.now() - receivedAt)} ms`);
    }
    else if (command === '/bot-version') await this.send(message.target, `QQ Bot ${pluginVersion}`);
    else if (command === '/bot-me') await this.send(message.target, `你的 OpenID：${message.senderId || '无法取得'}${message.target.scope === 'group' ? `\n本群 OpenID：${message.target.targetId}` : ''}`);
    else if (command === '/bot-help') await this.send(message.target, '以下指令可用于已获准访问的私聊与群聊：\n/new 新会话\n/compact 压缩历史\n/unarchive 恢复已归档会话，也可用 /restore\n/model 查看或切换模型\n/preset 查看或切换预设\n/effort 查看或切换推理强度\n/stop 中止任务并取消排队\n/bot-me 查看你的 OpenID 与群 OpenID\n/bot-status 会话状态\n/bot-queue 查看自己的排队消息\n/bot-cancel 编号 取消自己的排队项\n/bot-retry 补发自己未送达的文字回复\n/bot-ping 连通检查\n/bot-version 版本\n/answer 请求编号 答案\n' + scheduleHelp + '\n模型、预设和操作确认均遵循当前访问范围；白名单模式仅限名单内用户。');
    else if (command === '/answer') { await this.send(message.target, '未找到匹配的待答请求，或当前用户不是本轮发起者。'); }
    return true;
  }

  private async compact(peer: Peer): Promise<boolean> {
    const generation = peer.generation;
    await this.load(peer);
    if (this.closing || generation !== peer.generation) { await this.releaseNative(peer); return false; }
    let done!: () => void;
    let fail!: (error: Error) => void;
    const completed = new Promise<void>((resolve, reject) => { done = resolve; fail = reject; });
    void completed.catch(() => {});
    const active: ActiveTurn = { senderId: '', target: peer.target, inputText: '', done, fail,
      chain: Promise.resolve(), messages: new Map(), activity: new TurnActivity(() => this.markImageReply(active)), sentFiles: new Set(), abort: new AbortController(),
      timer: setTimeout(() => {
        fail(new Error('会话压缩超时。'));
        void this.interrupt(peer, '任务超时').catch((error) => this.logger.warn(String(error)));
      }, this.config.processingTimeoutMs) };
    peer.active = active;
    try {
      await this.clientFor(peer).call('thread/compact/start', { threadId: peer.threadId! });
      if (active.cancelled && !active.interruptSent) await this.interrupt(peer);
      if (peer.contextOperation?.status === 'running') peer.contextOperation.message = '正在压缩历史，请稍候…';
      await completed;
      if (!active.cancelled && peer.contextUsage) { peer.contextUsage.stale = true; this.save(peer); }
      return !active.cancelled;
    } finally { clearTimeout(active.timer); active.abort.abort(); peer.active = undefined; await this.releaseNative(peer); }
  }

  private async serverRequest(message: RpcMessage): Promise<unknown> {
    const params = message.params || {};
    if (message.method === 'currentTime/read') return { currentTimeAt: Math.floor(Date.now() / 1000) };
    const peer = [...this.peers.values()].find((item) => item.threadId === params.threadId);
    const active = peer?.active;
    if (!peer || !active || (params.turnId && active.id && params.turnId !== active.id)) throw new Error('请求不属于活动 QQ 会话。');
    const ask = (text: string, options: string[], freeText = false, multiple = false, kind: 'question' | 'approval' = 'question') => this.broker.ask({ requestId: message.id!, threadId: peer.threadId!,
      target: active.target, senderId: active.senderId, text, options, freeText, multiple, kind, localOnly: active.imageGeneration?.muteText });
    if (message.method === 'item/tool/call') {
      try {
        if (this.restricted(peer) && params.tool !== 'qqbot_ask_question') throw new Error('当前会话不能操作本机或调用 QQ 工具。');
        const args = params.arguments || {};
        let text: string;
        if (params.tool === 'qqbot_send_file') {
          if (typeof args.file_path !== 'string') throw new Error('file_path 必须是字符串。');
          const mode = fileSendModeSchema.parse(args.send_as);
          const path = await this.deliverFile(active, args.file_path, mode);
          const name = fileDeliveryName(args.file_path, path);
          return { success: true, contentItems: [{ type: 'inputText', text: `已发送 ${name}` },
            { type: 'inputText', text: sentFilePrefix + JSON.stringify({ path, name, kind: fileSendKind(path, mode) }) }] };
        } else if (params.tool === 'qqbot_generate_image') {
          if (active.imageGeneration?.mode !== 'api') throw new Error('本轮使用 Codex 内置生图。');
          this.markImageReply(active);
          const permissions = this.permissions(peer);
          if (!permissions.networkAccess && permissions.sandbox !== 'danger-full-access') throw new Error('本会话禁止联网，无法调用 OpenAI 图片接口。');
          const input = imageGenerationInput.safeParse(args);
          if (!input.success) throw new Error('请提供有效的绘图描述、尺寸或参考图路径。');
          if (input.data.reference_image_path) {
            input.data.reference_image_path = await this.filePath(active.target, input.data.reference_image_path, active.importedFiles ||= new Map());
          }
          const path = await generateOpenAIImage(active.imageGeneration, input.data,
            this.storage.imageDirectory(peer.target, peer.threadId!), active.abort.signal, this.logger);
          let sent = false;
          let deliveryError: string | undefined;
          if (active.imageGeneration.autoSend) {
            try { await this.deliverFile(active, path); sent = true; }
            catch (error) { deliveryError = error instanceof Error ? error.message : String(error); }
          }
          text = generatedImagePrefix + JSON.stringify({ path, model: active.imageGeneration.model, sent, deliveryError });
        } else if (params.tool === 'qqbot_live') {
          if (!this.liveAudio) throw new Error('语音合成接口不可用，请更新 QQ Bot 后台。');
          const permissions = this.permissions(peer);
          const action = args.action || 'generate';
          const needsInternet = action === 'create_voice' || action === 'generate' && this.config.live.provider !== 'sovits';
          if (needsInternet && !permissions.networkAccess && permissions.sandbox !== 'danger-full-access') throw new Error('本会话禁止联网，无法调用云端语音服务。');
          const result: any = await this.liveAudio(active.target, { ...args, action }, active.abort.signal);
          if (result.status === 'failed' || result.status === 'cancelled') throw new Error(result.error || '语音生成未完成。');
          if (args.send_to_qq === true && result.result?.path) {
            const mode = fileSendModeSchema.parse(args.send_as || 'file');
            const path = await this.deliverFile(active, result.result.path, mode);
            active.replySpeech = 'handled';
            return { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({ ...result, sent: true, send_as: mode }) },
              { type: 'inputText', text: sentFilePrefix + JSON.stringify({ path, kind: fileSendKind(path, mode) }) }] };
          }
          text = JSON.stringify(result);
        } else if (params.tool === 'qqbot_desktop') {
          if (!this.desktop) throw new Error('桌面会话调度不可用，请更新 QQ Bot 后台后重试。');
          if (this.permissions(peer).sandbox !== 'danger-full-access') throw new Error('访问其他项目会话需要完全访问权限。');
          text = JSON.stringify(await this.desktop({ scope: active.target.scope, targetId: active.target.targetId,
            ...(active.target.scope === 'group' && active.senderId !== 'qqbot-local-ui' ? { replyUserId: active.senderId } : {}) }, args));
        } else if (params.tool === 'qqbot_browser') {
          if (!this.inspectBrowser) throw new Error('桌面网页读取不可用，请更新 QQ Bot 后台。');
          if (typeof args.url !== 'string') throw new Error('url 必须是网站地址。');
          if (this.permissions(peer).sandbox !== 'danger-full-access') throw new Error('读取桌面网页需要完全访问权限。');
          text = JSON.stringify(await this.inspectBrowser(active.target, args.url, args.action, args.max_chars));
        } else if (params.tool === 'qqbot_describe_image') {
          if (typeof args.file_path !== 'string') throw new Error('file_path 必须是字符串。');
          const path = await this.filePath(active.target, args.file_path);
          const analysis = describeImage(this.config, this.logger, path, args.prompt, active.abort.signal);
          this.visionJobs.add(analysis);
          try { text = await analysis; } finally { this.visionJobs.delete(analysis); }
        } else if (params.tool === 'qqbot_ask_question') {
          if (typeof args.question !== 'string') throw new Error('question 必须是字符串。');
          const options = Array.isArray(args.options) ? args.options.filter((item: unknown) => typeof item === 'string').slice(0, 10) : [];
          const answer = await ask(args.question, options, true, args.multiple === true);
          text = answer === null ? '用户未作答（已取消或超时）。' : answer;
        } else throw new Error(`未知 QQ 工具：${params.tool}`);
        return { success: true, contentItems: [{ type: 'inputText', text }] };
      } catch (error) { return { success: false, contentItems: [{ type: 'inputText', text: error instanceof Error ? error.message : String(error) }] }; }
    }
    if (message.method === 'item/tool/requestUserInput') {
      const answers: Record<string, { answers: string[] }> = {};
      for (const question of params.questions || []) {
        if (question.isSecret) { answers[question.id] = { answers: [] }; continue; }
        const options = (question.options || []).map((option: any) => option.label);
        const text = [question.question, ...(question.options || []).map((option: any) => `${option.label}: ${option.description || ''}`)].join('\n');
        const answer = await ask(text, options, question.isOther || options.length === 0);
        answers[question.id] = { answers: answer === null ? [] : [answer] };
        if (answer === null) break;
      }
      return { answers };
    }
    if (message.method?.endsWith('/requestApproval')) {
      const permissions = this.permissions(peer);
      if (permissions.approvalPolicy === 'never') {
        const allowed = permissions.sandbox === 'danger-full-access';
        if (message.method === 'item/permissions/requestApproval') return {
          permissions: allowed ? Object.fromEntries(Object.entries(params.permissions || {}).filter(([, value]) => value !== null)) : {},
          scope: allowed ? 'session' : 'turn',
        };
        return { decision: allowed ? 'accept' : 'decline' };
      }
      const details = [params.command, params.reason, params.grantRoot,
        params.networkApprovalContext ? JSON.stringify(params.networkApprovalContext) : '',
        params.permissions ? JSON.stringify(params.permissions) : ''].filter(Boolean).join('\n');
      const answer = await ask(`Codex 请求确认：${message.method}\n\n${details.slice(0, 6000)}`, ['允许一次', '拒绝'], false, false, 'approval');
      if (message.method === 'item/permissions/requestApproval') return { permissions: answer === '允许一次' ? Object.fromEntries(Object.entries(params.permissions || {}).filter(([, value]) => value !== null)) : {}, scope: 'turn' };
      return { decision: answer === '允许一次' ? 'accept' : 'decline' };
    }
    if (message.method === 'mcpServer/elicitation/request') {
      if (this.restricted(peer)) return { action: 'cancel', content: null };
      if (params.mode === 'url') {
        const answer = await ask(`${params.message}\n${params.url}`, ['已完成', '取消']);
        return { action: answer === '已完成' ? 'accept' : 'cancel', content: null };
      }
      const answer = await ask(`${params.message}\n请按以下结构回复 JSON：\n${JSON.stringify(params.requestedSchema)}`, [], true);
      if (answer === null) return { action: 'cancel', content: null };
      return { action: 'accept', content: JSON.parse(answer) };
    }
    throw new Error(`暂不支持的 Codex 请求：${message.method}`);
  }
}
