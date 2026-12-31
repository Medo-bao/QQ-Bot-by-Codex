import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { normalizePermissions } from './permissions.ts';
import { liveConfigSchema } from './gpt-live.ts';
import { speechProviderInfo, ttsProviders, type KeyedSpeechProvider, type TtsProvider } from './speech-providers.ts';
import { localSpeechStatus } from './sovits.ts';
import { autoSendGeneratedImages, imageApiCredential, imageGenerationConfigSchema, imageGenerationModels } from './image-generation.ts';

const accessMode = z.enum(['open', 'allowlist', 'disabled']);
const permissionIds = z.array(z.string().trim().max(128).refine(id => !/\s/.test(id), '每行填写一个完整的 OpenID。'))
  .default([]).transform(ids => [...new Set(ids.filter(Boolean))]);
const ownerOnly = () => ({ permissionMode: 'owner' as const, isolateRoles: true, ownerId: '', permissionUsers: [], permissionGroups: [] });
const presetSchema = z.object({
  name: z.string().default(''),
  modelProvider: z.string().default(''),
  model: z.string().default(''),
  effort: z.string().default(''),
  cwd: z.string().default(''),
  prompt: z.string().default(''),
  skills: z.array(z.string()).default([]),
  config: z.record(z.string(), z.unknown()).default({}),
});
export const configSchema = z.object({
  appId: z.string().default(''),
  appSecret: z.string().default(''),
  autoStart: z.boolean().default(true),
  cwd: z.string().default(homedir()),
  storageDir: z.string().trim().refine((value) => !value || isAbsolute(value), '会话与资源目录必须是绝对路径。').default(''),
  codexCommand: z.string().default('codex'),
  codexArgs: z.array(z.string()).default([]),
  responsesTransport: z.enum(['http', 'auto']).default('http'),
  reduceHistoryMedia: z.boolean().default(true),
  model: z.string().default(''),
  modelProvider: z.string().default(''),
  preset: z.string().default(''),
  presets: z.record(z.string(), presetSchema).default({}),
  effort: z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']).optional(),
  approvalPolicy: z.enum(['untrusted', 'on-request', 'never']).default('on-request'),
  approvalsReviewer: z.enum(['user', 'auto_review']).default('user'),
  sandbox: z.enum(['read-only', 'workspace-write', 'danger-full-access']).default('workspace-write'),
  networkAccess: z.boolean().default(true),
  webSearch: z.enum(['disabled', 'cached', 'indexed', 'live']).default('live'),
  requireMention: z.boolean().default(true),
  replyToEveryone: z.boolean().default(false),
  streaming: z.boolean().default(true),
  sendInterimReplies: z.boolean().default(true),
  messageHandling: z.enum(['queue', 'steer']).default('queue'),
  mergeQueuedText: z.boolean().default(true),
  taskFeedback: z.boolean().default(true),
  textChunkLimit: z.number().int().min(100).max(4500).default(4500),
  sessionIdleTimeout: z.union([z.literal(0), z.number().int().min(1000)]).default(1800000),
  processingTimeoutMs: z.number().int().min(1000).default(1800000),
  longTaskGrace: z.boolean().default(true),
  askTimeoutMs: z.number().int().min(1000).default(300000),
  maxQueue: z.number().int().min(1).max(100).default(20),
  historyLimit: z.number().int().min(0).max(100).default(10),
  contextWindow: z.number().int().min(0).default(0),
  desktopControl: z.boolean().default(true),
  nativeConversations: z.boolean().default(false),
  groupPrompt: z.string().default(''),
  directPrompt: z.string().default(''),
  showToolResults: z.boolean().default(false),
  debug: z.boolean().default(false),
  live: liveConfigSchema.prefault({}),
  access: z.object({
    permissionMode: z.enum(['owner', 'allowlist', 'open']).optional(),
    permissionUsers: permissionIds,
    permissionGroups: permissionIds,
    isolateRoles: z.boolean().optional(),
    ownerId: z.string().trim().max(128).refine(id => !/\s/.test(id), '请填写单个主用户 OpenID。').default(''),
    c2cMode: accessMode.default('allowlist'),
    c2cAllow: z.array(z.string()).default([]),
    groupMode: accessMode.default('disabled'),
    groupAllow: z.array(z.string()).default([]),
    commandMode: accessMode.default('open'),
    commandAllow: z.array(z.string()).default([]),
  }).prefault({}).transform(access => {
    // Upgrades keep the former switch's behavior. Only the three-way mode is authoritative.
    const permissionMode = access.permissionMode ?? (access.isolateRoles ? 'owner' : 'open');
    return { ...access, permissionMode, isolateRoles: permissionMode !== 'open' };
  }),
  media: z.object({
    enabled: z.boolean().default(true),
    maxMB: z.number().positive().max(200).default(20),
    ttlHours: z.number().min(0).default(24),
  }).prefault({}),
  vision: z.object({
    enabled: z.boolean().default(true),
    provider: z.string().default(''),
    model: z.string().default(''),
    defaultPrompt: z.string().default('Describe this image in detail.'),
    maxBytes: z.number().int().positive().default(10485760),
    maxOutputChars: z.number().int().positive().default(4096),
    timeoutMs: z.number().int().min(1000).default(120000),
  }).prefault({}),
  imageGeneration: imageGenerationConfigSchema.prefault({}),
  sendFile: z.object({
    restrictPaths: z.boolean().default(true),
    extraRoots: z.array(z.string()).default([]),
    sendPresentedFiles: z.boolean().default(true),
    maxFiles: z.number().int().min(1).max(20).default(4),
  }).prefault({}),
});
export type BotConfig = z.infer<typeof configSchema>;
type LiveConfig = BotConfig['live'];
type KeyStatus = { keyConfigured: boolean; keyFromEnvironment: boolean };
export type PublicBotConfig = Omit<BotConfig, 'appSecret' | 'live'> & { credentialsConfigured: boolean;
  imageGeneration: BotConfig['imageGeneration'] & { autoSend: boolean; keySource: ReturnType<typeof imageApiCredential>['source']; models: typeof imageGenerationModels };
  live: Omit<LiveConfig, 'apiKey' | 'sovits' | TtsProvider> & KeyStatus & {
    [Provider in TtsProvider]: Omit<LiveConfig[Provider], 'apiKey'> & KeyStatus;
  } & { sovits: LiveConfig['sovits'] & ReturnType<typeof localSpeechStatus> } };

