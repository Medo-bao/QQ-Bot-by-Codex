import { ApiError, MediaFileType, QQBot, contentSanitizer, errorHandler, mentionGate, messageFilter, rateLimiter, typingIndicator } from '@tencent-connect/qqbot-nodejs';
import { setTimeout as delay } from 'node:timers/promises';
import type { InlineKeyboard, InteractionEvent } from '@tencent-connect/qqbot-nodejs';
import { COMPLETE_UPLOAD_RETRY_POLICY, UPLOAD_RETRY_POLICY } from '@tencent-connect/qqbot-nodejs/protocol';
import { cacheEventId, cacheMsgId, getCachedReplyIds } from './transport/msgid-cache.ts';
import { resolveReplyTarget, sendResolvedMarkdown } from './transport/reply-target.ts';
import { ReplyLimiter } from './transport/reply-limiter.ts';
import { replyPolicy } from './transport/reply-policy.ts';
import type { BotConfig } from './config.ts';
import { pluginVersion } from './version.ts';
import { isGroupMemberId, type FileSendMode, type GroupMemberPage, type Logger, type RawAttachment, type ReplyTarget } from './types.ts';
import type { QQBotSender } from './transport/outbound-buffer.ts';
import { fileSendKind } from './media.ts';
import { referenceFromMessage, type MessageReference } from './message-reference.ts';

export interface IncomingMessage {
  target: ReplyTarget;
  senderId: string;
  senderName?: string;
  senderIsBot?: boolean;
  text: string;
  botMention?: string;
  envelope?: string;
  shouldAnswer: boolean;
  attachments: RawAttachment[];
  receivedAt?: number;
  sentAt?: number;
  contextId?: string;
  messageIndex?: string;
  reference?: MessageReference;
}

export interface IncomingInteraction {
  target: ReplyTarget;
  senderId: string;
  data: string;
}

export interface QQConnectionStatus {
  state: Exclude<QQBot['connectionState'], 'idle'>;
  heartbeatMs?: number;
  reconnectAttempts: number;
  reason?: string;
  disconnectedAt?: number;
  lastRecovery?: { at: number; durationMs: number; attempts: number };
}

export interface ChatTransport extends QQBotSender {
  connect(onMessage: (message: IncomingMessage) => Promise<void>, onInteraction: (event: IncomingInteraction) => boolean): Promise<void>;
  close(): void;
  sendFile(target: ReplyTarget, path: string, fileName: string, sendAs?: FileSendMode): Promise<unknown>;
  groupMembers?(groupId: string, cursor?: string): Promise<Omit<GroupMemberPage, 'source'>>;
  connectionStatus?(): QQConnectionStatus;
  canSendInterimReply?(target: ReplyTarget, parts: number): boolean;
  sendTaskNotice?(target: ReplyTarget, text: string): Promise<void>;
}

const mediaFileTypes = {
  image: MediaFileType.IMAGE,
  video: MediaFileType.VIDEO,
  voice: MediaFileType.VOICE,
  file: MediaFileType.FILE,
};

function voiceDurationExceeded(error: unknown): boolean {
  return error instanceof ApiError && error.httpStatus === 400 && /(?:音频|语音)时长超过限制/.test(error.bizMessage || error.message);
}

// Repeating either upload request cannot change the duration of a rejected voice clip.
for (const policy of [UPLOAD_RETRY_POLICY, COMPLETE_UPLOAD_RETRY_POLICY]) {
  const shouldRetry = policy.shouldRetry;
  policy.shouldRetry = (error, attempt) => !voiceDurationExceeded(error) && shouldRetry?.(error, attempt) !== false;
}

export class QQTransport implements ChatTransport {
  private readonly bot: QQBot;
  private readonly limiters = { c2c: new ReplyLimiter(replyPolicy.c2c), group: new ReplyLimiter(replyPolicy.group) };
  private stopping = false;
  private botUserId = '';
  private cancelConnect?: () => void;
  private reconnectAttempts = 0;
  private reconnectReason?: string;
  private retryErrorAt = 0;
  private disconnectedAt?: number;
  private lastRecovery?: QQConnectionStatus['lastRecovery'];
  private staleHeartbeatAt?: number;
  onDisconnected?: (reason: string, willReconnect: boolean) => void;
  onConnected?: () => void;

