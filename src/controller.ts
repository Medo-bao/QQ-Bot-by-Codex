import { startQrConnect } from '@tencent-connect/qqbot-connector';
import { ConfigStore } from './config.ts';
import { CodexClient, openAIHttpProvider } from './codex-client.ts';
import { QQBridge, QQDeliveryError } from './bridge.ts';
import { QQTransport, type IncomingMessage } from './qq-transport.ts';
import { isGroupMemberId, maxGroupMentions, type DirectMentions, type Logger, type ReplyTarget } from './types.ts';
import QRCode from 'qrcode';
import { SessionStore, sessionNameSchema, sessionSettingsSchema, sessionPermissions, effectivePermissions, sessionRole } from './session-store.ts';
import { readConversation } from './conversation.ts';
import { ConversationStorage } from './storage.ts';
import { MediaStore, fileSendModeSchema } from './media.ts';
import { readFile, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, extname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { DesktopTasks } from './desktop-tasks.ts';
import { BrowserAccess, browserEnvironmentKeys } from './browser-access.ts';
import { GptLive } from './gpt-live.ts';
import { keyedSpeechProviders, speechProviderInfo } from './speech-providers.ts';
import { DesktopAttachmentStore } from './desktop-attachment.ts';
import { PairingCodes, pairingCode, pairingLists } from './pairing.ts';

export class BotController {
  private bridge?: QQBridge;
  private connecting?: Promise<unknown>;
  private stopBinding?: () => void;
  private bindGeneration = 0;
  private binding: { phase: string; qrUrl?: string; reason?: string } = { phase: 'idle' };
  private lastError?: string;
  private connected = false;
  private reconnecting = false;
  private controlClient?: CodexClient;
  private readonly desktopTasks: DesktopTasks;
  private readonly browserAccess: BrowserAccess;
  private readonly liveAudio: GptLive;
  private readonly desktopAttachment: DesktopAttachmentStore;
  private readonly pairing = new PairingCodes();
  private uiSnapshot?: { revision: string; serialized: string };
  constructor(readonly store: ConfigStore, private readonly logger: Logger) {
    this.desktopTasks = new DesktopTasks(store.directory, logger, (target, text) => this.send(target, text),
      () => this.store.read().desktopControl, () => this.connected, () => this.store.read().codexCommand);
    this.browserAccess = new BrowserAccess(store.directory, () => this.desktopTasks.browserContext());
    this.liveAudio = new GptLive(() => this.store.read().live);
    this.desktopAttachment = new DesktopAttachmentStore(store.directory, logger);
    const pipePath = process.env.CODEX_APP_TOOLS_PIPE_PATH;
    const threadId = process.env.CODEX_THREAD_ID || process.env.CODEX_SESSION_ID;
    const desktop = pipePath ? this.desktopAttachment.update({ pipePath, threadId,
      browserEnvironment: Object.fromEntries(browserEnvironmentKeys.flatMap(key => process.env[key] ? [[key, process.env[key]!]] : [])),
    }) : this.desktopAttachment.read();
    if (desktop) {
      this.desktopTasks.attach(desktop.pipePath, desktop.threadId);
      this.browserAccess.attach(desktop.browserEnvironment);
    }
  }

  status() {
    const config = this.store.read();
    const storage = new ConversationStorage(this.store.directory, config);
    return { running: Boolean(this.bridge), connected: this.connected, reconnecting: this.reconnecting, error: this.lastError,
      binding: this.binding, config: this.store.publicConfig(config), dataDirectory: this.store.directory, storageDirectory: storage.root,
      ...(this.bridge?.status() || { connection: undefined, sessions: new SessionStore(this.store.directory).list(config.appId).map((session) => ({ ...session,
        native: Boolean(session.threadId && session.nativeThreadIds?.includes(session.threadId)),
        imageSettings: { mode: session.imageMode || config.imageGeneration.mode }, role: sessionRole(config, session.scope, session.peerId),
        permissions: effectivePermissions(config, session, session.scope, session.peerId),
        storage: storage.paths({ scope: session.scope as 'c2c' | 'group', targetId: session.peerId }) })), observedPeers: {}, pending: [] }) };
  }

  async start(): Promise<unknown> {
    if (this.connecting) return this.connecting;
    if (this.bridge && (this.connected || this.reconnecting)) return this.status();
    this.connecting = this.startOnce().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private async startOnce(): Promise<unknown> {
    if (this.bridge) await this.stop();
    const config = this.store.read();
    if (!config.appId || !config.appSecret) throw new Error('尚未绑定 QQ 机器人，请打开 qqbot_setup 返回的本地页面扫码或手动填写 AppID / AppSecret。');
    // A 0.2 desktop thread can share an ID with an older, incomplete local
    // history. Never silently open that stale copy or dispatch a normal chat.
    if (new SessionStore(this.store.directory).list(config.appId).some(peer =>
      peer.threadId && peer.nativeThreadIds?.includes(peer.threadId)))
      throw new Error('检测到 0.2.0 原生会话，请先保存新增问答并恢复独立会话映射。');
    config.nativeConversations = false;
    this.lastError = undefined;
    const logger: Logger = { ...this.logger,
      debug: (text) => { if (config.debug) this.logger.info(text); else this.logger.debug(text); } };
    const transport = new QQTransport(config, logger);
    const client = new CodexClient(config, logger);
    const bridge: QQBridge = new QQBridge(config, this.store.directory, transport, client, logger,
      (target, params) => this.desktop(target.scope, target.targetId, params, target.replyUserId),
      (target, url, action, maxChars) => this.inspectBrowser(target.scope, target.targetId, url, action, maxChars),
      (target, params, signal, allowExcerpt) => this.live({ ...params, scope: target.scope, target_id: target.targetId, send_to_qq: false }, signal, true, allowExcerpt),
      message => this.bridge === bridge ? this.claimPairing(message, config.appId) : undefined);
    this.bridge = bridge;
    transport.onDisconnected = (reason, willReconnect) => {
      if (this.bridge !== bridge) return;
      this.connected = false;
      this.reconnecting = willReconnect;
      this.lastError = reason;
    };
    transport.onConnected = () => {
      if (this.bridge !== bridge) return;
      this.connected = true;
      this.reconnecting = false;
      this.lastError = undefined;
    };
    client.onExit((error) => { this.lastError = error.message; });
    try { await bridge.start(); return this.status(); }
    catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      await this.stop(); throw error;
    }
  }

  async stop(): Promise<unknown> {
    const bridge = this.bridge;
    this.bridge = undefined; this.connected = false; this.reconnecting = false;
    if (bridge) await bridge.close();
    return this.status();
  }

  async configure(patch: Record<string, unknown>): Promise<unknown> {
    const bridge = this.bridge;
    const { accessBaseline, accessAppId, ...settings } = patch;
    const previous = this.store.read();
    if (settings.nativeConversations === true) throw new Error('普通 QQ 聊天使用独立会话，请通过项目会话主动派发桌面任务。');
    const changes = this.store.bindingPatch(settings, previous);
    if (previous.nativeConversations) changes.nativeConversations = false;
    if (changes.access && accessAppId !== undefined && accessAppId !== previous.appId)
      throw new Error('绑定的机器人已更改，请重新读取访问范围。');
    if (changes.access && typeof changes.access === 'object' && accessBaseline && typeof accessBaseline === 'object') {
      const baseline = accessBaseline as Record<string, unknown>;
      const fields = Object.keys(changes.access);
      const policy = ['permissionMode', 'ownerId', 'permissionUsers', 'permissionGroups'];
      if (fields.some(key => policy.includes(key) || key === 'isolateRoles')) fields.push(...policy);
      if (fields.some(key => !isDeepStrictEqual(baseline[key], (previous.access as Record<string, unknown>)[key]))) {
        throw new Error('这项访问设置已更新，请重新读取设置后再保存。');
      }
    }
    const config = this.store.preview(changes);
    const contextChanged = config.contextWindow !== previous.contextWindow;
    const restart = bridge?.requiresRestart(config);
    if (bridge && (restart || changes.access)) {
      for (const session of bridge.status().sessions) {
        if (!session.busy && !session.queued && session.contextOperation?.status !== 'running') continue;
        if (restart) throw new Error('此设置需要重新连接 QQ，请等待当前任务与排队消息处理完成后保存，或先中止任务。');
        if (session.role !== sessionRole(config, session.scope, session.peerId))
          throw new Error('权限变更涉及正在处理或排队的会话，请等任务结束后保存。');
      }
    }
    this.pairing.reconcile(previous, this.store.update(changes));
    this.liveAudio.setLocalIdleMinutes(config.live.sovits.idleMinutes);
    if (!bridge && contextChanged) {
      const sessions = new SessionStore(this.store.directory);
      for (const [key, saved] of sessions.entries()) if (key.startsWith(`${config.appId}:`) && saved.contextWindow == null && saved.contextUsage) {
        saved.contextUsage.stale = true; sessions.set(key, saved);
      }
    }
    if (bridge && !restart) { bridge.applyThreadSettings(config); return this.status(); }
    if (this.controlClient) { await this.controlClient.close(); this.controlClient = undefined; }
    if (bridge) { await this.stop(); return this.start(); }
    return this.status();
  }

  private claimPairing(message: IncomingMessage, appId: string): string | undefined {
    const code = pairingCode(message.text);
    if (!code) return;
    const current = this.store.read();
    if (current.appId !== appId) return '';
    const match = this.pairing.find(code, appId);
    if (!match) return '配对码无效或已过期。';
    const { scope, revoked } = match;
    if (scope !== 'command' && scope !== message.target.scope) return '请在配对码对应的私聊或群聊中使用。';
    const id = scope === 'group' ? message.target.targetId : message.senderId;
    if (!id || revoked.has(id)) return '此配对码无法用于当前身份，请生成新码。';
    const key = pairingLists[scope];
    if (!current.access[key].includes(id)) {
      const config = this.store.update({ access: { [key]: [...current.access[key], id] } });
      this.bridge?.applyThreadSettings(config);
    }
    return `已加入${scope === 'c2c' ? '私聊' : scope === 'group' ? '群聊' : '斜杠命令'}名单。`;
  }

  bind(): unknown {
    this.cancelBinding();
    const generation = this.bindGeneration;
    this.binding = { phase: 'starting' };
    this.stopBinding = startQrConnect({
      onQrDisplayed: (url) => { if (generation === this.bindGeneration) this.binding = { phase: 'waiting', qrUrl: url }; },
      onQrExpired: () => { if (generation === this.bindGeneration) this.binding = { phase: 'expired' }; },
      onFailure: (error) => { if (generation === this.bindGeneration) this.binding = { phase: 'failed', reason: error.message }; },
      onSuccess: (credentials) => {
        if (generation !== this.bindGeneration) return;
        const credential = credentials[0];
        if (!credential) { this.binding = { phase: 'failed', reason: '扫码未返回机器人凭据。' }; return; }
        this.binding = { phase: 'saving' };
        void this.configure({ appId: credential.appId, appSecret: credential.appSecret })
          .then(() => this.start())
          .then(() => { if (generation === this.bindGeneration) this.binding = { phase: 'bound' }; })
          .catch((error: Error) => { if (generation === this.bindGeneration) this.binding = { phase: 'failed', reason: error.message }; });
      },
    }, { displayQrCodeToConsole: false, source: 'codex' });
    return this.status();
  }

  cancelBinding(): void {
    this.bindGeneration++;
    this.stopBinding?.(); this.stopBinding = undefined;
    this.binding = { phase: 'idle' };
  }

  async unbind(): Promise<unknown> {
    this.cancelBinding(); await this.stop();
    if (process.env.QQBOT_APPID || process.env.QQBOT_SECRET) throw new Error('请先移除 QQBOT_APPID / QQBOT_SECRET 环境变量，再解绑。');
    this.pairing.reconcile(this.store.read(), this.store.update({ appId: '', appSecret: '', access: { ownerId: '' } }));
    return this.status();
  }

  async send(target: ReplyTarget, text: string, mentions?: DirectMentions): Promise<unknown> {
    if (!this.bridge || !this.connected) throw new Error('QQ 连接尚未启动。');
    await this.bridge.send(target, text, mentions); return { sent: true };
  }

  async sendFile(target: ReplyTarget, path: string, sendAs?: unknown): Promise<unknown> {
    if (!this.bridge || !this.connected) throw new Error('QQ 连接尚未启动。');
    await this.bridge.sendFile(target, path, fileSendModeSchema.parse(sendAs)); return { sent: true };
  }

  async models(): Promise<unknown> {
    const owned = !this.bridge;
    const client = this.bridge?.client || new CodexClient(this.store.read(), this.logger);
    try { await client.start(); return await client.call('model/list', {}); }
    finally { if (owned) await client.close(); }
  }

  private async controls(): Promise<CodexClient> {
    this.controlClient ||= new CodexClient(this.store.read(), this.logger);
    await this.controlClient.start(); return this.controlClient;
  }

  async account(): Promise<unknown> {
    const result = await (await this.controls()).call('account/read', { refreshToken: false });
    return { authenticated: Boolean(result.account), type: result.account?.type || null, plan: result.account?.planType || null,
      requiresOpenaiAuth: result.requiresOpenaiAuth };
  }

  async login(): Promise<unknown> { return (await this.controls()).call('account/login/start', { type: 'chatgpt' }); }

  async dispose(): Promise<void> {
    await this.browserAccess.dispose();
    this.desktopTasks.close();
    this.cancelBinding();
    await this.stop();
    await this.liveAudio.close();
    await this.controlClient?.close(); this.controlClient = undefined;
  }

  async catalog(): Promise<unknown> {
    const owned = !this.bridge;
    const client = this.bridge?.client || new CodexClient(this.store.read(), this.logger);
    try {
      await client.start();
      const config = (await client.call('config/read', { includeLayers: false })).config;
      const providers = Object.entries(config.model_providers || {}).filter(([id]) => id !== openAIHttpProvider).map(([id, item]: [string, any]) => ({ id, name: item.name || id }));
      if (!providers.some((provider) => provider.id === 'openai')) providers.unshift({ id: 'openai', name: 'OpenAI' });
      const skills = await client.call('skills/list', { cwds: [this.store.read().cwd] });
      return { providers, skills: (skills.data || []).flatMap((entry: any) => entry.skills || []).map((skill: any) => ({ name: skill.name, description: skill.description, path: skill.path, enabled: skill.enabled })) };
    } finally { if (owned) await client.close(); }
  }

  async session(scope: 'c2c' | 'group', peerId: string, action: string, settings: Record<string, unknown> = {}): Promise<unknown> {
    if (this.bridge && (action === 'reset' || action === 'compact')) this.bridge.startContextOperation(scope, peerId, action);
    else if (this.bridge) await this.bridge.manageSession(scope, peerId, action, settings);
    else if (action === 'rename') {
      const name = sessionNameSchema.parse(settings.name);
      const sessions = new SessionStore(this.store.directory);
      const key = `${this.store.read().appId}:${scope}:${peerId}`;
      const saved = sessions.get(key);
      const native = saved.threadId && saved.nativeThreadIds?.includes(saved.threadId);
      sessions.set(key, { ...saved, name, ...(native ? { sidebarPending: true } : {}) });
    } else if (action === 'configure') {
      const patch = sessionSettingsSchema.parse(settings);
      const config = this.store.read();
      if (patch.preset && !config.presets[patch.preset]) throw new Error(`预设不存在：${patch.preset}`);
      const sessions = new SessionStore(this.store.directory);
      const key = `${config.appId}:${scope}:${peerId}`;
      const saved = sessions.get(key);
      if (patch.contextWindow !== undefined && patch.contextWindow !== saved.contextWindow && saved.contextUsage) saved.contextUsage.stale = true;
      if (patch.preset !== undefined && patch.preset !== (saved.preset || '')) {
        saved.previousThreadId = saved.threadId || saved.previousThreadId;
        saved.threadId = undefined; saved.activePreset = undefined;
      }
      sessions.set(key, { ...saved, ...patch });
    } else throw new Error('请先启动 QQ 连接。');
    if (!this.bridge) {
      const saved = new SessionStore(this.store.directory).get(`${this.store.read().appId}:${scope}:${peerId}`);
      new ConversationStorage(this.store.directory, this.store.read()).saveSession({ scope, targetId: peerId }, saved.name || '', saved.threadId, saved.previousThreadId);
    }
    return this.status();
  }

  async conversation(scope: 'c2c' | 'group', peerId: string, cursor?: string, knownActiveTurnId?: string) {
    const bridge = this.bridge;
    const live = bridge?.liveConversation(scope, peerId);
    const saved = !live?.threadId ? new SessionStore(this.store.directory).get(`${this.store.read().appId}:${scope}:${peerId}`) : undefined;
    const threadId = live?.threadId || saved?.threadId;
    if (!threadId) return { threadId: null, messages: [], activities: [], turnIds: [], nextCursor: null, pending: live?.pending || [] };
    const base = bridge?.client || await this.controls();
    if (live?.native || saved?.nativeThreadIds?.includes(threadId))
      throw new Error('该聊天仍保存在 0.2.0 桌面端，请先恢复独立会话映射。');
    const client = base;
    await client.start();
    let partial = !cursor && !!knownActiveTurnId && knownActiveTurnId === live?.turnId;
    let page = await readConversation(client, threadId, cursor, partial ? 1 : undefined);
    let current = this.bridge?.liveConversation(scope, peerId);
    // The native list can lag a new turn, or advance while we await it.
    if (partial && (page.turnIds[0] !== knownActiveTurnId || current?.turnId !== knownActiveTurnId)) {
      partial = false;
      page = await readConversation(client, threadId);
      current = this.bridge?.liveConversation(scope, peerId);
    }
    if (bridge !== this.bridge || live?.threadId !== current?.threadId) throw new Error('会话已切换，请刷新消息。');
    if (!cursor && current?.threadId === threadId) {
      if (current.input && current.turnId && !page.turnIds.includes(current.turnId)) {
        page.messages.push({ ...current.input, turnId: current.turnId }); page.turnIds.unshift(current.turnId);
      }
      for (const message of current.messages) {
        const index = page.messages.findIndex((item) => item.id === message.id);
        const visible = { ...message, turnId: current.turnId };
        if (index >= 0) page.messages[index] = { ...page.messages[index]!, ...visible }; else page.messages.push(visible);
      }
      for (const activity of current.activities) {
        const index = page.activities.findIndex((item) => item.id === activity.id);
        if (index >= 0) page.activities[index] = activity; else page.activities.push(activity);
      }
    }
    if (!partial) {
      const storage = new ConversationStorage(this.store.directory, bridge?.config ?? this.store.read());
      storage.includeRestored({ scope, targetId: peerId }, threadId, page);
    }
    return { threadId, messages: page.messages, activities: page.activities, activeTurnId: current?.turnId,
      turnIds: page.turnIds, nextCursor: page.nextCursor, pending: current?.pending || [], ...(partial ? { partial: true } : {}) };
  }

  private async previewImage(scope: 'c2c' | 'group', peerId: string, path: string) {
    const config = this.store.read(); const target = { scope, targetId: peerId };
    const saved = new SessionStore(this.store.directory).get(`${config.appId}:${scope}:${peerId}`);
    if (!saved.threadId) throw new Error('会话不存在。');
    const storage = new ConversationStorage(this.store.directory, config);
    const actual = await new MediaStore(this.store.directory, config).allowedFile(path, [storage.paths(target).directory, saved.cwd || config.presets[saved.preset || config.preset]?.cwd || config.cwd]);
    if (config.sendFile.restrictPaths) storage.assertFile(target, actual);
    const types: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp' };
    const mime = types[extname(actual).toLowerCase()]; if (!mime) throw new Error('该文件类型不支持图片预览。');
    if ((await stat(actual)).size > config.vision.maxBytes) throw new Error('图片超过预览大小上限，请从存储目录查看。');
    return { name: basename(actual), dataUrl: `data:${mime};base64,${(await readFile(actual)).toString('base64')}` };
  }

  private async desktop(scope: 'c2c' | 'group', peerId: string, params: Record<string, any>, replyUserId?: string): Promise<unknown> {
    const config = this.store.read();
    if (!config.desktopControl) throw new Error('桌面会话调度已关闭，可在运行设置中开启。');
    if ((scope !== 'c2c' && scope !== 'group') || typeof peerId !== 'string') throw new Error('请先选择发起任务的 QQ 会话。');
    const sessions = new SessionStore(this.store.directory);
    const key = `${config.appId}:${scope}:${peerId}`;
    if (!sessions.entries().some(([id]) => id === key)) throw new Error('请先选择已有的 QQ 会话。');
    if (effectivePermissions(config, sessions.get(key), scope, peerId).sandbox !== 'danger-full-access') throw new Error('访问其他项目会话需要当前 QQ 会话使用完全访问权限。');
    return this.desktopTasks.action({ scope, targetId: peerId, ...(replyUserId ? { replyUserId } : {}) }, params);
  }

  private async inspectBrowser(scope: 'c2c' | 'group', peerId: string, url: string, action = 'status', maxChars?: number): Promise<unknown> {
    const config = this.store.read();
    if (!config.desktopControl) throw new Error('桌面会话与浏览器访问已关闭。');
    if (!['c2c', 'group'].includes(scope) || typeof peerId !== 'string' || typeof url !== 'string') throw new Error('需要有效的 QQ 会话和网站地址。');
    const key = `${config.appId}:${scope}:${peerId}`;
    const sessions = new SessionStore(this.store.directory);
    if (!sessions.entries().some(([id]) => id === key)) throw new Error('请先选择已有的 QQ 会话。');
    if (effectivePermissions(config, sessions.get(key), scope, peerId).sandbox !== 'danger-full-access') throw new Error('读取桌面网页需要当前 QQ 会话使用完全访问权限。');
    if (action === 'status') return this.browserAccess.inspect(url);
    if (action === 'read') return this.browserAccess.read(url, maxChars);
    throw new Error('网页操作须为 status 或 read。');
  }

  private async live(params: Record<string, any>, signal?: AbortSignal, wait = false, allowExcerpt = false): Promise<unknown> {
    const config = this.store.read();
    let target: ReplyTarget | undefined;
    if (params.scope !== undefined || params.target_id !== undefined) {
      if (!['c2c', 'group'].includes(params.scope) || typeof params.target_id !== 'string' || !params.target_id) throw new Error('需要有效的 QQ 会话目标。');
      target = { scope: params.scope, targetId: params.target_id };
      if (!new SessionStore(this.store.directory).entries().some(([key]) => key === `${config.appId}:${target!.scope}:${target!.targetId}`)) throw new Error('请先选择已有的 QQ 会话。');
    }
    const owner = `${config.appId}:${target ? `${target.scope}:${target.targetId}` : 'voice-preview'}`;
    const operation = params.action || 'status';
    const needsInternet = operation === 'create_voice' || operation === 'retry_send' || operation === 'generate' && config.live.provider !== 'sovits';
    if (needsInternet) {
      const saved = target ? new SessionStore(this.store.directory).get(`${config.appId}:${target.scope}:${target.targetId}`) : undefined;
      const permissions = target ? effectivePermissions(config, saved || {}, target.scope, target.targetId) : sessionPermissions(config, {});
      if (!permissions.networkAccess && permissions.sandbox !== 'danger-full-access') throw new Error('当前会话禁止联网，无法调用语音服务；请在会话设置中调整。');
    }
    const deliver = (id: string) => {
      if (!target) throw new Error('发送语音需要选择 QQ 接收会话。');
      const destination = target, mode = fileSendModeSchema.parse(params.send_as || 'file');
      if (!this.connected) throw new Error('请先启动 QQ 连接再发送语音。');
      return this.liveAudio.deliver(owner, id, async result => {
        if (this.store.read().appId !== config.appId) throw new Error('机器人已切换，音频保留在原目录，请重新选择接收会话。');
        await this.sendFile(destination, result.path, mode);
      }, mode);
    };
    switch (operation) {
      case 'status': return params.job_id ? this.liveAudio.get(owner, params.job_id) : { jobs: this.liveAudio.list(owner) };
      case 'cancel': return this.liveAudio.cancel(owner, params.job_id);
      case 'create_voice': return this.liveAudio.createVoice(params);
      case 'retry_send': return deliver(params.job_id);
      case 'preview': {
        const job = this.liveAudio.get(owner, params.job_id);
        if (!job.result || job.status !== 'completed') throw new Error('语音尚未生成完成。');
        return { dataUrl: `data:audio/wav;base64,${(await readFile(job.result.path)).toString('base64')}` };
      }
      case 'generate': {
        if (params.send_to_qq && (!target || !this.connected)) throw new Error('请先连接 QQ 并选择接收会话。');
        const storage = new ConversationStorage(this.store.directory, config);
        const session = target ? new SessionStore(this.store.directory).get(`${config.appId}:${target.scope}:${target.targetId}`) : undefined;
        const job = this.liveAudio.start(owner, storage.audioDirectory(target, session?.threadId), params, signal, allowExcerpt);
        if (params.send_to_qq) void deliver(job.id);
        return wait ? this.liveAudio.wait(owner, job.id) : job;
      }
      default: throw new Error('未知语音操作。');
    }
  }

  async invoke(action: string, params: Record<string, any> = {}): Promise<unknown> {
    switch (action) {
      case 'status': {
        if (params.probe === true) return { ready: true };
        if (this.bridge) {
          const update = this.bridge.refreshDesktop().catch(error => this.logger.warn('读取桌面会话状态失败：' + String(error)));
          await Promise.race([update, new Promise<void>(resolve => setTimeout(resolve, 350).unref())]);
        }
        const status = this.status();
        if (typeof params.knownRevision !== 'string') return status;
        // Heartbeat changes should not invalidate the settings and conversation list.
        const { connection, ...snapshot } = status;
        const serialized = JSON.stringify(snapshot);
        if (this.uiSnapshot?.serialized !== serialized) this.uiSnapshot = { serialized, revision: randomUUID() };
        const { revision } = this.uiSnapshot;
        return params.knownRevision === revision ? { unchanged: true, revision, connection } : { ...status, revision };
      }
      case 'pairing': {
        if (params.scope !== 'c2c' && params.scope !== 'group' && params.scope !== 'command') throw new Error('请选择配对用途。');
        const { appId, appSecret } = this.store.read();
        if (!appId || !appSecret) throw new Error('请先绑定 QQ 机器人。');
        return this.pairing.issue(appId, params.scope);
      }
      case 'live': return this.live(params);
      case 'liveCredentials': {
        if (params.provider === 'sovits') throw new Error('GPT-SoVITS 在本机运行，无需 API Key。');
        const provider = keyedSpeechProviders.find(value => value === (params.provider ?? 'openai'));
        if (!provider) throw new Error('未知语音供应商。');
        const variable = speechProviderInfo[provider].keyEnv;
        if (process.env[variable]?.trim()) throw new Error(`当前使用环境变量 ${variable}，请在本机环境中修改或移除。`);
        if (params.clear !== true && (typeof params.apiKey !== 'string' || !params.apiKey.trim())) throw new Error('请输入现有 API Key。');
        const apiKey = params.clear === true ? '' : params.apiKey.trim();
        return this.configure({ live: provider === 'openai' ? { apiKey } : { [provider]: { apiKey } } });
      }
      case 'desktopAttach': {
        const desktop = this.desktopAttachment.update(params);
        if (desktop) {
          this.desktopTasks.attach(desktop.pipePath, desktop.threadId);
          this.browserAccess.attach(desktop.browserEnvironment);
        }
        return { attached: this.desktopTasks.available };
      }
      case 'desktop': return this.desktop(params.scope, params.target_id, params);
      case 'browser': return this.inspectBrowser(params.scope, params.target_id, params.url, params.action, params.max_chars);
      case 'start': return this.start();
      case 'stop': return this.stop();
      case 'configure':
        if (params.effort === null) params.effort = undefined;
        return this.configure(params);
      case 'bind': return this.bind();
      case 'cancelBind': this.cancelBinding(); return this.status();
      case 'unbind': return this.unbind();
      case 'models': return this.models();
      case 'catalog': return this.catalog();
      case 'account': return this.account();
      case 'login': return this.login();
      case 'credentials':
        if (typeof params.appId !== 'string' || !params.appId || typeof params.appSecret !== 'string' || !params.appSecret) throw new Error('请填写 AppID 与 AppSecret。');
        await this.configure({ appId: params.appId, appSecret: params.appSecret }); return this.start();
      case 'qr': {
        if (!this.binding.qrUrl) throw new Error('暂无二维码。');
        return { dataUrl: await QRCode.toDataURL(this.binding.qrUrl, { width: 360, margin: 2 }) };
      }
      case 'session':
        if ((params.scope !== 'c2c' && params.scope !== 'group') || typeof params.target_id !== 'string' || !params.target_id) throw new Error('需要有效的会话目标。');
        if (params.action === 'queue') {
          if (!this.bridge) throw new Error('请先启动 QQ 连接。');
          return this.bridge.manageQueue({ scope: params.scope, targetId: params.target_id }, params);
        }
        if (params.action === 'automation') {
          if (!this.bridge) throw new Error('请先启动 QQ 连接。');
          return this.bridge.automation({ scope: params.scope, targetId: params.target_id }, params);
        }
        if (params.action === 'groupMembers') {
          if (!this.bridge || !this.connected) throw new Error('QQ 连接尚未启动。');
          return this.bridge.groupMembers({ scope: params.scope, targetId: params.target_id }, typeof params.cursor === 'string' ? params.cursor : undefined);
        }
        if (params.action === 'desktop') return this.desktop(params.scope, params.target_id, { ...params, action: params.operation });
        if (params.action === 'preview') {
          if (typeof params.file_path !== 'string') throw new Error('需要有效的图片路径。');
          return this.previewImage(params.scope, params.target_id, params.file_path);
        }
        if (params.action === 'history') return this.conversation(params.scope, params.target_id, params.cursor, params.knownActiveTurnId);
        if (params.action === 'rename') return this.session(params.scope, params.target_id, 'rename', { name: params.name });
        if (params.action === 'upload') {
          if (!this.bridge || !this.connected) throw new Error('QQ 连接尚未启动。');
          if (!this.bridge.status().sessions.some(session => session.scope === params.scope && session.peerId === params.target_id)) throw new Error('请先选择已有的 QQ 会话。');
          const config = this.store.read();
          const storage = new ConversationStorage(this.store.directory, config);
          return new MediaStore(this.store.directory, config).uploadChunk(storage.files({ scope: params.scope, targetId: params.target_id }, 'direct'), {
            upload_id: params.upload_id, file_name: params.file_name, file_size: params.file_size, offset: params.offset, data: params.data,
          });
        }
        if (params.action === 'sendFile') {
          if (typeof params.file_path !== 'string' || !params.file_path) throw new Error('请选择要发送的文件。');
          return this.sendFile({ scope: params.scope, targetId: params.target_id }, params.file_path, params.send_as);
        }
        if (params.action === 'send') {
          const members = params.mention_ids === undefined ? [] : params.mention_ids;
          const everyone = params.mention_everyone === undefined ? false : params.mention_everyone;
          if (!Array.isArray(members) || members.length > maxGroupMentions || !members.every(isGroupMemberId)) throw new Error('请选择有效的群成员。');
          if (typeof everyone !== 'boolean' || everyone && members.length) throw new Error('请选择 @全体成员或指定成员。');
          if ((everyone || members.length) && params.scope !== 'group') throw new Error('只有群聊支持 @成员。');
          if (typeof params.text !== 'string' || (!params.text.trim() && !everyone && !members.length)) throw new Error('请输入要发送的消息或选择要 @ 的成员。');
          try {
            return await this.send({ scope: params.scope, targetId: params.target_id }, params.text, { memberIds: [...new Set<string>(members)], everyone });
          } catch (error) {
            if (error instanceof QQDeliveryError && error.remainingText !== undefined) {
              return { sent: false, error: error.message, remaining_text: error.remainingText };
            }
            throw error;
          }
        }
        if (params.action === 'chat') {
          if (!this.bridge || !this.connected) throw new Error('请先启动 QQ 连接。');
          if (typeof params.text !== 'string' || !params.text.trim()) throw new Error('请输入消息。');
          const waiting = this.bridge.submitLocal(params.scope, params.target_id, params.text.trim());
          return { accepted: true, waiting, ...this.status() };
        }
        return this.session(params.scope, params.target_id, params.action, params.settings);
      default: throw new Error(`未知设置操作：${action}`);
    }
  }
}
