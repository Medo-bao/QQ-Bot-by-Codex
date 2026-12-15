import { qqCommands } from '../qq-commands.ts';
import { mountChatPanel, sizeComposer, updateChatTools, updateSend } from './chat-panel.ts';
import { icon, type Icon } from './icons.ts';
import { renderTaskProgress } from './task-progress.ts';
import { renderConnection } from './connection.ts';
import { App } from '@modelcontextprotocol/ext-apps';
import { pluginVersion } from '../version.ts';
import { bindDesktopSessions } from './desktop-sessions.ts';
import { bindChatHistory, sessionKey } from './chat-history.ts';
import { renderBindingQr } from './binding-qr.ts';
import { bindLiveUi, hasLiveSettingsChanges, refreshLiveUi } from './live.ts';
import { showFeedback, showModuleBadge, type FeedbackTone } from './feedback.ts';
import { permissionPicker, closePermissionMenus } from './permissions.ts';
import { bindDirectMentions } from './direct-mentions.ts';
import type { FileSendMode } from '../types.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const mode = (window as any).__QQBOT_MODE__ as 'mcp' | 'http';
let app: App | undefined;
let state: any;
let accountReady = false;
let catalogReady = false;
let draft: any;
let savedDraft: any;
let dirty = false;
let lastQr: string | undefined;
let busy = false;
let pendingAction = '';
let draftRevision = 0;
let savingGlobal = false;
let readingSettings = false;
const changedModules = new Map<string, string[]>();
let submittedModules = new Set<string>();
let saveFeedback: { text: string; tone: FeedbackTone } | undefined;
let refreshFlight: Promise<void> | undefined;
let refreshAgain = false;
let connectionError: string | undefined;
let exited = false;
type View = 'sessions' | 'settings';
let view: View = 'sessions';
let initialSelection = true;
let selectedSession: string | undefined;
let selectedSetting: string | undefined;
const collapsedBots = new Set<string>();
try { for (const id of JSON.parse(localStorage.getItem('qqbot.sidebar.collapsed') || '[]')) collapsedBots.add(id); } catch { /* Some embedded hosts do not provide local storage. */ }
let activeSearchQuery = '';
let searchGroupCollapsed = false;
let globalPermissionPicker: ReturnType<typeof permissionPicker> | undefined;
const directMessageDrafts = new Map<string, string>();
type DirectFile = { file: File; sendAs: FileSendMode; preview?: string; path?: string; status?: string };
const directFileDrafts = new Map<string, DirectFile[]>();
let directSending = false;
const dirtySessions = new Set<string>();
const sessionEditors = new Map<string, HTMLElement>();
const contextRequests = new Map<string, any>();
type Field = { path: string; label: string; kind?: 'boolean' | 'number' | 'textarea' | 'lines' | 'select' | 'json'; options?: string[]; help?: string; wide?: boolean; list?: string; min?: number; max?: number };
const fields: Record<string, Field[]> = {
  connectionFields: [{ path: 'cwd', label: '工作目录', wide: true, help: 'Codex 执行任务与保存交付文件的位置。' }],
  accessFields: [
    { path: 'access.c2cMode', label: '私聊访问', kind: 'select', options: ['allowlist', 'open', 'disabled'] },
    { path: 'access.groupMode', label: '群聊访问', kind: 'select', options: ['disabled', 'allowlist', 'open'] },
    { path: 'access.c2cAllow', label: '允许的用户 OpenID', kind: 'lines', help: '每行一个。' },
    { path: 'access.groupAllow', label: '允许的群 OpenID', kind: 'lines', help: '每行一个。' },
    { path: 'access.commandMode', label: '斜杠命令权限', kind: 'select', options: ['open', 'allowlist', 'disabled'],
      help: '命令权限适用于已允许的 QQ 对话。' },
    { path: 'access.commandAllow', label: '命令白名单 OpenID', kind: 'lines', help: '按命令发送者的 OpenID 判断，每行一个。' },
  ],
  modelFields: [
    { path: 'modelProvider', label: '模型提供商', list: 'providers', help: '留空继承 Codex；可选择已配置的提供商。' },
    { path: 'model', label: '模型名称', list: 'models' },
    { path: 'effort', label: '推理强度', kind: 'select', options: ['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    { path: 'preset', label: '默认预设', help: '填入下方的预设 ID，留空使用普通会话。' },
  ],
  promptFields: [
    { path: 'requireMention', label: '群聊仅回复 @机器人的消息', kind: 'boolean', wide: true, help: '开启后普通群消息不触发回复；@全体成员按下方开关处理。' },
    { path: 'replyToEveryone', label: '@全体成员时回复', kind: 'boolean', wide: true, help: '默认关闭。开启后 @全体成员可触发回复；关闭时不回复仅 @全体成员的消息，同时 @机器人仍会回复。' },
    { path: 'streaming', label: '私聊流式回复', kind: 'boolean', wide: true },
    { path: 'sendInterimReplies', label: '即时发送 AI 中途回复', kind: 'boolean', wide: true,
      help: '私聊和群聊中，AI 写完一段回复就发送，任务完成后再发最终答案。无需开启工具结果或长任务提醒。' },
    { path: 'showToolResults', label: '显示工具执行结果', kind: 'boolean', wide: true, help: '将命令和工具的执行结果发到 QQ。' },
    { path: 'directPrompt', label: '私聊额外提示词', kind: 'textarea', wide: true },
    { path: 'groupPrompt', label: '群聊额外提示词', kind: 'textarea', wide: true },
    { path: 'textChunkLimit', label: '单条消息字符上限', kind: 'number' },
    { path: 'historyLimit', label: '每轮补充的群聊历史条数', kind: 'number', help: '按群持久保存，补入完整消息和机器人回复；0 表示不额外补入。回复是否触发由上方群聊开关决定。' },
  ],
  imageModeFields: [
    { path: 'imageGeneration.mode', label: '默认生图方式', kind: 'select', options: ['codex', 'api'] },
    { path: 'imageGeneration.delivery', label: '生成图发送方式', kind: 'select', options: ['inherit', 'automatic', 'manual'],
      help: '自动发图会在生成后发送到 QQ。按需发送可由工具或你本人交付图片。' },
    { path: 'imageGeneration.imageOnly', label: '图片回复不附带 AI 文字', kind: 'boolean', wide: true,
      help: '纯图片回复的配文留在插件会话。同时发出文档、压缩包等文件时保留使用说明。已经发送的中途回复不会撤回。' },
  ],
  imageApiFields: [
    { path: 'imageGeneration.model', label: 'API 生图模型', kind: 'select' },
    { path: 'imageGeneration.keyFile', label: 'OpenAI Developers 密钥文件', wide: true, help: '填入已保存的 .env.local 完整路径。留空时读取本机的 OPENAI_API_KEY。' },
  ],
  mediaFields: [
    { path: 'storageDir', label: '会话与资源存储目录', wide: true, help: '按机器人和会话分别归档聊天记录、附件及生成文件。留空使用本机数据目录下的 storage。' },
    { path: 'media.enabled', label: '接收图片与附件', kind: 'boolean', wide: true },
    { path: 'media.maxMB', label: '附件下载上限（MB）', kind: 'number' },
    { path: 'media.ttlHours', label: '附件保留时间（小时）', kind: 'number', help: '0 为永久保留。' },
    { path: 'vision.enabled', label: '启用图片理解', kind: 'boolean', wide: true },
    { path: 'vision.provider', label: '视觉模型提供商', list: 'providers', help: '留空继承对话模型。' },
    { path: 'vision.model', label: '视觉模型名称', list: 'models' },
    { path: 'vision.defaultPrompt', label: '默认图片分析提示词', kind: 'textarea', wide: true },
    { path: 'vision.maxBytes', label: '视觉输入大小上限（字节）', kind: 'number' },
    { path: 'vision.maxOutputChars', label: '图片分析回复字符上限', kind: 'number' },
    { path: 'vision.timeoutMs', label: '图片分析超时（毫秒）', kind: 'number' },
    { path: 'sendFile.sendPresentedFiles', label: '自动发送回复中的交付文件', kind: 'boolean', wide: true,
      help: '选择「跟随文件发送设置」时，此开关也控制生成图的自动发送。' },
    { path: 'sendFile.restrictPaths', label: '限制文件发送目录', kind: 'boolean', wide: true, help: '开启时隔离其他会话的归档。完全访问会话可将外部文件自动归档到当前会话后发送，受限会话仍遵守目录白名单。' },
    { path: 'sendFile.maxFiles', label: '单轮最多发送文件数', kind: 'number' },
    { path: 'sendFile.extraRoots', label: '额外允许发送的目录', kind: 'lines', wide: true, help: '工作目录和媒体目录已自动允许；每行一个绝对目录。' },
  ],
  permissionFields: [
    { path: 'approvalPolicy', label: '操作确认方式', kind: 'select', options: ['on-request', 'untrusted', 'never'] },
    { path: 'sandbox', label: '执行范围', kind: 'select', options: ['workspace-write', 'read-only', 'danger-full-access'] },
    { path: 'approvalsReviewer', label: '审批处理方式', kind: 'select', options: ['user', 'auto_review'] },
    { path: 'networkAccess', label: '允许命令联网', kind: 'boolean', wide: true },
  ],
  runtimeFields: [
    { path: 'responsesTransport', label: 'OpenAI 模型连接方式', kind: 'select', options: ['http', 'auto'], help: '默认使用 HTTP 流式，避免 WebSocket 连接反复超时后才开始回复；自定义模型提供商保持原连接方式。' },
    { path: 'reduceHistoryMedia', label: '精简历史媒体', kind: 'boolean', wide: true,
      help: '使用 ChatGPT 登录和默认 HTTP 连接时，通过本机转发精简旧图片、音视频，保留本轮附件、工具结果、历史文字和原文件。需要逐张对比旧图时可引用原消息或关闭此项。' },
    { path: 'autoStart', label: '随 Codex 启动 QQ Bot', kind: 'boolean', wide: true, help: '默认开启：插件加载后自动连接已绑定的机器人。手动停止后，状态刷新不会重新启动连接。' },
    { path: 'webSearch', label: '网页搜索', kind: 'select', options: ['live', 'cached', 'indexed', 'disabled'] },
    { path: 'contextWindow', label: '默认上下文长度（Tokens）', kind: 'number', min: 0, help: '0 跟随 Codex 模型配置，例如可设置 128000。保存后下次回复生效；请勿超过模型支持的上限，实际可用容量以返回统计为准。' },
    { path: 'desktopControl', label: '允许访问 Codex 桌面会话与网页', kind: 'boolean', wide: true, help: '允许完全访问的 QQ 会话在本机项目中新建 Codex 会话、向已有会话派发任务、只读查看内置浏览器网页和检查登录状态。已有会话保留原设置，网页访问保留原生账号和网站权限校验。' },
    { path: 'sessionIdleTimeout', label: '空闲会话回收（毫秒）', kind: 'number', min: 0, help: '填 0 可关闭闲置回收，默认 30 分钟。' },
    { path: 'messageHandling', label: '消息处理方式', kind: 'select', options: ['queue', 'steer'],
      help: '插话会把同一发起人的新消息补充到当前任务。群里其他人的消息按队列处理。' },
    { path: 'mergeQueuedText', label: '合并排队中的连续文字', kind: 'boolean', wide: true, help: '排队模式下，同一人 3 秒内连续发来的纯文字合并处理，最多 4 条。首条任务立即执行，引用、附件和本机消息单独处理。' },
    { path: 'taskFeedback', label: 'QQ 排队与长任务提醒', kind: 'boolean', wide: true, help: '显示排队位置。任务运行满 60 秒仍无回复时提醒一次，可用 /bot-status 查看进度。' },
    { path: 'processingTimeoutMs', label: '单次任务超时（毫秒）', kind: 'number' },
    { path: 'askTimeoutMs', label: '问题与审批等待时间（毫秒）', kind: 'number' },
    { path: 'maxQueue', label: '会话任务上限（含执行中）', kind: 'number' },
    { path: 'debug', label: '记录调试日志', kind: 'boolean', wide: true },
  ],
  advancedFields: [{ path: 'codexCommand', label: 'Codex 可执行文件', wide: true }, { path: 'codexArgs', label: 'App Server 附加启动参数', kind: 'lines', wide: true, help: '每行一个参数。' }],
};
const labels: Record<string, string> = { '': '跟随默认', http: 'HTTP 流式（稳定优先）', auto: '由 Codex 自动选择', enabled: '允许', live: '实时搜索', cached: '缓存搜索', indexed: '索引搜索', allowlist: '仅白名单', open: '开放', disabled: '关闭', 'on-request': '由 Codex 请求确认', untrusted: '不可信操作需要确认', never: '不请求确认', user: '由我批准', auto_review: 'Codex 自动审核', 'workspace-write': '可写工作目录', 'read-only': '只读', 'danger-full-access': '完全访问' };
labels.codex = 'Codex 内置';
labels.api = 'OpenAI 图片 API';
labels.inherit = '跟随文件发送设置';
labels.automatic = '自动发图';
labels.manual = '按需发图';
labels.queue = '排队';
labels.steer = '插话';
const get = (object: any, path: string): any => path.split('.').reduce((value, key) => value?.[key], object);
const set = (object: any, path: string, value: any) => { const keys = path.split('.'); const final = keys.pop()!; const owner = keys.reduce((value, key) => value[key] ||= {}, object); owner[final] = value; };
const settingPaths = new Map<string, string[]>();
for (const [container, specs] of Object.entries(fields)) {
  const module = $(container).closest<HTMLElement>('.tab')!.id.slice(4);
  settingPaths.set(module, [...(settingPaths.get(module) || []), ...specs.map(spec => spec.path)]);
}
settingPaths.get('models')!.push('presets');
const connectionActions = {
  start: ['启动', '连接中…', 'QQ Bot 已连接'],
  stop: ['停止', '正在停止…', 'QQ 连接已停止'],
  bind: ['手机 QQ 扫码', '正在获取二维码…', ''],
  cancelBind: ['取消扫码', '正在取消…', '已取消扫码'],
  unbind: ['解绑', '正在解绑…', '已解除绑定'],
  login: ['登录 Codex', '正在请求登录…', ''],
  shutdown: ['退出后台服务', '正在退出…', '后台已退出'],
} as const;

async function api(action: string, payload: any = {}): Promise<any> {
  if (mode === 'mcp') {
    const result = await app!.callServerTool({ name: 'qqbot_ui', arguments: { action, payload } });
    const value: any = result.structuredContent || JSON.parse((result.content?.find((item: any) => item.type === 'text') as any)?.text || '{}');
    if (result.isError) throw new Error(value.error || '操作失败');
    return value;
  }
  const readOnly = ['status', 'models', 'catalog', 'account', 'qr'].includes(action) && !Object.keys(payload).length;
  const response = await fetch(`/api/${action}`, readOnly ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || '操作失败');
  return value;
}

function updateChanges(): void {
  changedModules.clear();
  for (const [module, paths] of settingPaths) {
    const changed = paths.filter(path => {
      const value = get(draft, path), previous = get(savedDraft, path);
      if (path === 'effort' && !value && !previous) return false;
      return JSON.stringify(value) !== JSON.stringify(previous);
    });
    if (changed.length || $(`tab-${module}`).querySelector('[data-field]:invalid')) changedModules.set(module, changed);
  }
  dirty = changedModules.size > 0;
}

function markDirty(): void {
  draftRevision++;
  saveFeedback = undefined;
  if (!savingGlobal) submittedModules.clear();
  updateChanges();
  renderImageMode();
  globalPermissionPicker?.refresh();
  updateHeader();
}

const { chatRecord, loadConversation, renderChatMessages } = bindChatHistory({
  api, submitChat, getApp: () => app, isSelected: key => selectedSession === key,
  sessionFor: key => state.sessions.find((item: any) => sessionKey(item) === key),
});
const sessionScope = (session: any): string => session.scope === 'group' ? '群聊' : '私聊';
const sessionIdentity = (session: any): string => `${sessionScope(session)} · ${session.peerId}`;
function sessionTitle(session: any): string {
  const name: string = session.name || session.peerId;
  return /^[a-f\d]{20,}$/i.test(name) ? `${sessionScope(session)} · ${name.slice(-6)}` : name;
}
function lastSessionKey(): string { return 'qqbot.lastSession.' + state.config.appId; }
const compactLayout = matchMedia('(max-width: 680px)');
const { openDesktopSessions, refreshDesktopJobs } = bindDesktopSessions({
  api, sessionTitle, sessionFor: key => state.sessions.find((item: any) => sessionKey(item) === key),
});
const awaitingReply = (session: any): boolean => state.pending?.some((item: any) => item.target.scope === session.scope && item.target.targetId === session.peerId);
const directMentions = bindDirectMentions((target_id, cursor) => api('session', {
  action: 'groupMembers', scope: 'group', target_id, cursor,
}), updateDirectSend);

function updateHeader(): void {
  const button = $<HTMLButtonElement>('headerAction');
  const working = savingGlobal || readingSettings || busy;
  button.hidden = view === 'settings' && (!dirty || selectedSetting === 'live');
  button.disabled = working || view === 'settings' && (!dirty || exited);
  const title = view === 'settings' ? savingGlobal ? '保存中…' : '保存' : state?.config.credentialsConfigured ? '刷新' : '绑定';
  if (button.title !== title) {
    button.title = title;
    button.setAttribute('aria-label', title);
    button.innerHTML = icon(view === 'settings' ? 'check' : title === '刷新' ? 'refresh' : 'plus');
  }
  const save = $<HTMLButtonElement>('save'), reload = $<HTMLButtonElement>('reload');
  save.disabled = working || !dirty || exited;
  save.textContent = savingGlobal ? '保存中…' : '保存设置';
  save.setAttribute('aria-busy', String(savingGlobal));
  reload.disabled = working || exited;
  reload.textContent = readingSettings ? '读取中…' : dirty ? '放弃修改' : '重新读取';
  reload.setAttribute('aria-busy', String(readingSettings));
  const status = savingGlobal ? { text: '正在保存设置…', tone: 'pending' as const }
    : readingSettings ? { text: '正在读取设置…', tone: 'pending' as const }
      : saveFeedback || (dirty ? { text: `${changedModules.size} 项设置有未保存的修改`, tone: 'pending' as const }
        : { text: '设置保存在本机', tone: 'info' as const });
  showFeedback($('saveStatus'), status.text, status.tone);
  for (const module of settingPaths.keys()) {
    if (savingGlobal && submittedModules.has(module)) showModuleBadge(module, '保存中', 'pending');
    else if (saveFeedback?.tone === 'error' && submittedModules.has(module)) showModuleBadge(module, '保存失败', 'error');
    else if (changedModules.has(module)) showModuleBadge(module, '未保存', 'pending');
    else if (saveFeedback?.tone === 'success' && submittedModules.has(module)) showModuleBadge(module, '已保存', 'success');
    else showModuleBadge(module, '');
  }
  const phase = state?.binding?.phase;
  const ready = state?.config.credentialsConfigured;
  const unavailable: Record<string, boolean> = {
    start: !ready || Boolean(state?.connected || state?.reconnecting), stop: !state?.running,
    bind: phase === 'starting' || phase === 'saving',
    cancelBind: !['starting', 'waiting', 'saving'].includes(phase), unbind: !ready,
  };
  $<HTMLButtonElement>('issuePairing').disabled = working || exited || !ready;
  for (const [name, [label, pending]] of Object.entries(connectionActions)) {
    const control = $<HTMLButtonElement>(name);
    control.disabled = working || exited || Boolean(unavailable[name]);
    control.textContent = pendingAction === name ? pending : name === 'bind' && phase === 'waiting' ? '刷新二维码' : label;
    control.setAttribute('aria-busy', String(pendingAction === name));
  }
}

function showDetail(tab?: string): void {
  const wasSessionOpen = document.body.dataset.sessionOpen === 'true';
  document.querySelectorAll<HTMLElement>('.tab').forEach((section) => { section.hidden = section.id !== `tab-${tab}`; });
  $('emptyDetail').hidden = Boolean(tab);
  $('detailContent').hidden = !tab;
  $('detailFooter').hidden = !tab || tab === 'sessions' || tab === 'live';
  $('sessionTopbar').hidden = tab !== 'sessions';
  $('panelName').hidden = tab === 'sessions';
  document.body.dataset.detailOpen = String(Boolean(tab));
  document.body.dataset.sessionOpen = String(tab === 'sessions');
  document.querySelector<HTMLElement>('.connection-actions')!.hidden = tab !== 'connection';
  if (tab === 'connection' && !accountReady) void account();
  if ((tab === 'models' || tab === 'media') && !catalogReady) void catalog();
  if (tab === 'live') refreshLiveUi(state);
  if (!tab) {
    const needsBinding = view === 'sessions' && !state?.config.credentialsConfigured;
    $('emptyDetailText').textContent = needsBinding ? '连接 QQ Bot' : view === 'sessions' ? '打开一段会话' : '设置';
    $('emptyHint').textContent = needsBinding ? '用手机 QQ 扫码绑定机器人，开始第一段会话。'
      : view === 'settings' ? '在侧栏选择要调整的项目。' : state?.sessions?.length ? '从侧栏选择会话，或按 Ctrl K 搜索。' : '收到 QQ 消息后，会话会显示在这里。';
    $('emptyAction').hidden = !needsBinding;
    $('emptyAction').textContent = '前往绑定';
  }
  const key = ($('sessions').firstElementChild as HTMLElement | null)?.dataset.session;
  if (tab === 'sessions' && !wasSessionOpen && key) renderChatMessages(key);
}

function setView(next: View): void {
  view = next; document.body.dataset.view = view;
  document.querySelectorAll<HTMLButtonElement>('[data-view-button]').forEach((button) => button.setAttribute('aria-selected', String(button.dataset.viewButton === view)));
  $('botList').hidden = view !== 'sessions'; $('settingsNavigation').hidden = view !== 'settings';
  const search = $<HTMLInputElement>('listSearch');
  search.value = ''; search.placeholder = view === 'sessions' ? '搜索会话' : '搜索设置'; search.setAttribute('aria-label', search.placeholder);
  if (view === 'sessions') showDetail(selectedSession ? 'sessions' : undefined);
  else {
    if (!selectedSetting && !compactLayout.matches) selectedSetting = 'connection';
    showDetail(selectedSetting);
    document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach(button => button.setAttribute('aria-selected', String(button.dataset.tab === selectedSetting)));
  }
  renderCollection(); updateHeader();
}

function selectSetting(tab: string): void {
  selectedSetting = tab;
  $('manageBot').setAttribute('aria-pressed', String(tab === 'connection'));
  if (view !== 'settings') setView('settings');
  else showDetail(tab);
  document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((button) => button.setAttribute('aria-selected', String(button.dataset.tab === tab)));
  $('detailContent').scrollTop = 0;
  updateHeader();
}

function listRow(title: string, subtitle: string, meta: string, selected: boolean, active: boolean, clicked: () => void): HTMLButtonElement {
  const row = document.createElement('button'); row.className = 'list-row session-row'; row.dataset.selected = String(selected); row.dataset.busy = String(active); row.setAttribute('aria-pressed', String(selected)); row.title = `${title}\n${subtitle}`;
  const body = document.createElement('span'); body.className = 'row-body';
  const name = document.createElement('span'); name.className = 'row-title'; name.textContent = title;
  const status = document.createElement('span'); status.className = 'row-meta'; status.textContent = meta;
  body.append(name); row.append(body, status); row.onclick = clicked;
  return row;
}

function renderCollection(): void {
  if (!state) return;
  const query = $<HTMLInputElement>('listSearch').value.trim().toLowerCase();
  if (query !== activeSearchQuery) { activeSearchQuery = query; searchGroupCollapsed = false; }
  const binding = state.binding?.phase;
  const pending = ['starting', 'waiting', 'saving'].includes(binding);
  const subtitle = state.config.appId ? `AppID ${state.config.appId}` : '尚未绑定 · 使用手机 QQ 扫码连接';
  const botMatches = `QQ Bot ${subtitle}`.toLowerCase().includes(query);
  const matches = renderSessions(botMatches);
  $('botGroup').hidden = !botMatches && !matches;
  $('noMatchingSessions').hidden = botMatches || Boolean(matches);
  const expanded = query ? !searchGroupCollapsed : !collapsedBots.has(state.config.appId || 'unbound');
  $('toggleBotGroup').setAttribute('aria-expanded', String(expanded));
  const connectionLabel = state.connected ? '已连接' : state.reconnecting ? '正在重新连接' : pending ? '等待扫码' : '未连接';
  $('toggleBotGroup').title = `${subtitle} · ${connectionLabel}`;
  $('sessionList').hidden = !expanded;
  $('botSessionCount').textContent = String(matches);
  $('botGroupStatus').dataset.active = String(Boolean(state.connected || pending));
  $('botGroupStatus').title = connectionLabel;
  $('manageBot').setAttribute('aria-pressed', String(view === 'settings' && selectedSetting === 'connection'));
  $('collectionSummary').textContent = query ? `${matches} 个匹配会话` : '';
  let count = 0;
  document.querySelectorAll<HTMLButtonElement>('#settingsNavigation [data-tab]').forEach((button) => {
    const text = [...button.children].filter(child => !child.classList.contains('settings-module-state')).map(child => child.textContent).join(' ');
    button.hidden = !text.toLowerCase().includes(query); if (!button.hidden) count++;
  });
  if (view === 'settings') $('collectionSummary').textContent = query ? `${count} 项匹配设置` : '';
}

function emptyList(container: HTMLElement, text: string): void {
  const message = document.createElement('p'); message.className = 'list-empty'; message.textContent = text; container.append(message);
}

function field(spec: Field, object: any, changed: () => void): HTMLElement {
  const label = document.createElement('label');
  label.className = `field ${spec.wide ? 'wide' : ''} ${spec.kind === 'boolean' ? 'toggle' : ''}`;
  const title = document.createElement('span'); title.textContent = spec.label; label.append(title);
  let input: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  if (['textarea', 'lines', 'json'].includes(spec.kind || '')) input = document.createElement('textarea');
  else if (spec.kind === 'select') {
    input = document.createElement('select');
    for (const value of spec.options || []) { const option = document.createElement('option'); option.value = value; option.textContent = labels[value] || value; input.append(option); }
  } else { input = document.createElement('input'); input.type = spec.kind === 'boolean' ? 'checkbox' : spec.kind === 'number' ? 'number' : 'text'; }
  input.setAttribute('data-field', spec.path);
  if (spec.min !== undefined) { input.setAttribute('min', String(spec.min)); input.setAttribute('required', ''); }
  if (spec.max !== undefined) input.setAttribute('max', String(spec.max));
  if (spec.list) input.setAttribute('list', spec.list);
  const value = get(object, spec.path);
  if (spec.kind === 'boolean') (input as HTMLInputElement).checked = Boolean(value);
  else input.value = spec.kind === 'lines' ? (value || []).join('\n') : spec.kind === 'json' ? JSON.stringify(value || {}, null, 2) : String(value ?? '');
  input.addEventListener('input', () => {
    try {
      const value = spec.kind === 'boolean' ? (input as HTMLInputElement).checked : spec.kind === 'number' ? Number(input.value)
        : spec.kind === 'lines' ? input.value.split(/\r?\n/).map((item) => item.trim()).filter(Boolean) : spec.kind === 'json' ? JSON.parse(input.value) : input.value;
      input.setCustomValidity(''); set(object, spec.path, value); changed();
    } catch { input.setCustomValidity('请输入合法的 JSON。'); changed(); }
  });
  label.append(input);
  if (spec.help) { const help = document.createElement('small'); help.textContent = spec.help; label.append(help); }
  return label;
}

function renderImageMode(): void {
  const settings = draft.imageGeneration;
  const useApi = settings?.mode === 'api';
  if (useApi && state?.config.imageGeneration?.mode !== 'api') $<HTMLDetailsElement>('imageApiOptions').open = true;
  const autoSend = settings?.delivery === 'automatic' || (settings?.delivery || 'inherit') === 'inherit' && draft.sendFile?.sendPresentedFiles;
  const help = useApi ? 'API 生图使用下方的模型和密钥，按 API 用量计费。' : '内置生图使用当前 Codex 登录和可用工具。';
  showFeedback($('imageModeHelp'), `${help} ${autoSend ? '生成图将自动发到 QQ。' : '生成图按需发送。'} 保存后从下一轮生效。`);
  const keyFile = settings?.keyFile?.trim() || '';
  const saved = state?.config.imageGeneration;
  if (keyFile !== (saved?.keyFile || '')) showFeedback($('imageKeyStatus'), '保存后检查密钥来源。', 'pending');
  else if (saved?.keySource === 'file') showFeedback($('imageKeyStatus'), '已读取本机密钥文件。', 'success');
  else if (saved?.keySource === 'environment') showFeedback($('imageKeyStatus'), '已读取本机的 OPENAI_API_KEY。', 'success');
  else showFeedback($('imageKeyStatus'), keyFile ? '密钥文件无法读取，或文件内没有 OPENAI_API_KEY。'
    : '尚未找到 API 密钥。可填入 OpenAI Developers 保存的文件路径。', 'error');
}

function renderForm(): void {
  for (const [container, specs] of Object.entries(fields)) $(container).replaceChildren(...specs.map((spec) => field(
    spec.path === 'imageGeneration.model' ? { ...spec, options: draft.imageGeneration?.models || [] } : spec, draft, markDirty)));
  if (draft.imageGeneration?.mode === 'api') $<HTMLDetailsElement>('imageApiOptions').open = true;
  renderImageMode();
  globalPermissionPicker = permissionPicker(draft, $('tab-runtime'), markDirty);
  $('globalPermissions').replaceChildren(globalPermissionPicker.element);
  renderPresets();
}

function renderPresets(): void {
  $('presets').replaceChildren();
  for (const [id, value] of Object.entries(draft.presets || {})) {
    const preset = value as any;
    const card = document.createElement('div'); card.className = 'preset-card';
    const head = document.createElement('div'); head.className = 'card-head';
    const name = document.createElement('strong'); name.textContent = id;
    const remove = document.createElement('button'); remove.textContent = '删除'; remove.className = 'danger';
    remove.onclick = () => { delete draft.presets[id]; if (draft.preset === id) { draft.preset = ''; renderForm(); } else renderPresets(); markDirty(); };
    head.append(name, remove); card.append(head);
    const grid = document.createElement('div'); grid.className = 'fields';
    const specs: Field[] = [
      { path: 'name', label: '显示名称' }, { path: 'model', label: '模型', list: 'models' }, { path: 'modelProvider', label: '提供商', list: 'providers' },
      { path: 'effort', label: '推理强度', kind: 'select', options: ['', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
      { path: 'cwd', label: '工作目录覆盖', wide: true }, { path: 'prompt', label: '预设提示词', kind: 'textarea', wide: true },
      { path: 'skills', label: '技能名称', kind: 'lines', wide: true, help: '每行一个；会在新会话的首次请求中注入。' },
      { path: 'config', label: 'Codex 会话配置覆盖（JSON）', kind: 'json', wide: true },
    ];
    grid.append(...specs.map((spec) => field(spec, preset, markDirty))); card.append(grid); $('presets').append(card);
  }
  if (!Object.keys(draft.presets || {}).length) empty($('presets'), '还没有自定义预设。');
}

function empty(container: HTMLElement, text: string): void { const element = document.createElement('div'); element.className = 'empty'; element.textContent = text; container.append(element); }

async function action(name: string, payload: any = {}, success?: string): Promise<any> {
  if (busy) return;
  busy = true;
  pendingAction = name;
  const labels = connectionActions[name as keyof typeof connectionActions];
  $('error').textContent = '';
  showFeedback($('feedback'), labels?.[1] || '', 'pending');
  updateHeader();
  try {
    const result = await api(name, payload);
    showFeedback($('feedback'), name === 'start' && result.reconnecting ? '' : success || labels?.[2] || '', 'success');
    if (name === 'shutdown') exited = true;
    else { exited = false; await refresh(); }
    return result;
  } catch (error) {
    showFeedback($('feedback'), '');
    $('error').textContent = error instanceof Error ? error.message : String(error);
  } finally { busy = false; pendingAction = ''; updateHeader(); }
}

function renderPeers(): void {
  $('peers').replaceChildren();
  const allowedBy = (mode: string, list: string[], id: string) => mode === 'open' || mode === 'allowlist' && list.includes(id);
  for (const [target, value] of Object.entries(state.observedPeers || {})) {
    const info = value as any;
    const card = document.createElement('div'); card.className = 'peer-card';
    const access = state.config.access;
    const groupId = target.startsWith('group:') ? target.slice(6) : '';
    const reason = info.allowed ? '已允许' : groupId && access.groupMode === 'disabled' ? '群聊访问已关闭'
      : groupId && access.groupMode === 'allowlist' && !access.groupAllow.includes(groupId) ? '此群不在允许列表'
      : !groupId && access.c2cMode === 'disabled' ? '私聊访问已关闭' : '发起人不在允许列表';
    const text = document.createElement('p'); text.textContent = `${target} · 用户 ${info.senderId} · ${reason}`; text.className = 'mono'; card.append(text);
    const allow = document.createElement('button'); allow.textContent = '允许此用户';
    if (allowedBy(draft.access.c2cMode, draft.access.c2cAllow, info.senderId)) {
      allow.disabled = true;
      allow.textContent = allowedBy(access.c2cMode, access.c2cAllow, info.senderId) ? '已允许' : '待保存';
    }
    allow.onclick = () => { draft.access.c2cAllow = [...new Set([...draft.access.c2cAllow, info.senderId])]; if (draft.access.c2cMode === 'disabled') draft.access.c2cMode = 'allowlist'; renderForm(); markDirty(); renderPeers(); };
    card.append(allow);
    if (target.startsWith('group:')) {
      const group = document.createElement('button'); group.textContent = '允许此群';
      if (allowedBy(draft.access.groupMode, draft.access.groupAllow, groupId)) {
        group.disabled = true;
        group.textContent = allowedBy(access.groupMode, access.groupAllow, groupId) ? '已允许' : '待保存';
      }
      group.onclick = () => { draft.access.groupAllow = [...new Set([...draft.access.groupAllow, groupId])]; draft.access.groupMode = 'allowlist'; renderForm(); markDirty(); renderPeers(); };
      card.append(group);
    }
    $('peers').append(card);
  }
  if (!$('peers').children.length) empty($('peers'), '连接后向机器人发送消息，来源会显示在这里。');
}

function renderSessions(botMatches?: boolean): number {
  const focused = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('.session-row')?.dataset.sessionKey;
  $('sessionList').replaceChildren();
  const query = $<HTMLInputElement>('listSearch').value.trim().toLowerCase();
  const showAll = botMatches ?? `QQ Bot ${state.config.appId || ''}`.toLowerCase().includes(query);
  let matches = 0;
  for (const session of state.sessions || []) {
    const key = sessionKey(session);
    const title = sessionTitle(session);
    if (showAll || `${title} ${sessionIdentity(session)} ${effectiveModel(session)} ${session.activePreset || ''}`.toLowerCase().includes(query)) {
      const status = awaitingReply(session) ? '等待回答' : session.task?.waiting ? '排队 ' + session.task.waiting
        : session.readingReply ? '语音生成中' : session.busy ? '回复中' : session.queued ? '准备中' : '';
      const row = listRow(title, `${sessionIdentity(session)} · ${effectiveModel(session)}`, status, key === selectedSession, session.busy, () => {
        selectedSession = key;
        try { localStorage.setItem(lastSessionKey(), key); } catch { /* Storage can be disabled in the host. */ }
        showDetail('sessions'); renderCollection();
      });
      const scope = document.createElement('span'); scope.className = 'session-scope';
      scope.innerHTML = icon(session.scope === 'group' ? 'group' : 'user');
      scope.setAttribute('aria-label', sessionScope(session));
      row.prepend(scope);
      row.dataset.sessionKey = key; $('sessionList').append(row); matches++;
    }
    if (key === selectedSession && view === 'sessions') renderChat(session);
  }
  if (!$('sessionList').children.length) emptyList($('sessionList'), query ? '没有匹配的会话' : state.config.credentialsConfigured ? '收到 QQ 消息后，会话会显示在这里' : '绑定机器人后，会话会显示在这里');
  if (selectedSession && !(state.sessions || []).some((session: any) => sessionKey(session) === selectedSession)) {
    selectedSession = undefined; $('sessions').replaceChildren(); if (view === 'sessions') showDetail();
  }
  if (focused) Array.from($('sessionList').querySelectorAll<HTMLButtonElement>('.session-row')).find(row => row.dataset.sessionKey === focused)?.focus({ preventScroll: true });
  return matches;
}

function effectiveModel(session: any): string {
  const settings = session.settings || session;
  const model = settings.model && settings.model !== '(Codex default)' ? settings.model : '';
  return model || state.config.presets?.[settings.preset || state.config.preset]?.model || state.config.model || 'Codex 默认模型';
}

function renderChat(session: any): void {
  const key = sessionKey(session);
  const record = chatRecord(key);
  const current = $('sessions').firstElementChild as HTMLElement | null;
  if (current?.dataset.session !== key) {
    const latest = () => state.sessions.find((item: any) => sessionKey(item) === key) || session;
    mountChatPanel(key, record.draft, {
      rename: () => openRenameSession(latest()),
      settings: section => {
        openSessionSettings(latest());
        if (!section) return;
        const body = $('sessionSettingsBody');
        const inherited = body.querySelector<HTMLInputElement>('[data-field="followGlobal"]');
        const control = section === 'context' ? body.querySelector<HTMLElement>('#compactContext')
          : inherited?.checked ? inherited : body.querySelector<HTMLElement>('[data-field="' + section + '"]');
        control?.scrollIntoView({ block: 'center' });
        control?.focus({ preventScroll: true });
      },
      direct: () => openDirectMessage(key),
      projects: () => void openDesktopSessions(key),
      send: () => submitChat(latest()),
      stop: async () => {
        const pending = new Set(record.optimistic.map(item => item.id));
        const result = await action('session', { scope: session.scope, target_id: session.peerId, action: 'stop' }, '已请求中止');
        if (result) { record.optimistic = record.optimistic.filter(item => !pending.has(item.id)); renderChatMessages(key); }
      },
      draft: text => {
        record.draft = text; record.draftRevision++;
        updateSend(state.connected, Boolean(record.sending), text);
      },
      scroll: (top, follow) => { record.scrollTop = top; record.followLatest = follow; },
      modelList: async () => {
        if (!catalogReady) await catalog();
        return Array.from($<HTMLDataListElement>('models').options, option => option.value);
      },
      modelDefaults: () => latest().settings || latest(),
      updateModel: async (model, effort) => {
        if (dirtySessions.has(key)) throw new Error('会话设置还有未保存的修改，请先保存或放弃。');
        if (latest().busy || latest().queued) throw new Error('请在当前任务完成后切换模型。');
        await api('session', { scope: session.scope, target_id: session.peerId, action: 'configure', settings: { model, effort } });
        sessionEditors.delete(key);
        await refresh();
      },
    });
    renderChatMessages(key);
  }
  $('chatTitle').textContent = sessionTitle(session); $('chatTitle').title = sessionIdentity(session);
  $('chatScope').textContent = sessionTitle(session).startsWith(sessionScope(session)) ? '' : sessionScope(session);
  $('chatStorage').textContent = session.storage?.directory ? `存储目录：${session.storage.directory}` : '';
  $('chatStorage').title = session.storage?.directory || '';
  const permissions = session.permissions || state.config;
  $('chatPermissions').textContent = `${labels[permissions.sandbox] || ''} · ${labels[permissions.approvalPolicy] || ''} · ${permissions.networkAccess ? '允许联网' : '命令不联网'} · ${labels[permissions.webSearch] || '网页搜索'}`;
  if (record.taskError !== session.lastError) { record.taskError = session.lastError; renderChatMessages(key); }
  const values = session.settings || session;
  const custom = ['model', 'modelProvider', 'effort', 'preset', 'cwd', 'sandbox', 'approvalPolicy', 'approvalsReviewer', 'networkAccess', 'webSearch', 'imageMode'].some((name) => values[name] && values[name] !== '(Codex default)') || values.prompt != null || values.contextWindow != null;
  const images = state.config.imageGeneration;
  const imageMode = session.imageSettings?.mode || values.imageMode || images.mode;
  const autoSend = images.delivery === 'automatic' || (images.delivery || 'inherit') === 'inherit' && state.config.sendFile?.sendPresentedFiles;
  $('chatImageMode').textContent = `${imageMode === 'api' ? labels.api : 'Codex 内置生图'} · ${autoSend ? '自动发图' : '按需发图'}`;
  $('chatDeliveryNote').textContent = !state.connected ? 'QQ 尚未连接，连接成功后可发送消息。'
    : images.imageOnly ? '文字和文件说明会同步到 QQ。纯图片回复的配文留在这里。'
    : '与 QQ 共用会话，AI 回复会同步到 QQ。';
  const operation = contextRequests.get(key) || session.contextOperation;
  const progress = operation?.status === 'running' ? operation.kind === 'compact' ? '正在压缩历史' : '正在重置上下文' : undefined;
  const taskStatus = progress || (awaitingReply(session) ? '等待回答' : session.task?.phase ||
    (session.readingReply ? '正在生成回复语音' : session.busy ? '回复中' : session.queued ? '正在准备会话' : ''));
  $('chatState').textContent = [taskStatus || '已就绪', effectiveModel(session), custom ? '独立设置' : '跟随全局设置'].join(' · ');
  updateChatTools(effectiveModel(session), values.effort || state.config.presets?.[values.preset || state.config.preset]?.effort || state.config.effort || '',
    labels[permissions.sandbox] || '默认权限', values.cwd || session.cwd || state.config.cwd || '');
  renderTaskProgress(session.task, taskStatus);
  renderContextUsage(session);
  $('chatStop').hidden = !session.busy && !session.queued;
  $<HTMLButtonElement>('openDirectMessage').disabled = !state.connected || directSending;
  updateSend(state.connected, Boolean(record.sending), record.draft);
  $('chatSendError').textContent = record.error || (!state.connected ? 'QQ 尚未连接，连接恢复后可发送消息。' : '');
  if ($<HTMLDialogElement>('sessionSettingsDialog').open && $('sessionSettingsDialog').dataset.session === key) {
    $<HTMLButtonElement>('saveSession').disabled = Boolean(session.busy || session.queued || $('saveSession').dataset.saving) || !dirtySessions.has(key);
  }
  renderContextOperation(session);
  if (view === 'sessions') void loadConversation(session);
}

async function submitChat(session: any, answer?: string): Promise<void> {
  const key = sessionKey(session); const record = chatRecord(key); const text = (answer || record.draft).trim();
  if (!text || record.sending) return;
  const restoreFocus = selectedSession === key && [document.getElementById('chatInput'), document.getElementById('chatSend')].includes(document.activeElement as HTMLElement);
  record.sending = true; record.error = undefined;
  record.followLatest = true;
  const submittedRevision = record.draftRevision;
  const knownUserIds = record.messages.filter(item => item.role === 'user' && item.source === 'local').map(item => item.id);
  if (selectedSession === key) $('chatSendError').textContent = '';
  if (selectedSession === key) updateSend(state.connected, true, record.draft);
  try {
    await api('session', { scope: session.scope, target_id: session.peerId, action: 'chat', text });
    if (!record.pending.length && qqCommands.has(text.split(/\s+/, 1)[0]!.toLowerCase())) {
      if (selectedSession === key) showFeedback($('feedback'), '命令已提交，回复将发往 QQ。', 'success');
    } else if (!record.pending.length) record.optimistic.push({ id: `local-pending-${Date.now()}`, role: 'user', source: 'local', text, knownUserIds });
    if (!answer && record.draftRevision === submittedRevision) {
      record.draft = '';
      if (selectedSession === key) { const input = $<HTMLTextAreaElement>('chatInput'); input.value = ''; sizeComposer(input); }
    }
    renderChatMessages(key); await refresh();
    const current = state.sessions.find((item: any) => sessionKey(item) === key);
    if (current) await loadConversation(current, undefined, true);
  } catch (error) {
    record.error = error instanceof Error ? error.message : String(error);
    if (selectedSession === key) $('chatSendError').textContent = record.error;
    renderChatMessages(key);
  }
  finally {
    record.sending = false;
    if (selectedSession === key) {
      updateSend(state.connected, false, record.draft);
      const input = $('chatInput');
      if (restoreFocus && view === 'sessions' && !document.querySelector('dialog[open]') && [document.body, input, $('chatSend')].includes(document.activeElement as HTMLElement)) input.focus({ preventScroll: true });
    }
  }
}

const fileSize = (bytes: number): string => bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function updateDirectSend(): void {
  const key = $('directMessageDialog').dataset.draft!;
  $<HTMLButtonElement>('sendDirectMessage').disabled = !state.connected || directSending ||
    (!$<HTMLTextAreaElement>('directMessageText').value.trim() && !directFileDrafts.get(key)?.length && !directMentions.hasSelection());
}

function renderDirectFiles(): void {
  const key = $('directMessageDialog').dataset.draft!;
  $('directFileList').replaceChildren(...(directFileDrafts.get(key) || []).map(entry => {
    const row = document.createElement('div'); row.className = 'direct-file';
    if (entry.preview) { const image = document.createElement('img'); image.src = entry.preview; image.alt = entry.file.name; row.append(image); }
    const body = document.createElement('div'); body.className = 'direct-file-body';
    const name = document.createElement('strong'); name.textContent = entry.file.name;
    const status = document.createElement('small'); status.textContent = `${fileSize(entry.file.size)} · ${entry.status || '等待发送'}`;
    body.append(name, status);
    const mode = document.createElement('select'); mode.setAttribute('aria-label', `${entry.file.name} 的发送方式`); mode.disabled = directSending;
    const audio = entry.file.type.startsWith('audio/') || /\.(mp3|wav|ogg|aac|flac|m4a|silk|amr)$/i.test(entry.file.name);
    const image = entry.file.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp)$/i.test(entry.file.name);
    for (const [value, label] of [['auto', '自动识别'], ...(image ? [['image', '按图片发送']] : []), ['file', '按文件发送'], ...(audio ? [['voice', '按语音发送']] : [])]) {
      const option = document.createElement('option'); option.value = value!; option.textContent = label!; mode.append(option);
    }
    mode.value = entry.sendAs; mode.onchange = () => { entry.sendAs = mode.value as DirectFile['sendAs']; };
    const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = '移除'; remove.disabled = directSending; remove.setAttribute('aria-label', `移除 ${entry.file.name}`);
    remove.onclick = () => {
      if (entry.preview) URL.revokeObjectURL(entry.preview);
      directFileDrafts.set(key, (directFileDrafts.get(key) || []).filter(item => item !== entry)); renderDirectFiles();
    };
    row.append(body, mode, remove); return row;
  }));
  $<HTMLButtonElement>('addDirectFiles').disabled = directSending;
  $('directFileLimit').textContent = `可拖入文件或粘贴图片 · 最多 ${state.config.sendFile.maxFiles} 个，每个不超过 ${state.config.media.maxMB} MB · MP3 等普通音频默认按文件发送`;
  updateDirectSend();
}

async function uploadDirectFile(session: any, entry: DirectFile): Promise<string> {
  const id = crypto.randomUUID();
  for (let offset = 0; offset < entry.file.size;) {
    const bytes = new Uint8Array(await entry.file.slice(offset, offset + 256 * 1024).arrayBuffer());
    let binary = '';
    for (let start = 0; start < bytes.length; start += 32768) binary += String.fromCharCode(...bytes.subarray(start, start + 32768));
    const result = await api('session', { action: 'upload', scope: session.scope, target_id: session.peerId,
      upload_id: id, file_name: entry.file.name, file_size: entry.file.size, offset, data: btoa(binary) });
    offset = result.received;
    entry.status = `上传 ${Math.round(offset / entry.file.size * 100)}%`; renderDirectFiles();
    if (result.file_path) entry.path = result.file_path;
  }
  if (!entry.path) throw new Error('文件上传未完成。');
  return entry.path;
}

function selectDirectTarget(): void {
  const key = $<HTMLSelectElement>('directMessageTarget').value;
  const session = state.sessions.find((item: any) => sessionKey(item) === key);
  const draftKey = `${state.config.appId}:${key}`;
  $('directMessageDialog').dataset.draft = draftKey;
  directMentions.setTarget(draftKey, session?.scope === 'group' ? session.peerId : undefined);
  $<HTMLTextAreaElement>('directMessageText').value = directMessageDrafts.get(draftKey) || '';
  $('directMessageError').textContent = ''; $('directMessageProgress').textContent = '';
  renderDirectFiles();
}

function openDirectMessage(key: string): void {
  if (directSending || !state.connected) return;
  const dialog = $<HTMLDialogElement>('directMessageDialog');
  const target = $<HTMLSelectElement>('directMessageTarget');
  target.replaceChildren(...state.sessions.map((session: any) => {
    const option = document.createElement('option'); option.value = sessionKey(session);
    option.textContent = `${sessionTitle(session)} · ${session.scope === 'group' ? '群聊' : '私聊'}`;
    return option;
  }));
  target.value = key;
  selectDirectTarget();
  dialog.showModal(); $<HTMLTextAreaElement>('directMessageText').focus();
}

function renderContextUsage(session: any): void {
  const usage = session.contextUsage;
  const value = session.settings || session;
  const settings = session.contextSettings || { contextWindow: value.contextWindow ?? state.config.contextWindow };
  let text = !session.threadId ? '上下文：新会话' : '上下文：等待统计';
  if (usage && !usage.stale && usage.threadId === session.threadId) {
    const used = Number(usage.usedTokens).toLocaleString('zh-CN');
    text = usage.windowTokens ? `上下文 ${used} / ${Number(usage.windowTokens).toLocaleString('zh-CN')} Tokens · ${Math.round(usage.usedTokens / usage.windowTokens * 100)}%` : `上下文 ${used} Tokens · 容量未提供`;
  } else if (usage?.stale) text = '上下文：等待重新统计';
  const percent = usage?.windowTokens && !usage.stale && usage.threadId === session.threadId
    ? Math.round(100 * usage.usedTokens / usage.windowTokens) : undefined;
  const context = $('chatContextUsage');
  context.querySelector('span')!.textContent = percent == null ? '上下文' : `上下文 ${percent}%`;
  context.setAttribute('aria-label', text);
  $('usageAmount').textContent = text;
  $('usageRing').style.strokeDasharray = `${Math.min(100, Math.max(0, percent || 0))} 100`;
  const length = settings.contextWindow > 0 ? `自定义长度 ${Number(settings.contextWindow).toLocaleString('zh-CN')} Tokens` : '长度跟随 Codex 模型配置';
  $('chatContextUsage').title = `依据模型最近一次输入与输出 Token 统计，非累计计费用量。压缩或修改长度后等待下一次回复更新。${length}。实际可用容量以模型返回为准。`;
  $('contextUsageDetails').textContent = `${text} · ${length} · 自动压缩由 Codex 管理`;
}

function renderContextOperation(session: any): void {
  const key = sessionKey(session); const operation = contextRequests.get(key) || session.contextOperation;
  const running = operation?.status === 'running';
  const elapsed = running ? ` · 已进行 ${Math.floor(Math.max(0, Date.now() - operation.startedAt) / 1000)} 秒` : '';
  const render = (element: HTMLElement | null) => {
    if (!element) return;
    element.hidden = !operation; element.dataset.status = operation?.status || '';
    element.textContent = operation ? operation.message + elapsed : '';
    element.setAttribute('aria-busy', String(Boolean(running)));
  };
  if ($('sessions').firstElementChild?.getAttribute('data-session') === key) render($('chatContextOperation'));
  if ($<HTMLDialogElement>('sessionSettingsDialog').open && $('sessionSettingsDialog').dataset.session === key) {
    render($('contextOperationStatus'));
    $<HTMLButtonElement>('compactContext').disabled = Boolean(running || session.busy || session.queued || !state.connected);
    $<HTMLButtonElement>('resetContext').disabled = Boolean(running || !state.connected);
    $<HTMLButtonElement>('compactContext').textContent = running && operation.kind === 'compact' ? '正在压缩…' : '压缩历史';
    $<HTMLButtonElement>('resetContext').textContent = running && operation.kind === 'reset' ? '正在重置…' : '重置上下文';
  }
}

async function contextAction(session: any, kind: string): Promise<void> {
  const key = sessionKey(session);
  if ((contextRequests.get(key) || session.contextOperation)?.status === 'running') return;
  contextRequests.set(key, { kind, status: 'running', startedAt: Date.now(), message: kind === 'reset' ? '正在重置上下文…' : '正在提交压缩请求…' });
  renderContextOperation(session);
  const pending = new Set(chatRecord(key).optimistic.map(item => item.id));
  try {
    state = await api('session', { scope: session.scope, target_id: session.peerId, action: kind });
    contextRequests.delete(key);
    if (kind === 'reset') chatRecord(key).optimistic = chatRecord(key).optimistic.filter(item => !pending.has(item.id));
    renderCollection(); await refresh();
    const current = state.sessions.find((item: any) => sessionKey(item) === key);
    if (current) renderContextOperation(current);
  } catch (error) {
    contextRequests.set(key, { kind, status: 'failed', message: `${kind === 'reset' ? '重置上下文' : '压缩历史'}失败：${error instanceof Error ? error.message : error}` });
    renderContextOperation(session);
  }
}

function openSessionSettings(session: any): void {
  if (!catalogReady) void catalog();
  if (!session) return;
  const key = sessionKey(session); const dialog = $<HTMLDialogElement>('sessionSettingsDialog');
  dialog.dataset.session = key;
  $('sessionSettingsPeer').textContent = sessionTitle(session);
  $('sessionSettingsPeer').title = sessionIdentity(session);
  dialog.querySelector<HTMLDetailsElement>('.session-settings-summary')!.open = false;
  dialog.querySelector<HTMLElement>('.dialog-body')!.scrollTop = 0;
  const cached = sessionEditors.get(key);
  if (cached) {
    $('sessionSettingsBody').replaceChildren(cached); dialog.showModal(); renderChat(session); renderContextOperation(session); return;
  }
  const value = session.settings || session;
  const model = value.model === '(Codex default)' ? '' : value.model || '';
  const overrides = ['modelProvider', 'effort', 'preset', 'cwd', 'sandbox', 'approvalPolicy', 'approvalsReviewer', 'networkAccess', 'webSearch'].some((name) => Boolean(value[name])) || Boolean(model) || value.prompt != null || value.contextWindow != null;
  const settings = { model, modelProvider: value.modelProvider || '', effort: value.effort || '', preset: value.preset || '', cwd: value.cwd || '',
    sandbox: value.sandbox || '', approvalPolicy: value.approvalPolicy || '', approvalsReviewer: value.approvalsReviewer || '', networkAccess: value.networkAccess || '', webSearch: value.webSearch || '',
    followGlobal: !overrides, useCustomPrompt: value.prompt != null, prompt: value.prompt || '', contextWindow: value.contextWindow ?? state.config.contextWindow ?? 0,
    imageMode: value.imageMode || '' };
  const editor = document.createElement('div'); editor.className = 'session-settings';
  const grid = document.createElement('div'); grid.className = 'fields';
  const note = document.createElement('p'); note.className = 'notice'; note.id = 'sessionSaveStatus'; note.textContent = '修改提示词或预设会开始新上下文，原线程历史保留。';
  const save = document.createElement('button'); save.id = 'saveSession'; save.className = 'primary'; save.textContent = '保存会话设置'; save.disabled = true;
  let revision = 0;
  note.setAttribute('role', 'status');
  let permissions: ReturnType<typeof permissionPicker> | undefined;
  const syncDisabled = () => {
    grid.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | HTMLButtonElement>('[data-field]').forEach((input) => {
      input.disabled = input.dataset.field !== 'followGlobal' && (settings.followGlobal || (input.dataset.field === 'prompt' && !settings.useCustomPrompt));
    });
    grid.dataset.inherited = String(settings.followGlobal);
    permissions?.refresh(settings.followGlobal);
  };
  const changed = () => {
    revision++; note.classList.remove('form-error');
    sessionEditors.set(key, editor);
    dirtySessions.add(key); const current = state.sessions.find((item: any) => sessionKey(item) === key);
    save.disabled = Boolean(current?.busy || current?.queued || save.dataset.saving); note.textContent = current?.busy || current?.queued ? '修改已暂存，当前任务结束后可保存；关闭窗口不会丢失修改。' : '本会话有尚未保存的设置，关闭窗口后可继续编辑'; discard.disabled = Boolean(save.dataset.saving); syncDisabled();
  };
  const specs: Field[] = [
    { path: 'followGlobal', label: '跟随全局设置', kind: 'boolean', wide: true, help: '关闭后可单独调整模型、工作目录、权限和提示词。' },
    { path: 'modelProvider', label: '模型提供商', list: 'providers' }, { path: 'model', label: '模型', list: 'models' },
    { path: 'effort', label: '推理强度', kind: 'select', options: ['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    { path: 'preset', label: '预设', kind: 'select', options: ['', ...Object.keys(state.config.presets || {})] },
    { path: 'cwd', label: '工作目录', wide: true },
    { path: 'webSearch', label: '网页搜索', kind: 'select', options: ['', 'live', 'cached', 'indexed', 'disabled'] },
    { path: 'contextWindow', label: '上下文长度（Tokens）', kind: 'number', min: 0, help: '0 使用 Codex 模型配置，例如可设置 64000 或 128000。保存后下次回复生效，不重置聊天；请勿超过模型支持的上限，实际可用容量以返回统计为准。' },
    { path: 'useCustomPrompt', label: '使用会话专属提示词', kind: 'boolean', wide: true },
    { path: 'prompt', label: '角色与额外提示词', kind: 'textarea', wide: true, help: '开启后替代全局及预设的提示词；关闭则跟随全局，内容留空表示不附加角色。' },
  ];
  grid.append(...specs.map((spec) => field(spec, settings, changed)));
  const advanced = document.createElement('details'); advanced.className = 'wide session-permission-details';
  const summary = document.createElement('summary'); summary.textContent = '自定义权限'; advanced.append(summary);
  const advancedFields = document.createElement('div'); advancedFields.className = 'fields';
  advancedFields.append(...([
    { path: 'sandbox', label: '执行范围', kind: 'select', options: ['', 'read-only', 'workspace-write', 'danger-full-access'] },
    { path: 'approvalPolicy', label: '操作确认', kind: 'select', options: ['', 'on-request', 'untrusted', 'never'] },
    { path: 'approvalsReviewer', label: '审批处理方式', kind: 'select', options: ['', 'user', 'auto_review'] },
    { path: 'networkAccess', label: '命令联网', kind: 'select', options: ['', 'enabled', 'disabled'] },
  ] as Field[]).map(spec => field(spec, settings, changed))); advanced.append(advancedFields);
  permissions = permissionPicker(settings, grid, changed, true, state.config);
  const searchField = grid.querySelector('[data-field="webSearch"]')!.closest('.field');
  grid.insertBefore(permissions.element, searchField); grid.insertBefore(advanced, searchField);
  for (const input of grid.querySelectorAll<HTMLSelectElement>('select')) input.options[0]!.textContent = '跟随全局';
  for (const name of ['modelProvider', 'model', 'cwd']) grid.querySelector<HTMLInputElement>(`[data-field="${name}"]`)!.placeholder = state.config[name] || '跟随全局';
  syncDisabled();
  const imageModeField = field({ path: 'imageMode', label: '本会话生图方式', kind: 'select', options: ['', 'codex', 'api'],
    help: `全局默认是${labels[state.config.imageGeneration?.mode] || labels.codex}。API 模型和密钥在「图片与文件」配置。` }, settings, changed);
  const actions = document.createElement('div'); actions.className = 'dialog-actions';
  const reset = document.createElement('button'); reset.textContent = '恢复全局设置';
  reset.onclick = () => {
    settings.followGlobal = true;
    (grid.querySelector('[data-field="followGlobal"]') as HTMLInputElement).checked = true;
    settings.imageMode = imageModeField.querySelector('select')!.value = '';
    changed();
  };
  const buttons = document.createElement('div'); buttons.className = 'row';
  const discard = document.createElement('button'); discard.id = 'discardSessionSettings'; discard.textContent = '放弃修改'; discard.disabled = true;
  discard.onclick = () => { dirtySessions.delete(key); sessionEditors.delete(key); dialog.close(); };
  const cancel = document.createElement('button'); cancel.textContent = '关闭'; cancel.onclick = () => dialog.close();
  buttons.append(discard, cancel, save); actions.append(reset, buttons);
  save.onclick = async () => {
    if (save.dataset.saving) return;
    const invalid = grid.querySelector<HTMLInputElement>(':invalid'); if (invalid) { invalid.reportValidity(); return; }
    const values = settings.followGlobal ? { model: '', modelProvider: '', effort: '', preset: '', cwd: '', prompt: null, sandbox: '', approvalPolicy: '', approvalsReviewer: '', networkAccess: '', webSearch: '', contextWindow: null }
      : { model: settings.model, modelProvider: settings.modelProvider, effort: settings.effort, preset: settings.preset, cwd: settings.cwd, prompt: settings.useCustomPrompt ? settings.prompt : null,
        sandbox: settings.sandbox, approvalPolicy: settings.approvalPolicy, approvalsReviewer: settings.approvalsReviewer, networkAccess: settings.networkAccess, webSearch: settings.webSearch,
        contextWindow: settings.contextWindow };
    const submitted = revision;
    save.dataset.saving = 'true'; save.disabled = true; discard.disabled = true; save.textContent = '保存中…'; note.textContent = '正在保存会话设置…'; note.classList.remove('form-error');
    try {
      const result = await action('session', { scope: session.scope, target_id: session.peerId, action: 'configure', settings: { ...values, imageMode: settings.imageMode } }, '会话设置已保存');
      if (result && revision === submitted && sessionEditors.get(key) === editor) { dirtySessions.delete(key); sessionEditors.delete(key); if (dialog.contains(save)) dialog.close(); }
      else if (result) note.textContent = '已保存提交的设置，仍有修改尚未保存。';
      else { note.textContent = $('error').textContent || '当前有其他操作正在进行，请稍后重试。'; note.classList.add('form-error'); }
    } finally {
      delete save.dataset.saving; save.textContent = '保存会话设置';
      const current = state.sessions.find((item: any) => sessionKey(item) === key);
      save.disabled = Boolean(current?.busy || current?.queued) || !dirtySessions.has(key);
      discard.disabled = !dirtySessions.has(key);
    }
  };
  const management = document.createElement('div'); management.className = 'section';
  const title = document.createElement('h3'); title.textContent = '上下文管理'; management.append(title);
  for (const [name, label] of [['compact', '压缩历史'], ['reset', '重置上下文']]) {
    const button = document.createElement('button'); button.id = `${name}Context`; button.textContent = label!; button.style.marginRight = '8px';
    button.onclick = () => { void contextAction(state.sessions.find((item: any) => sessionKey(item) === key) || session, name!); };
    management.append(button);
  }
  const progress = document.createElement('p'); progress.id = 'contextOperationStatus'; progress.className = 'context-operation'; progress.setAttribute('role', 'status');
  const help = document.createElement('p'); help.className = 'notice'; help.textContent = '自动压缩由 Codex 原生机制管理，无需设置开关或比例阈值。也可手动压缩历史，聊天记录仍然保留。重置上下文会中止当前任务，让下一条消息开始新会话，保留历史存档和会话设置。';
  management.append(progress, help);
  editor.append(grid, imageModeField, note, actions, management); $('sessionSettingsBody').replaceChildren(editor); dialog.showModal(); renderContextOperation(session);
}

function openRenameSession(session: any): void {
  if (!session) return;
  const dialog = $<HTMLDialogElement>('renameSessionDialog'); dialog.dataset.session = sessionKey(session);
  $('renameSessionPeer').textContent = sessionIdentity(session); $('renameSessionError').textContent = '';
  const input = $<HTMLInputElement>('sessionNameInput'); input.value = session.name || ''; input.placeholder = sessionIdentity(session);
  $<HTMLButtonElement>('saveSessionName').disabled = false; dialog.showModal(); input.focus(); input.select();
}

function refresh(kind: 'manual' | 'poll' = 'manual'): Promise<void> {
  if (refreshFlight) { refreshAgain ||= kind === 'manual'; return refreshFlight; }
  refreshFlight = (async () => {
    do {
      refreshAgain = false;
      await readStatus(undefined, kind === 'poll' ? state?.revision : '');
      kind = 'manual';
    } while (refreshAgain);
  })()
    .finally(() => { refreshFlight = undefined; });
  return refreshFlight;
}

function adoptSettings(config: any): void {
  draft = structuredClone(config);
  delete draft.credentialsConfigured;
  savedDraft = structuredClone(draft);
  renderForm();
  updateChanges();
}

async function readStatus(discardAt?: number, knownRevision = ''): Promise<boolean> {
  try {
    const next = await api('status', { knownRevision });
    if (next.unchanged) {
      if (state?.revision !== next.revision) { refreshAgain = true; return false; }
      state.connection = next.connection;
    } else {
      state = next;
      const latestConfig = structuredClone(state.config); delete latestConfig.credentialsConfigured;
      if (!draft || discardAt === draftRevision || !dirty && JSON.stringify(draft) !== JSON.stringify(latestConfig)) adoptSettings(latestConfig);
      else renderImageMode();
    }
    const phase = renderConnection(state);
    if (state.error) $('error').textContent = state.error;
    else if (connectionError && $('error').textContent === connectionError) $('error').textContent = '';
    connectionError = state.error;
    if (next.unchanged) {
      if (view === 'sessions' && selectedSession) {
        const session = state.sessions.find((item: any) => sessionKey(item) === selectedSession);
        if (session) void loadConversation(session);
      }
      return true;
    }
    const qrUrl: string = phase.qrUrl || '';
    if (qrUrl !== lastQr) {
      lastQr = qrUrl;
      await renderBindingQr($<HTMLImageElement>('qr'), $<HTMLAnchorElement>('qrLink'), $('qrStatus'), qrUrl, () => api('qr'));
    }
    $('dataLocation').textContent = state.dataDirectory || '';
    $('archiveLocation').textContent = state.storageDirectory || '';
    refreshLiveUi(state);
    if ($<HTMLDialogElement>('directMessageDialog').open) updateDirectSend();
    if (initialSelection && view === 'sessions') {
      initialSelection = false;
      if (!compactLayout.matches && state.sessions.length) {
        let lastKey: string | null = null;
        try { lastKey = localStorage.getItem(lastSessionKey()); } catch { /* Use the most recent conversation. */ }
        const last = state.sessions.find((item: any) => sessionKey(item) === lastKey)
          || state.sessions.find((item: any) => item.busy)
          || [...state.sessions].sort((a, b) => (b.lastActive || 0) - (a.lastActive || 0))[0];
        selectedSession = sessionKey(last);
      }
      showDetail(selectedSession ? 'sessions' : undefined);
    }
    renderPeers(); updateHeader(); renderCollection();
    return true;
  } catch (error) {
    connectionError = error instanceof Error ? error.message : String(error);
    $('error').textContent = connectionError;
    return false;
  }
}

async function account(): Promise<void> {
  const control = $<HTMLButtonElement>('refreshAccount');
  if (control.disabled) return;
  control.disabled = true; control.textContent = '刷新中…'; control.setAttribute('aria-busy', 'true');
  $('accountStatus').setAttribute('role', 'status');
  showFeedback($('accountStatus'), '正在读取登录状态…', 'pending');
  try {
    const value = await api('account');
    accountReady = true;
    showFeedback($('accountStatus'), value.authenticated ? `已登录 · ${value.type}${value.plan ? ' · ' + value.plan : ''}`
      : 'Codex 尚未登录，或当前提供商使用独立凭据。', value.authenticated ? 'success' : 'info');
  } catch (error) { showFeedback($('accountStatus'), `无法读取 Codex：${error instanceof Error ? error.message : error}`, 'error'); }
  finally { control.disabled = false; control.textContent = '刷新状态'; control.setAttribute('aria-busy', 'false'); }
}

async function catalog(): Promise<void> {
  const control = $<HTMLButtonElement>('refreshModels');
  if (control.disabled) return;
  control.disabled = true; control.textContent = '刷新中…'; control.setAttribute('aria-busy', 'true');
  showFeedback($('catalogInfo'), '正在读取模型与技能…', 'pending');
  try {
    const [models, catalog] = await Promise.all([api('models'), api('catalog')]);
    catalogReady = true;
    for (const [id, values] of [['models', models.data.map((item: any) => item.model || item.id)], ['providers', catalog.providers.map((item: any) => item.id)]] as Array<[string, string[]]>) {
      $(id).replaceChildren(...values.map((value) => { const option = document.createElement('option'); option.value = value; return option; }));
    }
    showFeedback($('catalogInfo'), `${models.data.length} 个模型 · ${catalog.skills.length} 个可用技能${catalog.skills.length ? '：' + catalog.skills.map((skill: any) => skill.name).join('、') : ''}`, 'success');
  } catch (error) { showFeedback($('catalogInfo'), `读取失败：${error instanceof Error ? error.message : error}`, 'error'); }
  finally { control.disabled = false; control.textContent = '刷新可用模型与技能'; control.setAttribute('aria-busy', 'false'); }
}

function bindNavigation(): void {
  let hideFeedback: number | undefined;
  const feedback = $('feedback');
  new MutationObserver(() => {
    window.clearTimeout(hideFeedback);
    if (feedback.textContent && feedback.dataset.feedback === 'success' && !exited) {
      hideFeedback = window.setTimeout(() => showFeedback(feedback, ''), 3500);
    }
  }).observe(feedback, { childList: true, attributes: true, attributeFilter: ['data-feedback'] });
  const modules: Record<string, Icon> = { connection: 'connection', access: 'access', models: 'models',
    prompts: 'chat', media: 'image', live: 'live', runtime: 'sliders' };
  document.querySelectorAll<HTMLElement>('[data-tab]').forEach(button => {
    button.insertAdjacentHTML('afterbegin', icon(modules[button.dataset.tab!]!));
    button.title = button.querySelector('small')?.textContent || '';
  });
  document.querySelectorAll<HTMLElement>('[data-view-button]').forEach(button =>
    button.insertAdjacentHTML('afterbegin', icon(button.dataset.viewButton === 'sessions' ? 'chat' : 'gear')));
  $('emptySymbol').innerHTML = icon('chat');
  $('manageBot').querySelector('.bot-symbol')!.insertAdjacentHTML('afterbegin', icon('robot'));
  $('manageBot').insertAdjacentHTML('beforeend', icon('more'));
  $('toggleBotGroup').insertAdjacentHTML('afterbegin', icon('down'));
  $('backToList').innerHTML = icon('back');
  const toggle = $('toggleSidebar');
  toggle.innerHTML = icon('sidebar');
  const sidebar = (visible: boolean) => {
    document.body.dataset.sidebarHidden = String(!visible);
    toggle.setAttribute('aria-expanded', String(visible));
    toggle.title = visible ? '收起侧栏' : '展开侧栏';
    toggle.setAttribute('aria-label', toggle.title);
  };
  toggle.onclick = () => sidebar(document.body.dataset.sidebarHidden === 'true');
  document.addEventListener('keydown', event => {
    if (event.isComposing || !state || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k' || document.querySelector('dialog[open]')) return;
    event.preventDefault();
    if (compactLayout.matches) $('backToList').click();
    sidebar(true);
    $('listSearch').focus();
    $<HTMLInputElement>('listSearch').select();
  });
}

function bindEvents(): void {
  bindNavigation();
  const host = app;
  bindLiveUi(api, () => state, host && (async ({ blob, base64, name }) => {
    // The desktop host saves a structured-cloned Blob; the embedded resource is the MCP format.
    const params = { blob, name, contents: [{
      type: 'resource' as const,
      resource: { uri: `file:///${encodeURIComponent(name)}`, mimeType: blob.type, blob: base64 },
    }] };
    const result = await host.downloadFile(params);
    if (result.isError) throw new Error('下载未完成，请重试。');
  }));
  document.addEventListener('click', event => { if (!(event.target as HTMLElement).closest('.permission-picker')) closePermissionMenus(); });
  window.addEventListener('resize', closePermissionMenus);
  const directDialog = $<HTMLDialogElement>('directMessageDialog');
  const directTarget = $<HTMLSelectElement>('directMessageTarget');
  const directText = $<HTMLTextAreaElement>('directMessageText');
  const directSend = $<HTMLButtonElement>('sendDirectMessage');
  const fileInput = $<HTMLInputElement>('directFileInput');
  for (const id of ['closeDirectMessage', 'cancelDirectMessage']) $(id).onclick = () => directDialog.close();
  directDialog.oncancel = event => { if (directSending) event.preventDefault(); };
  $('addDirectFiles').onclick = () => fileInput.click();
  const addFiles = (input: File[]) => {
    if (directSending) return;
    const key = directDialog.dataset.draft!, files = directFileDrafts.get(key) || [];
    const selected: File[] = [];
    for (const file of input) if (![...files.map(item => item.file), ...selected].some(item => item.name === file.name && item.size === file.size && item.lastModified === file.lastModified)) selected.push(file);
    $('directMessageError').textContent = '';
    const skipped: string[] = [];
    let limitReached = false;
    for (const file of selected) {
      if (!file.size || file.size > state.config.media.maxMB * 1024 * 1024) { skipped.push(`${file.name}：文件须非空且不超过 ${state.config.media.maxMB} MB。`); continue; }
      if (files.length >= state.config.sendFile.maxFiles) { limitReached = true; continue; }
      files.push({ file, sendAs: 'auto', ...(file.type.startsWith('image/') ? { preview: URL.createObjectURL(file) } : {}) });
    }
    directFileDrafts.set(key, files); renderDirectFiles();
    if (limitReached) skipped.push(`已达 ${state.config.sendFile.maxFiles} 个文件的上限，其余文件未添加。`);
    $('directMessageError').textContent = skipped.join('\n');
  };
  fileInput.onchange = () => { addFiles([...(fileInput.files || [])]); fileInput.value = ''; };
  directText.onpaste = event => { const files = [...(event.clipboardData?.files || [])]; if (files.length) { event.preventDefault(); addFiles(files); } };
  const directForm = $<HTMLFormElement>('directMessageForm');
  directForm.ondragover = event => { if (event.dataTransfer?.types.includes('Files')) { event.preventDefault(); directForm.classList.add('file-drag-over'); } };
  directForm.ondragleave = event => { if (!directForm.contains(event.relatedTarget as Node | null)) directForm.classList.remove('file-drag-over'); };
  directForm.ondrop = event => { const files = [...(event.dataTransfer?.files || [])]; if (files.length) { event.preventDefault(); directForm.classList.remove('file-drag-over'); addFiles(files); } };
  directTarget.onchange = () => {
    directMessageDrafts.set(directDialog.dataset.draft!, directText.value);
    selectDirectTarget();
  };
  directText.oninput = () => { directMessageDrafts.set(directDialog.dataset.draft!, directText.value); updateDirectSend(); };
  directText.onkeydown = event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) { event.preventDefault(); if (!directSend.disabled) $<HTMLFormElement>('directMessageForm').requestSubmit(); } };
  $('directMessageForm').onsubmit = async event => {
    event.preventDefault(); if (directSending) return;
    const session = state.sessions.find((item: any) => sessionKey(item) === directTarget.value);
    const files = [...(directFileDrafts.get(directDialog.dataset.draft!) || [])];
    const mentions = directMentions.value();
    const hasMentions = mentions.everyone || mentions.memberIds.length > 0;
    if (!session || (!directText.value.trim() && !files.length && !hasMentions)) return;
    const draftKey = directDialog.dataset.draft!, text = directText.value;
    directSending = true; directSend.disabled = true; directTarget.disabled = true; directText.disabled = true;
    directMentions.setSending(true);
    const open = document.getElementById('openDirectMessage') as HTMLButtonElement | null; if (open) open.disabled = true;
    for (const id of ['closeDirectMessage', 'cancelDirectMessage']) $<HTMLButtonElement>(id).disabled = true;
    renderDirectFiles();
    $('directMessageError').textContent = ''; directSend.textContent = '发送中…';
    let sent = 0;
    try {
      if (text.trim() || hasMentions) {
        $('directMessageProgress').textContent = '正在发送消息…';
        const result = await api('session', { action: 'send', scope: session.scope, target_id: session.peerId,
          text, mention_ids: mentions.memberIds, mention_everyone: mentions.everyone });
        if (!result.sent) {
          if (typeof result.remaining_text === 'string') {
            sent++;
            directText.value = result.remaining_text; directMessageDrafts.set(draftKey, result.remaining_text);
            directMentions.clear();
          }
          throw new Error(result.error || '消息未能发送。');
        }
        sent++; directMessageDrafts.delete(draftKey); directText.value = ''; directMentions.clear();
      }
      for (const [index, entry] of files.entries()) {
        try {
          $('directMessageProgress').textContent = `正在发送文件 ${index + 1}/${files.length}：${entry.file.name}`;
          const path = entry.path || await uploadDirectFile(session, entry);
          entry.status = '正在发送到 QQ…'; renderDirectFiles();
          const result = await api('session', { action: 'sendFile', scope: session.scope, target_id: session.peerId, file_path: path, send_as: entry.sendAs });
          if (!result.sent) throw new Error('文件未能发送。');
          sent++; if (entry.preview) URL.revokeObjectURL(entry.preview);
          directFileDrafts.set(draftKey, (directFileDrafts.get(draftKey) || []).filter(item => item !== entry)); renderDirectFiles();
        } catch (error) { entry.status = '发送失败，可重试'; throw new Error(`${entry.file.name}：${error instanceof Error ? error.message : error}`); }
      }
      directFileDrafts.delete(draftKey); directDialog.close();
      showFeedback($('feedback'), `已通过 QQ Bot 发送至 ${sessionTitle(session)}${files.length ? `，共 ${files.length} 个文件` : ''}`, 'success'); await refresh();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      $('directMessageProgress').textContent = sent ? `已有 ${sent} 项发送成功，重试时仅发送未成功的内容。` : '';
      $('directMessageError').textContent = message; await refresh();
    } finally {
      directSending = false; directTarget.disabled = false; directText.disabled = false; directSend.textContent = '发送到 QQ';
      directMentions.setSending(false);
      for (const id of ['closeDirectMessage', 'cancelDirectMessage']) $<HTMLButtonElement>(id).disabled = false;
      renderDirectFiles(); const open = document.getElementById('openDirectMessage') as HTMLButtonElement | null; if (open) open.disabled = !state.connected;
    }
  };
  const renameDialog = $<HTMLDialogElement>('renameSessionDialog');
  for (const id of ['closeRenameSession', 'cancelRenameSession']) $(id).onclick = () => renameDialog.close();
  $('renameSessionForm').onsubmit = async (event) => {
    event.preventDefault(); const key = renameDialog.dataset.session!;
    const session = state.sessions.find((item: any) => sessionKey(item) === key); if (!session) return;
    const save = $<HTMLButtonElement>('saveSessionName'); save.disabled = true;
    try {
      await api('session', { scope: session.scope, target_id: session.peerId, action: 'rename', name: $<HTMLInputElement>('sessionNameInput').value.trim() });
      renameDialog.close(); await refresh();
    } catch (error) { $('renameSessionError').textContent = error instanceof Error ? error.message : String(error); }
    finally { save.disabled = false; }
  };
  const sessionDialog = $<HTMLDialogElement>('sessionSettingsDialog');
  $('closeSessionSettings').onclick = () => sessionDialog.close();
  document.querySelectorAll<HTMLButtonElement>('[data-view-button]').forEach((button) => { button.onclick = () => setView(button.dataset.viewButton as View); });
  document.querySelectorAll<HTMLButtonElement>('#settingsNavigation [data-tab]').forEach((button) => { button.onclick = () => selectSetting(button.dataset.tab!); });
  $('listSearch').oninput = () => renderCollection();
  $('listSearch').onkeydown = event => {
    if (event.isComposing) return;
    const search = $<HTMLInputElement>('listSearch');
    if (event.key === 'Escape' && search.value) { event.preventDefault(); search.value = ''; renderCollection(); return; }
    const results = view === 'sessions' ? [...document.querySelectorAll<HTMLButtonElement>('#sessionList .session-row')].filter(row => !row.closest('[hidden]')) : [...document.querySelectorAll<HTMLButtonElement>('#settingsNavigation button:not([hidden])')];
    if (results.length && ['Enter', 'ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault(); const result = event.key === 'ArrowUp' ? results[results.length - 1]! : results[0]!;
      if (event.key === 'Enter') { result.click(); if (view === 'sessions') $('chatInput')?.focus(); } else result.focus();
    }
  };
  $('toggleBotGroup').onclick = () => {
    const query = $<HTMLInputElement>('listSearch').value.trim();
    if (query) searchGroupCollapsed = !searchGroupCollapsed;
    else {
      const id = state.config.appId || 'unbound';
      if (collapsedBots.has(id)) collapsedBots.delete(id); else collapsedBots.add(id);
      try { localStorage.setItem('qqbot.sidebar.collapsed', JSON.stringify([...collapsedBots])); } catch { /* Fold state still persists for this page. */ }
    }
    renderCollection();
  };
  const openRobot = () => selectSetting('connection');
  $('manageBot').onclick = $('emptyAction').onclick = openRobot;
  $('backToList').onclick = () => {
    if (view === 'sessions') selectedSession = undefined; else selectedSetting = undefined;
    showDetail(); renderCollection();
    document.querySelectorAll<HTMLButtonElement>('#settingsNavigation [data-tab]').forEach((button) => button.setAttribute('aria-selected', 'false'));
  };
  $('headerAction').onclick = () => {
    if (view === 'settings') $('save').click();
    else if (!state.config.credentialsConfigured) openRobot();
    else void refresh().then(() => { const session = state.sessions.find((item: any) => sessionKey(item) === selectedSession); if (session) void loadConversation(session, undefined, true); });
  };
  for (const name of ['start', 'stop', 'bind', 'cancelBind', 'unbind']) $(name).onclick = () => { void action(name); };
  $('issuePairing').onclick = async () => {
    const scope = $<HTMLSelectElement>('pairingScope').value;
    const result = await action('pairing', { scope });
    if (!result?.code) return;
    const input = $<HTMLInputElement>('pairingCode');
    input.value = result.code;
    $('pairingResult').hidden = false;
    input.select();
  };
  $('pairingScope').onchange = () => { $('pairingResult').hidden = true; };
  $('save').onclick = async () => {
    if (savingGlobal || readingSettings || busy || !dirty) return;
    const invalid = document.querySelector<HTMLInputElement>('.tab [data-field]:invalid');
    if (invalid) {
      const tab = invalid.closest<HTMLElement>('.tab');
      if (tab) {
        const module = tab.id.slice(4);
        submittedModules = new Set([module]);
        saveFeedback = { text: '请检查标出的设置项', tone: 'error' };
        selectSetting(module);
      }
      for (let details = invalid.closest('details'); details; details = details.parentElement?.closest('details') || null) details.open = true;
      invalid.reportValidity(); return;
    }
    const patch: Record<string, unknown> = {};
    const paths = [...changedModules.values()].flat();
    for (const path of paths) {
      const value = get(draft, path);
      set(patch, path, path === 'effort' && !value ? null : structuredClone(value));
    }
    if (patch.access) patch.accessBaseline = structuredClone(savedDraft.access);
    submittedModules = new Set(changedModules.keys());
    saveFeedback = undefined;
    const submitted = draftRevision; savingGlobal = true; updateHeader();
    try {
      const result = await action('configure', patch);
      if (!result) { saveFeedback = { text: '保存失败，修改已保留', tone: 'error' }; return; }
      if (submitted === draftRevision) adoptSettings(result.config);
      else {
        for (const path of paths) set(savedDraft, path, structuredClone(get(result.config, path)));
        updateChanges();
      }
      saveFeedback = { text: dirty ? '已保存提交的设置，还有修改待保存' : '设置已保存', tone: 'success' };
      renderPeers();
    } finally { savingGlobal = false; updateHeader(); }
  };
  $('reload').onclick = async () => {
    if (savingGlobal || readingSettings || busy) return;
    readingSettings = true; updateHeader();
    const submitted = draftRevision, discard = dirty;
    await refreshFlight;
    const loaded = await readStatus(submitted);
    submittedModules.clear();
    saveFeedback = loaded ? { text: dirty ? '已重新读取，新的修改仍待保存' : discard ? '已放弃修改' : '已重新读取设置', tone: 'success' }
      : { text: '读取失败，请重试', tone: 'error' };
    readingSettings = false; updateHeader();
  };
  $('refreshModels').onclick = () => { void catalog(); };
  $('refreshAccount').onclick = () => { void account(); };
  $('login').onclick = async () => {
    const result = await action('login');
    if (result?.authUrl) {
      const link = $<HTMLAnchorElement>('loginLink'); link.href = result.authUrl; link.style.display = 'inline';
      showFeedback($('accountStatus'), '请打开登录链接完成授权，再刷新状态。', 'info');
    }
  };
  $('shutdown').onclick = async () => { const result = await action('shutdown'); if (result) { $('connectionStatus').textContent = '后台已退出'; $('feedback').textContent = '可从插件入口重新启动。'; } };
  $('addPreset').onclick = () => {
    const input = $<HTMLInputElement>('newPresetId'); const id = input.value.trim();
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) { $('error').textContent = '预设 ID 使用字母、数字、下划线或短横线。'; return; }
    if (draft.presets[id]) { $('error').textContent = '此预设 ID 已存在。'; return; }
    draft.presets[id] = { name: id, model: '', modelProvider: '', effort: '', cwd: '', prompt: '', skills: [], config: {} };
    input.value = ''; renderPresets(); markDirty();
  };
  $('credentials').onsubmit = async (event) => {
    event.preventDefault(); const form = event.currentTarget as HTMLFormElement;
    const id = form.elements.namedItem('appId') as HTMLInputElement; const secret = form.elements.namedItem('appSecret') as HTMLInputElement;
    const button = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    if (button.disabled || busy) return;
    button.disabled = true; button.textContent = '正在保存并连接…'; button.setAttribute('aria-busy', 'true');
    try {
      if (await action('credentials', { appId: id.value, appSecret: secret.value }, '凭据已保存，QQ Bot 已连接')) secret.value = '';
    } finally { button.disabled = false; button.textContent = '保存凭据并连接'; button.setAttribute('aria-busy', 'false'); }
  };
  window.addEventListener('beforeunload', (event) => { if (dirty || dirtySessions.size || hasLiveSettingsChanges()) { event.preventDefault(); event.returnValue = ''; } });
}

async function main(): Promise<void> {
  document.body.dataset.transport = mode;
  if (mode === 'mcp') {
    app = new App({ name: 'codex-qqbot-settings', title: 'QQ Bot', version: pluginVersion }, {});
    app.onhostcontextchanged = (context) => { if (context.theme) document.body.dataset.theme = context.theme; };
    await app.connect();
    const theme = app.getHostContext()?.theme; if (theme) document.body.dataset.theme = theme;
  } else history.replaceState(null, '', location.pathname);
  bindEvents(); await refresh();
  const poll = () => {
    if (!exited && document.visibilityState !== 'hidden' && !busy && !readingSettings) { void refresh('poll'); void refreshDesktopJobs(); }
  };
  document.addEventListener('visibilitychange', poll);
  setInterval(poll, 3000);
}
void main().catch((error) => { $('error').textContent = error.message; });