  constructor(config: BotConfig, private readonly logger: Logger) {
    this.bot = new QQBot({
      appId: config.appId,
      appSecret: config.appSecret,
      transport: 'websocket',
      userAgent: `codex-qqbot/${pluginVersion}`,
      logger,
      baseUrl: process.env.QQBOT_BASE_URL || 'https://api.bot.qq.com',
      tokenBaseUrl: process.env.QQBOT_TOKEN_BASE_URL || 'https://api.bot.qq.com',
    });
    this.bot.use(errorHandler());
    this.bot.use(messageFilter({ skipSelfEcho: false }));
    this.bot.use(rateLimiter());
    this.bot.use(mentionGate({ requireMentionInGroup: config.requireMention, passthrough: true }));
    this.bot.use(async (context, next) => {
      const message = context.message;
      if (message.kind === 'group') {
        const ids = [...(message.content || '').matchAll(/<@!?([^>]+)>/g)].map(match => match[1]);
        const mentions = message.mentions || [];
        const self = (id?: string) => Boolean(id && (id === config.appId || id === this.botUserId));
        const mentionsSelf = ids.some(self) || mentions.some(mention => mention.scope !== 'all' &&
          (mention.is_you === true || self(mention.id) || self(mention.user_openid) || self(mention.member_openid)));
        // The SDK strips appId tags. QQ may instead send a group-specific ID.
        // Quoted messages may carry a lone mention with incomplete metadata.
        // Preserve other members and @all. Compare IDs, since the SDK trims
        // whitespace between this middleware and the message callback.
        const id = /^\s*<@!?([^>]+)>/.exec(message.content)?.[1];
        if (id && id !== 'all') {
          const matches = (entry: typeof mentions[number]) => [entry.id, entry.user_openid, entry.member_openid].includes(id);
          const single = ids.length === 1 && mentions.length <= 1 && message.rawEventType === 'GROUP_AT_MESSAGE_CREATE' &&
            mentions.every(entry => entry.scope !== 'all' && entry.is_you !== false &&
              (matches(entry) || !(entry.id || entry.user_openid || entry.member_openid)));
          if (self(id) || single || mentions.some(entry => entry.is_you && matches(entry))) context.state.qqbotMention = id;
        }
        if (ids.includes('all') || mentions.some(mention => mention.scope === 'all')) {
          const decision = context.state.mention as { shouldAnswer?: boolean } | undefined;
          if (decision) decision.shouldAnswer = mentionsSelf || config.replyToEveryone;
        }
      }
      await next();
    });
    this.bot.use(contentSanitizer({ parseFaceTags: true }));
    this.bot.use(typingIndicator());
    this.bot.on('connection', (state, previous) => {
      if (previous === 'connected') this.staleHeartbeatAt = this.bot.lastHeartbeatAt;
      if (state === 'connected') {
        if (this.disconnectedAt) {
          const at = Date.now();
          this.lastRecovery = { at, durationMs: at - this.disconnectedAt, attempts: this.reconnectAttempts };
          logger.info('QQ 网关已恢复，中断 ' + this.lastRecovery.durationMs + ' ms，重连 ' + this.reconnectAttempts + ' 次');
          this.disconnectedAt = undefined;
        }
        this.reconnectAttempts = 0; this.reconnectReason = undefined; this.retryErrorAt = 0;
      }
    });
    this.bot.on('error', (error) => {
      const reason = error instanceof Error ? error.message : String(error);
      logger.error(`QQ: ${reason}`);
      if (this.stopping || !['connecting', 'resuming'].includes(this.bot.connectionState)) return;
      this.reconnectAttempts++;
      this.retryErrorAt = Date.now();
      this.reconnectReason = /"code"\s*:\s*100016|invalid appid or secret/i.test(reason)
        ? '登录凭据无效，请重新绑定机器人。' : reason.slice(0, 200);
    });
    this.bot.on('ready', (data) => {
      const id = (data as { user?: { id?: string } })?.user?.id;
      if (typeof id === 'string') this.botUserId = id;
    });
    this.bot.on('resumed', () => { if (!this.stopping) this.onConnected?.(); });
    this.bot.on('disconnected', (event) => {
      if (!this.stopping) {
        this.disconnectedAt ??= Date.now();
        if (Date.now() - this.retryErrorAt > 2000) {
          this.reconnectAttempts++;
          this.reconnectReason = event.reason?.slice(0, 200) || `连接已断开（${event.code}）`;
        }
        this.retryErrorAt = 0;
        logger.warn(`QQ 连接中断: ${event.reason || event.code}, reconnect=${event.willReconnect}`);
        this.onDisconnected?.(event.reason || String(event.code), event.willReconnect);
      }
    });
  }