function publicSpeechProfile<Profile extends { apiKey: string }>(profile: Profile, provider: KeyedSpeechProvider) {
  const { apiKey, ...settings } = profile;
  return { ...settings, keyConfigured: Boolean(apiKey), keyFromEnvironment: Boolean(process.env[speechProviderInfo[provider].keyEnv]?.trim()) };
}

export function dataDirectory(): string {
  return resolve(process.env.QQBOT_DATA_DIR ||
    join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'qqbot'));
}

/** JSON writes preserve unrelated values and replace the file only after a complete write. */
export function writeJson(path: string, value: unknown): void {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const content = `${JSON.stringify(value, null, 2)}\n`;
  let created = false;
  try {
    const handle = openSync(temporary, 'wx', 0o600); created = true;
    try { writeFileSync(handle, content, 'utf8'); } finally { closeSync(handle); }
    renameSync(temporary, path);
  } catch (error) {
    if (created) try { unlinkSync(temporary); } catch { /* A completed rename already removed this writer's temporary file. */ }
    throw error;
  }
}

export class ConfigStore {
  readonly path: string;
  constructor(readonly directory = dataDirectory()) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.path = join(directory, 'config.json');
  }

  read(): BotConfig {
    const raw = existsSync(this.path) ? JSON.parse(readFileSync(this.path, 'utf8')) : { access: ownerOnly() };
    return this.effective(raw);
  }

  private effective(raw: unknown): BotConfig {
    const config = normalizePermissions(configSchema.parse(raw));
    if (process.env.QQBOT_APPID && process.env.QQBOT_APPID !== config.appId) {
      Object.assign(config.access, ownerOnly());
    }
    config.appId = process.env.QQBOT_APPID || config.appId;
    config.appSecret = process.env.QQBOT_SECRET || config.appSecret;
    config.cwd = resolve(process.env.QQBOT_CWD || config.cwd);
    config.codexCommand = process.env.QQBOT_CODEX_COMMAND || config.codexCommand;
    config.live.apiKey = process.env.OPENAI_API_KEY?.trim() || config.live.apiKey;
    for (const provider of ttsProviders) {
      config.live[provider].apiKey = process.env[speechProviderInfo[provider].keyEnv]?.trim() || config.live[provider].apiKey;
    }
    return config;
  }

  // UI, QR binding and the offline CLI apply the same defaults. Existing bound
  // bots keep their settings. Never infer an owner from an allowlist or a sender.
  bindingPatch(patch: Record<string, unknown>, previous = this.read()): Record<string, unknown> {
    if (patch.appId === undefined || patch.appId === previous.appId) return patch;
    if (previous.appId) return { ...patch, access: { ...(patch.access as object), ownerId: '' } };
    if (!patch.appId) return patch;
    return { ...patch, nativeConversations: false,
      access: { isolateRoles: true, ...(patch.access as object) } };
  }

  private merge(patch: Record<string, unknown>): Record<string, unknown> {
    const raw = existsSync(this.path) ? JSON.parse(readFileSync(this.path, 'utf8')) : {};
    if (!raw.appId && !patch.appId && !raw.access) raw.access = ownerOnly();
    const merged = { ...raw, ...patch };
    if (process.env.QQBOT_APPID && !raw.appId && patch.appId === undefined) {
      // Environment-only credentials still need a local scope for the owner.
      merged.appId = process.env.QQBOT_APPID;
      raw.access = { ...raw.access, ...ownerOnly() };
      merged.access = raw.access;
    }
    delete merged.autoCompact;
    delete merged.autoCompactThreshold;
    for (const key of ['access', 'media', 'vision', 'imageGeneration', 'sendFile', 'live']) {
      if (patch[key] && typeof patch[key] === 'object') merged[key] = { ...raw[key], ...patch[key] as object };
    }
    const accessPatch = patch.access as Partial<BotConfig['access']> | undefined;
    if (accessPatch?.isolateRoles !== undefined && accessPatch.permissionMode === undefined)
      merged.access.permissionMode = accessPatch.isolateRoles ? 'owner' : 'open';
    if (raw.appId && merged.appId !== raw.appId)
      merged.access = { ...merged.access, ...ownerOnly() };
    const livePatch = patch.live as Partial<LiveConfig> | undefined;
    if (livePatch && typeof livePatch === 'object') {
      for (const provider of [...ttsProviders, 'sovits'] as const) {
        if (livePatch[provider] && typeof livePatch[provider] === 'object') {
          merged.live[provider] = { ...raw.live?.[provider], ...livePatch[provider] };
        }
      }
    }
    const config = normalizePermissions(configSchema.parse(merged));
    if (config.preset && !config.presets[config.preset]) throw new Error(`默认预设不存在：${config.preset}`);
    return { ...merged, ...config };
  }

  preview(patch: Record<string, unknown>): BotConfig {
    return this.effective(this.merge(patch));
  }

  update(patch: Record<string, unknown>): BotConfig {
    writeJson(this.path, this.merge(patch));
    return this.read();
  }

  publicConfig(current = this.read()): PublicBotConfig {
    const { appSecret, live, ...config } = current;
    const { dashscope, minimax, mimo, sovits, ...openai } = live;
    return { ...config, credentialsConfigured: Boolean(config.appId && appSecret),
      imageGeneration: { ...config.imageGeneration, models: imageGenerationModels,
        autoSend: autoSendGeneratedImages(config.imageGeneration, config.sendFile.sendPresentedFiles),
        keySource: imageApiCredential(config.imageGeneration.keyFile).source },
      live: { ...publicSpeechProfile(openai, 'openai'), dashscope: publicSpeechProfile(dashscope, 'dashscope'),
        minimax: publicSpeechProfile(minimax, 'minimax'), mimo: publicSpeechProfile(mimo, 'mimo'),
        sovits: { ...sovits, ...localSpeechStatus() } } };
  }
}
