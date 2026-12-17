import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { pluginVersion } from './version.ts';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, extname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { BotConfig } from './config.ts';
import type { Logger } from './types.ts';
import { isolateThreadInstructions } from './prompt-policy.ts';
import { botCodexHome } from './codex-home.ts';
import { rolloutUsage, type ContextUsage } from './context-usage.ts';
import { resolveRollout } from './rollout.ts';
import { refreshThreadTools, type ThreadToolSpec } from './thread-tool-cache.ts';
import { openResponsesTransport, usesDefaultChatGPT } from './responses-transport.ts';
import { ModelNetworkHealth } from './network-health.ts';

export interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: Record<string, any>;
  result?: any;
  error?: { code: number; message: string };
}

export class CodexRpcError extends Error {
  constructor(readonly response: NonNullable<RpcMessage['error']>) {
    super(`${response.message} (${response.code})`);
  }
}

export const openAIHttpProvider = 'qqbot-openai-http';
export class DesktopWriterBusy extends Error {
  constructor() { super('Codex 桌面端仍在使用这段会话。'); }
}

/** Prefer a native executable on Windows, without invoking a shell or quoting user text. */
export function codexExecutable(command: string): { command: string; prefix: string[] } {
  const runtime = process.env.CODEX_APP_RUNTIME_CLI_PATH;
  if (command === 'codex' && runtime && isAbsolute(runtime) && existsSync(runtime))
    return { command: runtime, prefix: [] };
  if (extname(command) === '.js' || extname(command) === '.mjs') return { command: process.execPath, prefix: [command] };
  if (isAbsolute(command) && !/\.(cmd|bat)$/i.test(command)) return { command, prefix: [] };
  const paths = (process.env.PATH || '').split(delimiter);
  if (process.platform === 'win32') {
    for (const directory of paths) {
      const executable = join(directory, command.replace(/\.(cmd|exe)$/i, '') + '.exe');
      if (existsSync(executable)) return { command: executable, prefix: [] };
    }
    const scriptRoots = isAbsolute(command) ? [join(command, '..')] : paths;
    for (const directory of scriptRoots) {
      const script = join(directory, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
      if (existsSync(script)) return { command: process.execPath, prefix: [script] };
    }
    throw new Error('找不到 Codex 可执行文件，请配置 codexCommand 为 codex.exe 或 @openai/codex/bin/codex.js 的绝对路径。');
  }
  return { command, prefix: [] };
}

export class CodexClient {
  private child?: ChildProcessWithoutNullStreams;
  private sequence = 0;
  private starting?: Promise<void>;
  private pending = new Map<number | string, { resolve: (result: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private notificationHandlers = new Set<(message: RpcMessage) => void>();
  private exitHandlers = new Set<(error: Error, threads: ReadonlySet<string>) => void>();
  private desktopClient?: CodexClient;
  private providerConnections = new Map<string, CodexClient>();
  private threadConnections = new Map<string, CodexClient>();
  requestHandler?: (message: RpcMessage) => Promise<unknown>;
  private closing = false;
  private runtimeHome?: string;
  private defaultModelProvider = 'openai';
  private chatConfig: Record<string, unknown> = {};
  mediaTransportActive = false;

  chatRestrictions() {
    return this.chatConfig;
  }

  async releaseTemporary(threadId: string) {
    try { await this.call('thread/unsubscribe', { threadId }); }
    finally { this.threadConnections.delete(threadId); }
  }

  constructor(private readonly config: Pick<BotConfig, 'codexCommand' | 'codexArgs' | 'cwd' | 'responsesTransport' | 'reduceHistoryMedia'> & { desktopHome?: string; desktopHistory?: string },
    private readonly logger: Logger, private readonly startupProvider?: string, readonly network = new ModelNetworkHealth()) {}

  // Native QQ threads share desktop persistence, but keep their own app-server,
  // instructions and event stream. Never point an existing bot home at the desktop.
  desktop(): CodexClient {
    if (this.config.desktopHistory || this.config.desktopHome) return this;
    if (!this.desktopClient) {
      const desktopHistory = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'));
      // The desktop must be able to resume these threads with its own provider.
      const client = new CodexClient({ ...this.config, desktopHistory }, this.logger, undefined, this.network);
      client.requestHandler = message => this.handleRequest(message);
      client.onNotification(message => this.emitNotification(message));
      client.onExit((error, threads) => {
        for (const handler of this.exitHandlers) handler(error, threads);
      });
      this.desktopClient = client;
    }
    return this.desktopClient;
  }

  generatedImageDirectory(threadId: string): string | undefined {
    return this.runtimeHome ? join(this.runtimeHome, 'generated_images', threadId) : undefined;
  }

  async refreshThreadTools(threadId: string, tools: readonly ThreadToolSpec[], options: { created?: boolean; restricted?: boolean } = {}): Promise<boolean> {
    if (!this.runtimeHome) throw new Error('Codex App Server 尚未启动。');
    return refreshThreadTools(this.threadConnections.get(threadId) || this, this.runtimeHome, threadId, tools, options);
  }

  async readContextUsage(threadId: string): Promise<ContextUsage | undefined> {
    const result = await this.call('thread/read', { threadId, includeTurns: false }, 3000);
    const path = result.thread?.path;
    if (!this.runtimeHome || typeof path !== 'string') return;
    const rollout = await resolveRollout(path, [join(this.runtimeHome, 'sessions')]);
    if (!rollout) return;
    return rolloutUsage(threadId, rollout);
  }

  onNotification(handler: (message: RpcMessage) => void): () => void {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  onExit(handler: (error: Error, threads: ReadonlySet<string>) => void): () => void {
    this.exitHandlers.add(handler);
    return () => this.exitHandlers.delete(handler);
  }

  async start(): Promise<void> {
    if (this.starting) return this.starting;
    this.closing = false;
    this.starting = this.initialize().catch((error) => { this.starting = undefined; throw error; });
    return this.starting;
  }

  private async initialize(): Promise<void> {
    const executable = codexExecutable(this.config.codexCommand);
    this.runtimeHome = this.config.desktopHome || botCodexHome(this.config.desktopHistory);
    const native = !!this.config.desktopHistory;
    const transport = (native || this.startupProvider === openAIHttpProvider) && this.config.responsesTransport === 'http' &&
      this.config.reduceHistoryMedia && usesDefaultChatGPT(this.runtimeHome, this.config.codexArgs)
      ? await openResponsesTransport(this.logger, undefined, this.network).catch(() => {
        this.logger.warn('精简历史媒体的本机连接未启动，本次沿用原连接。');
        return undefined;
      }) : undefined;
    const endpoint = transport ? `,base_url=${JSON.stringify(transport.url)}` : '';
    const env = { ...process.env, CODEX_HOME: this.runtimeHome,
      // A parent desktop process may set its own SQLite root. An independent
      // chat must use the same private home for its index and rollout files.
      CODEX_SQLITE_HOME: this.config.desktopHistory
        ? process.env.CODEX_SQLITE_HOME || this.config.desktopHistory : this.runtimeHome,
      QQBOT_BRIDGE_CHILD: '1', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
    if (transport) {
      const bypass = [process.env.NO_PROXY || process.env.no_proxy, '127.0.0.1'].filter(Boolean).join(',');
      Object.assign(env, { NO_PROXY: bypass, no_proxy: bypass });
    }
    // Plugin MCP discovery happens at server startup, before per-thread config applies.
    const args = [...executable.prefix, 'app-server', ...this.config.codexArgs,
      ...(native && transport ? ['-c', 'openai_base_url=' + JSON.stringify(transport.url)] : []),
      ...(!native && (this.config.responsesTransport !== 'auto' || this.startupProvider === openAIHttpProvider)
        ? ['-c', `model_providers.${openAIHttpProvider}={name="OpenAI",wire_api="responses",requires_openai_auth=true,supports_websockets=false${endpoint}}`] : []),
      ...(this.startupProvider ? ['-c', `model_provider=${JSON.stringify(this.startupProvider)}`] : []),
      // An unsubscribed QQ thread must release its writer and cached tools before
      // the next turn can resume it with a different access policy.
      '-c', 'thread_unload_delay_secs=0',
      '-c', 'plugins.codex-qqbot@qqbot-local.enabled=false',
      '-c', 'notify=[]',
      '-c', 'shell_environment_policy.set.PYTHONUTF8="1"',
      '-c', 'shell_environment_policy.set.PYTHONIOENCODING="utf-8"',
      '-c', 'developer_instructions=""', '-c', 'project_doc_max_bytes=0', '-c', 'personality="none"',
      '-c', 'memories.use_memories=false', '-c', 'memories.generate_memories=false'];
    let child: ChildProcessWithoutNullStreams;
    try {
      if (this.closing) throw new Error('Codex App Server 已关闭。');
      child = spawn(executable.command, args, { cwd: this.config.cwd, stdio: 'pipe', windowsHide: true, env });
    } catch (error) { transport?.close(); throw error; }
    this.mediaTransportActive = !!transport;
    if (transport) child.once('close', () => { transport.close(); this.mediaTransportActive = false; });
    this.child = child;
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      try { this.receive(JSON.parse(line)); }
      catch (error) { this.logger.warn(`Codex protocol: ${error instanceof Error ? error.message : error}`); }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => this.logger.debug(chunk.trim()));
    child.stdin.on('error', (error) => this.failed(error));
    child.on('error', (error) => {
      if (this.child === child) { this.child = undefined; this.starting = undefined; }
      this.failed(error);
    });
    child.on('exit', (code, signal) => {
      lines.close();
      if (this.child === child) {
        this.child = undefined;
        this.starting = undefined;
        this.failed(new Error(`Codex App Server 已退出 (code=${code}, signal=${signal})`));
      }
    });
    await this.call('initialize', {
      clientInfo: { name: 'codex_qqbot', title: 'QQ Bot', version: pluginVersion },
      capabilities: { experimentalApi: true },
    });
    this.notify('initialized', {});
    const settings = await this.call('config/read', { includeLayers: false });
    this.defaultModelProvider = settings.config?.model_provider || 'openai';
    // Override inherited tool sources as well as the shell. Read-only alone still permits reading the entire home.
    this.chatConfig = {
      'features.shell_tool': false, 'features.unified_exec': false, 'features.plugins': false,
      'features.apps': false, 'features.computer_use': false, 'features.browser_use': false,
      'features.multi_agent': false, 'features.image_generation': false, 'features.js_repl': false, 'tools.view_image': false,
      ...Object.fromEntries(Object.keys(settings.config?.mcp_servers || {}).map(key => [`mcp_servers.${key}.enabled`, false])),
    };
  }

  async call(method: string, params: Record<string, unknown> = {}, timeoutMs = 60000): Promise<any> {
    const threadId = typeof params.threadId === 'string' ? params.threadId : undefined;
    const owner = threadId ? this.threadConnections.get(threadId) : undefined;
    if (method !== 'thread/start' && method !== 'thread/resume') return (owner || this).request(method, params, timeoutMs);

    const selected = typeof params.modelProvider === 'string' ? params.modelProvider : '';
    const requested = selected || this.defaultModelProvider;
    let provider = requested === 'openai' && !this.config.desktopHistory && this.config.responsesTransport !== 'auto' ? openAIHttpProvider : requested;
    if (method === 'thread/resume' && threadId) {
      // Newer Codex validates the stored provider against the process configuration
      // before applying resume overrides. Read the stored provider without resuming.
      const saved = owner?.startupProvider || (await (owner || this).request('thread/read', { threadId, includeTurns: false }, timeoutMs)).thread?.modelProvider;
      if (typeof saved === 'string' && saved) {
        const logicalProvider = (value: string) => value === openAIHttpProvider ? 'openai' : value;
        // An explicit provider change continues in a fork, keeping the old thread intact.
        if (selected && logicalProvider(saved) !== logicalProvider(provider)) method = 'thread/fork';
        else provider = saved;
      }
    }
    const connection = await this.connectionFor(provider);
    const result = await connection.request(method, isolateThreadInstructions({ ...params, modelProvider: provider }), timeoutMs)
      .catch(error => {
        if (this.config.desktopHistory && error instanceof CodexRpcError && /already has an active writer/i.test(error.message))
          throw new DesktopWriterBusy();
        throw error;
      });
    if (typeof result.thread?.id === 'string') this.threadConnections.set(result.thread.id, connection);
    return result;
  }

  private async connectionFor(provider: string): Promise<CodexClient> {
    if (this.closing) throw new Error('Codex App Server 已关闭。');
    if (provider === this.defaultModelProvider) return this;
    let connection = this.providerConnections.get(provider);
    if (!connection) {
      const client = new CodexClient(this.config, this.logger, provider, this.network);
      client.requestHandler = (message) => this.handleRequest(message);
      client.onNotification((message) => this.emitNotification(message));
      client.onExit((error) => this.emitExit(error, client));
      this.providerConnections.set(provider, client);
      connection = client;
    }
    await connection.start();
    return connection;
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<any> {
    if (this.closing || !this.child || this.child.killed || !this.child.stdin.writable) return Promise.reject(new Error('Codex App Server 未启动或已关闭。'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex ${method} 请求超时`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child!.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    if (!this.closing && this.child?.stdin.writable) this.child.stdin.write(`${JSON.stringify({ method, params })}\n`);
  }

  private receive(message: RpcMessage): void {
    if (message.method && message.id !== undefined) {
      void this.answer(message);
    } else if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) pending.reject(new CodexRpcError(message.error));
      else pending.resolve(message.result);
    } else if (message.method) this.emitNotification(message);
  }

  private emitNotification(message: RpcMessage): void {
    for (const handler of this.notificationHandlers) handler(message);
  }

  private async handleRequest(message: RpcMessage): Promise<unknown> {
    if (!this.requestHandler) throw new Error(`没有请求处理器: ${message.method}`);
    return this.requestHandler(message);
  }

  private async answer(message: RpcMessage): Promise<void> {
    const child = this.child;
    let response: RpcMessage;
    try {
      response = { id: message.id, result: await this.handleRequest(message) };
    } catch (error) {
      response = { id: message.id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } };
    }
    if (!this.closing && this.child === child && child?.stdin.writable) child.stdin.write(`${JSON.stringify(response)}\n`);
  }

  private failed(error: Error): void {
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
    this.emitExit(error, this);
  }

  private emitExit(error: Error, connection: CodexClient): void {
    if (this.closing) return;
    const threads = new Set<string>();
    for (const [id, owner] of this.threadConnections) if (owner === connection) {
      threads.add(id);
      this.threadConnections.delete(id);
    }
    for (const handler of this.exitHandlers) handler(error, threads);
  }

  async close(): Promise<void> {
    this.closing = true;
    const connections = [...this.providerConnections.values()];
    if (this.desktopClient) connections.push(this.desktopClient);
    this.desktopClient = undefined;
    this.providerConnections.clear();
    this.threadConnections.clear();
    await Promise.all([this.closeProcess(), ...connections.map(connection => connection.close())]);
  }

  private async closeProcess(): Promise<void> {
    const child = this.child;
    if (!child) return;
    const done = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.stdin.end();
    const killTimer = setTimeout(() => child.kill(), 3000);
    await done;
    clearTimeout(killTimer);
    this.starting = undefined;
  }
}