  connectionStatus(): QQConnectionStatus {
    const sdkState = this.bot.connectionState;
    const state = sdkState === 'idle' ? 'disconnected' : sdkState;
    const heartbeatAt = this.bot.lastHeartbeatAt;
    const heartbeatMs = state === 'connected' && heartbeatAt !== undefined && heartbeatAt !== this.staleHeartbeatAt && this.bot.ping >= 0
      ? this.bot.ping : undefined;
    return { state, heartbeatMs, reconnectAttempts: this.reconnectAttempts, reason: this.reconnectReason,
      disconnectedAt: this.disconnectedAt, lastRecovery: this.lastRecovery };
  }

  connect(onMessage: (message: IncomingMessage) => Promise<void>, onInteraction: (event: IncomingInteraction) => boolean): Promise<void> {
    this.stopping = false;
    this.bot.on('message', async (context) => {
      const message = context.message;
      const target: ReplyTarget = {
        scope: message.kind === 'group' ? 'group' : 'c2c',
        targetId: message.kind === 'group' ? message.groupOpenid! : message.senderId,
        msgId: message.messageId,
        ...(message.kind === 'group' ? { replyUserId: message.senderId } : {}),
      };
      if (!target.targetId) return;
      const sentAt = Date.parse(message.timestamp);
      cacheMsgId(target.scope, target.targetId, target.msgId, Number.isFinite(sentAt) ? Math.min(sentAt, Date.now()) : Date.now(), message.senderId);
      const mention = context.state.mention as { shouldAnswer?: boolean } | undefined;
      const prefix = /^\s*<@!?([^>]+)>\s*/.exec(message.content);
      const botMention = prefix && prefix[1] === context.state.qqbotMention ? prefix[0] : undefined;
      try {
        await onMessage({ target, senderId: message.senderId, senderName: message.senderName, text: message.content,
          botMention, senderIsBot: message.senderIsBot || message.senderId === this.botUserId,
          shouldAnswer: mention?.shouldAnswer !== false,
          attachments: (message.attachments || []) as RawAttachment[],
          receivedAt: context.receivedAt,
          sentAt,
          messageIndex: message.msgIdx,
          reference: referenceFromMessage(message),
        });
      } catch (error) {
        this.logger.error(`QQ 消息处理失败: ${error instanceof Error ? error.message : error}`);
      }
    });
    this.bot.on('interaction', async (_context, event: InteractionEvent) => {
      const scope = event.scene === 'group' ? 'group' : 'c2c';
      const targetId = scope === 'group' ? event.group_openid : event.user_openid;
      const senderId = event.user_openid;
      const data = event.data?.resolved?.button_data;
      if (!targetId || !senderId || !data) {
        await this.bot.acknowledgeInteraction(event.id, 3);
        return;
      }
      cacheEventId(scope, targetId, event.id, senderId);
      const matched = onInteraction({ target: { scope, targetId }, senderId, data });
      await this.bot.acknowledgeInteraction(event.id, matched ? 0 : 3);
    });
    return new Promise((resolve, reject) => {
      const clearPending = () => { clearTimeout(timer); this.cancelConnect = undefined; };
      const timer = setTimeout(() => { clearPending(); this.bot.stop(); reject(new Error('QQ 网关连接超时。')); }, 30000);
      this.cancelConnect = () => { clearPending(); reject(new Error('QQ 连接已停止。')); };
      this.bot.on('ready', () => { if (!this.stopping) this.onConnected?.(); clearPending(); resolve(); });
      void this.bot.start().catch((error: Error) => {
        clearPending();
        reject(error);
        if (!this.stopping) this.onDisconnected?.(error.message, false);
      });
    });
  }

  canSendInterimReply(target: ReplyTarget, parts: number): boolean {
    if (this.stopping || this.bot.connectionState !== 'connected') return false;
    // Reserve a passive reply for the answer. After the window expires, normal QQ delivery still applies.
    const candidates = getCachedReplyIds(target.scope, target.targetId)
      .filter(entry => !target.replyUserId || entry.senderId === target.replyUserId);
    if (!candidates.length) return true;
    const limiter = this.limiters[target.scope];
    return candidates.reduce((n, entry) => n + limiter.checkLimit(entry.id).remaining, 0) > parts;
  }

  async sendTaskNotice(target: ReplyTarget, text: string): Promise<void> {
    // A progress notice must never fall back to proactive messaging or use another person's quota.
    if (this.stopping || this.bot.connectionState !== 'connected' || !target.msgId) return;
    const limiter = this.limiters[target.scope];
    const valid = getCachedReplyIds(target.scope, target.targetId).some(entry =>
      entry.kind === 'msg' && entry.id === target.msgId && (!target.replyUserId || entry.senderId === target.replyUserId));
    if (!valid || limiter.checkLimit(target.msgId).remaining <= 1) return;
    limiter.record(target.msgId);
    await sendResolvedMarkdown(this.bot, target, text);
  }

  private async sendReply<T>(target: ReplyTarget, allowEvent: boolean, send: (resolved: ReplyTarget) => Promise<T>): Promise<T> {
    const limiter = this.limiters[target.scope];
    const resolved = resolveReplyTarget(target, limiter, allowEvent);
    try { return await send(resolved); }
    catch (error) {
      // Retry a definite API rejection once. A timeout may have delivered the
      // original message already and must not cause an automatic duplicate.
      if (this.stopping || !(error instanceof ApiError)) throw error;
      const reason = error.bizMessage || error.message;
      if (resolved.msgId && error.httpStatus === 400 && /(?:msg_?id|消息\s*id)\s*(?:已(?:经)?)?过期/i.test(reason)) {
        limiter.expire(resolved.msgId);
        return send(resolveReplyTarget(target, limiter, allowEvent));
      }
      if (![200, 400].includes(error.httpStatus) || !/系统繁忙[，,]\s*请稍后重试/.test(reason)) throw error;
      await delay(750);
      if (this.stopping) throw error;
      return send(resolved);
    }
  }

  sendMarkdown(target: ReplyTarget, text: string, opts?: { keyboard?: InlineKeyboard }): Promise<unknown> {
    return this.sendReply(target, true, resolved => sendResolvedMarkdown(this.bot, resolved, text, opts));
  }

  async groupMembers(groupId: string, cursor?: string): Promise<Omit<GroupMemberPage, 'source'>> {
    const { appId, clientSecret } = this.bot.getCredentials();
    const token = await this.bot.tokenManager.getAccessToken(appId, clientSecret);
    const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
    const page = await this.bot.apiClient.request<{
      members: Array<{ member_openid: string; username?: string; bot?: boolean }>;
      next_cursor?: string;
    }>(token, 'GET', `/v2/groups/${encodeURIComponent(groupId)}/members${query}`, undefined, { timeoutMs: 5000 });
    const members = page.members.filter(member => !member.bot && isGroupMemberId(member.member_openid))
      .map(member => ({ id: member.member_openid, name: member.username?.trim() || undefined }));
    return { members, nextCursor: page.next_cursor || undefined };
  }

  openStream(target: ReplyTarget) {
    if (target.scope !== 'c2c' || !target.msgId) throw new Error('流式回复需要私聊消息 ID。');
    const resolved = resolveReplyTarget(target, this.limiters.c2c, false);
    if (!resolved.msgId) throw new Error('私聊被动回复已过期或达到次数上限，将使用普通消息回复。');
    return this.bot.openStream({ target: { scope: resolved.scope, targetId: resolved.targetId, msgId: resolved.msgId } });
  }

  sendFile(target: ReplyTarget, path: string, fileName: string, sendAs: FileSendMode = 'auto'): Promise<unknown> {
    const kind = fileSendKind(path, sendAs);
    const uploaded = this.bot.uploadMedia({ target, fileType: mediaFileTypes[kind], localPath: path, srvSendMsg: false,
      ...(kind === 'file' ? { fileName } : {}) }).catch(error => {
      if (kind === 'voice' && voiceDurationExceeded(error)) {
        throw new Error('音频超过 QQ 单条语音的时长限制。请缩短或分段后发送；需要发送完整音频时，可选择按文件发送。', { cause: error });
      }
      throw error;
    });
    return uploaded.then(async upload => {
      const creds = this.bot.getCredentials();
      const message = await this.sendReply(target, false, ({ msgId }) =>
        this.bot.mediaApi.sendMediaMessage(target.scope, target.targetId, upload.file_info, creds, { msgId }));
      return { upload, message };
    });
  }

  close(): void { this.stopping = true; this.cancelConnect?.(); this.bot.stop(); }
}
