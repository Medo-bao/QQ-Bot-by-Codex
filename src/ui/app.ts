import { field, get, set, labels, type Field } from './settings-fields.ts';
import { bindSessionSettings } from './session-settings.ts';
import { qqCommands } from '../qq-commands.ts';
import { bindChatMenuDismissal, mountChatPanel, sizeComposer, updateChatTools, updateSend } from './chat-panel.ts';
import { icon, type Icon } from './icons.ts';
import { renderTaskProgress } from './task-progress.ts';
import { roleTitle } from './access-policy.ts';
import { renderPermissionPolicy } from './access-policy.ts';
import { renderConnection } from './connection.ts';
import { App } from '@modelcontextprotocol/ext-apps';
import { pluginVersion } from '../version.ts';
import { bindDesktopSessions } from './desktop-sessions.ts';
import { bindAutomations } from './automations.ts';
import { bindQueue } from './queue.ts';
import { bindChatHistory, sessionKey } from './chat-history.ts';
import { renderBindingQr } from './binding-qr.ts';
import { bindLiveUi, hasLiveSettingsChanges, refreshLiveUi } from './live.ts';
import { cancelDismiss, contextNoticeRemaining, dismissAfter, renderContextNotice, showFeedback, showModuleBadge, type FeedbackTone } from './feedback.ts';
import type { ContextOperation } from '../bridge.ts';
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
const contextRequests = new Map<string, ContextOperation>();
const fields: Record<string, Field[]> = {
  connectionFields: [{ path: 'cwd', label: '工作目录', wide: true, help: 'Codex 执行任务与保存交付文件的位置。' }],
  permissionOwner: [
    { path: 'access.ownerId', label: '主用户 · 私聊 OpenID', wide: true, help: '填写完整标识，或私聊机器人后在「最近消息来源」中选择「设为主用户」。' },
  ],
  permissionLists: [
    { path: 'access.permissionUsers', label: '授权私聊 OpenID', kind: 'lines', help: '每行一个完整用户标识。主用户已自动包含。' },
    { path: 'access.permissionGroups', label: '授权群聊 OpenID', kind: 'lines', help: '每行一个完整群标识。请勿填写群成员标识。' },
  ],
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
  mentionFields: [
    { path: 'requireMention', label: '群聊仅回复 @机器人的消息', kind: 'boolean', wide: true, help: '仅在单独开启 AI 群聊参与的群中，机器人还会选择性参与未 @ 的讨论。关闭此项将按普通消息逐条回复。' },
    { path: 'replyToEveryone', label: '@全体成员时回复', kind: 'boolean', wide: true, help: '关闭后，仅 @全体成员不会触发回复。同时 @机器人仍会回复。' },
  ],
  replyFields: [
    { path: 'streaming', label: '私聊流式回复', kind: 'boolean', wide: true },
    { path: 'sendInterimReplies', label: '即时发送 AI 中途回复', kind: 'boolean', wide: true,
      help: '每写完一段就发送到私聊或群聊，任务结束后再发送最终答案。' },
    { path: 'showToolResults', label: '显示工具执行结果', kind: 'boolean', wide: true, help: '将命令和工具的执行结果发到 QQ。' },
  ],
  promptFields: [
    { path: 'directPrompt', label: '私聊提示词', kind: 'textarea', wide: true },
    { path: 'groupPrompt', label: '群聊提示词', kind: 'textarea', wide: true },
  ],
  historyFields: [
    { path: 'textChunkLimit', label: '单条消息字符上限', kind: 'number' },
    { path: 'historyLimit', label: '每轮补充的群聊记录上限', kind: 'number', help: '优先补充未同步的内容。填 0 关闭自动补充，仍可引用原消息。' },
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
  ],
  visionFields: [
    { path: 'vision.enabled', label: '启用图片理解', kind: 'boolean', wide: true },
    { path: 'vision.provider', label: '视觉模型提供商', list: 'providers', help: '留空继承对话模型。' },
    { path: 'vision.model', label: '视觉模型名称', list: 'models' },
    { path: 'vision.defaultPrompt', label: '默认图片分析提示词', kind: 'textarea', wide: true },
    { path: 'vision.maxBytes', label: '视觉输入大小上限（字节）', kind: 'number' },
    { path: 'vision.maxOutputChars', label: '图片分析回复字符上限', kind: 'number' },
    { path: 'vision.timeoutMs', label: '图片分析超时（毫秒）', kind: 'number' },
  ],
  deliveryFields: [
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
  toolsFields: [
    { path: 'webSearch', label: '网页搜索', kind: 'select', options: ['live', 'cached', 'indexed', 'disabled'] },
    { path: 'desktopControl', label: '允许访问 Codex 桌面会话与网页', kind: 'boolean', wide: true, help: '完全访问的会话可新建桌面会话、派发任务、只读查看内置浏览器网页和检查登录状态。' },
  ],
  runtimeFields: [
    { path: 'responsesTransport', label: 'OpenAI 模型连接方式', kind: 'select', options: ['http', 'auto'], help: '默认使用 HTTP 流式连接。自定义提供商沿用原连接方式。' },
    { path: 'reduceHistoryMedia', label: '精简历史媒体', kind: 'boolean', wide: true,
      help: 'ChatGPT 登录且使用 HTTP 时，按需加载旧图片和音视频。保留本轮附件和原文件。' },
    { path: 'autoStart', label: '随 Codex 启动 QQ Bot', kind: 'boolean', wide: true, help: '加载插件时连接已绑定的机器人。手动停止后，刷新状态不会自动重连。' },
    { path: 'contextWindow', label: '默认上下文长度（Tokens）', kind: 'number', min: 0, help: '填 0 使用模型默认值。下一轮生效，实际容量以模型返回为准。' },
  ],
  queueFields: [
    { path: 'messageHandling', label: '消息处理方式', kind: 'select', options: ['queue', 'steer'], wide: true,
      help: '按发起人区分时，同一人补充的消息会引导当前任务。其他人的消息按顺序等待，本机输入和 QQ 用户分别识别。' },
    { path: 'mergeQueuedText', label: '合并排队中的连续文字', kind: 'boolean', wide: true, help: '同一人 3 秒内连续发来的排队文字合并处理，最多 4 条。引导消息、引用、附件和本机消息单独处理。' },
    { path: 'taskFeedback', label: 'QQ 排队与长任务提醒', kind: 'boolean', wide: true, help: '显示排队位置。任务运行满 60 秒仍无回复时提醒一次，可用 /bot-status 查看进度。' },
  ],
  limitFields: [
    { path: 'sessionIdleTimeout', label: '空闲会话回收（毫秒）', kind: 'number', min: 0, help: '填 0 可关闭闲置回收，默认 30 分钟。' },
    { path: 'processingTimeoutMs', label: '单次任务超时（毫秒）', kind: 'number', min: 1000,
      help: '默认 30 分钟。Codex 接收同一人的新引导后重新计时，其他人的排队消息不影响计时。' },
    { path: 'longTaskGrace', label: '为仍有进展的任务延时一次', kind: 'boolean', wide: true,
      help: '到期前有工具执行成功且无人排队时，可延长原时限的三分之一，最多 10 分钟。关闭后按原时限中止。' },
    { path: 'askTimeoutMs', label: '问题与审批等待时间（毫秒）', kind: 'number' },
    { path: 'maxQueue', label: '会话任务上限（含执行中）', kind: 'number' },
    { path: 'debug', label: '记录调试日志', kind: 'boolean', wide: true },
  ],
  advancedFields: [{ path: 'codexCommand', label: 'Codex 可执行文件', wide: true }, { path: 'codexArgs', label: 'App Server 附加启动参数', kind: 'lines', wide: true, help: '每行一个参数。' }],
};
const settingPaths = new Map<string, string[]>();
for (const [container, specs] of Object.entries(fields)) {
  const module = $(container).closest<HTMLElement>('.tab')!.id.slice(4);
  settingPaths.set(module, [...(settingPaths.get(module) || []), ...specs.map(spec => spec.path)]);
}
settingPaths.get('models')!.push('presets');
settingPaths.get('access')!.push('access.permissionMode');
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
  $('start').hidden = Boolean(state?.running);
  $('stop').hidden = !state?.running;
  $('cancelBind').hidden = unavailable.cancelBind!;
  $('unbind').hidden = !ready;
  $('bindingOptions').querySelector('summary')!.textContent = ready ? '管理绑定' : '用 AppID 和 AppSecret 手动绑定';
  $<HTMLButtonElement>('issuePairing').disabled = working || exited || !ready;
  for (const [name, [label, pending]] of Object.entries(connectionActions)) {
    const control = $<HTMLButtonElement>(name);
    control.disabled = working || exited || Boolean(unavailable[name]);
    const idleLabel = name === 'login' && $('codexSymbol').dataset.ready === 'true' ? '重新登录' : label;
    const bindLabel = phase === 'waiting' ? '刷新二维码' : ready ? '更换绑定' : label;
    control.textContent = pendingAction === name ? pending : name === 'bind' ? bindLabel : idleLabel;
    control.setAttribute('aria-busy', String(pendingAction === name));
  }
}

function showDetail(tab?: string): void {
  const wasSessionOpen = document.body.dataset.sessionOpen === 'true';
  // Success belongs to the previous page. Keep actionable failures visible.
  if (!exited && $('feedback').dataset.feedback === 'success') pageFeedback('');
  document.querySelectorAll<HTMLElement>('.tab').forEach((section) => { section.hidden = section.id !== `tab-${tab}`; });
  $('emptyDetail').hidden = Boolean(tab);
  $('detailContent').hidden = !tab;
  $('detailFooter').hidden = !tab || tab === 'sessions' || tab === 'live';
  $('sessionTopbar').hidden = tab !== 'sessions';
  $('panelName').hidden = tab === 'sessions';
  $('detailContent').scrollTop = 0;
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

function settingMatch(tab: string, query: string) {
  if (!query) return;
  const section = $('tab-' + tab);
  const labels = section.querySelectorAll<HTMLElement>('.field > span:first-child, h3, summary, .setting-row strong, label[for]');
  return Array.from(labels).find(node => {
    const hidden = node.closest('[hidden]:not(.tab)');
    return (!hidden || !section.contains(hidden)) && node.textContent?.trim().toLowerCase().includes(query);
  });
}

function selectSetting(tab: string): void {
  selectedSetting = tab;
  $('manageBot').setAttribute('aria-pressed', String(tab === 'connection'));
  if (view !== 'settings') setView('settings');
  else showDetail(tab);
  document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((button) => button.setAttribute('aria-selected', String(button.dataset.tab === tab)));
  const found = settingMatch(tab, activeSearchQuery);
  if (found) {
    for (let details = found.closest('details'); details; details = details.parentElement?.closest('details') || null) details.open = true;
    const target = found.closest<HTMLElement>('.field') || found;
    target.scrollIntoView({ block: 'center' });
    target.classList.add('search-hit');
    window.setTimeout(() => target.classList.remove('search-hit'), 1800);
  }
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
    button.hidden = view === 'settings' && !text.toLowerCase().includes(query) && !settingMatch(button.dataset.tab!, query);
    if (!button.hidden) count++;
  });
  $('noMatchingSettings').hidden = view !== 'settings' || count > 0;
  if (view === 'settings') $('collectionSummary').textContent = query ? `${count} 项匹配设置` : '';
}

function emptyList(container: HTMLElement, text: string): void {
  const message = document.createElement('p'); message.className = 'list-empty'; message.textContent = text; container.append(message);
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
    spec.path === 'imageGeneration.model' ? { ...spec, options: draft.imageGeneration?.models || [] } : spec, draft,
    spec.path.startsWith('access.') ? () => { renderAccess(); markDirty(); } : markDirty)));
  renderAccess();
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

function pageFeedback(text: string, tone: FeedbackTone = 'success'): void {
  const element = $('feedback');
  cancelDismiss(element);
  showFeedback(element, text, tone);
  if (text && tone === 'success') dismissAfter(element, 3500, () => showFeedback(element, ''));
}

function pageError(text: string, transient = false): void {
  const element = $('error');
  cancelDismiss(element);
  element.textContent = text;
  if (transient) dismissAfter(element, 10000, () => { element.textContent = connectionError || ''; });
}

async function action(name: string, payload: any = {}, success?: string): Promise<any> {
  if (busy) return;
  busy = true;
  pendingAction = name;
  const labels = connectionActions[name as keyof typeof connectionActions];
  pageError('');
  pageFeedback(labels?.[1] || '', 'pending');
  updateHeader();
  try {
    const result = await api(name, payload);
    pageFeedback(name === 'start' && result.reconnecting ? '' : success || labels?.[2] || '');
    if (name === 'shutdown') exited = true;
    else { exited = false; await refresh(); }
    return result;
  } catch (error) {
    pageFeedback('');
    pageError(error instanceof Error ? error.message : String(error), true);
  } finally { busy = false; pendingAction = ''; updateHeader(); }
}

function renderAccess() {
  renderPermissionPolicy(draft.access, state.sessions, state.observedPeers, markDirty);
}

function renderPeers(): void {
  renderAccess();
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
    if (target === 'c2c:' + info.senderId && info.senderId) {
      const owner = document.createElement('button');
      owner.disabled = draft.access.ownerId === info.senderId;
      owner.textContent = owner.disabled ? '主用户' : '设为主用户';
      owner.onclick = () => {
        draft.access.ownerId = info.senderId;
        draft.access.permissionUsers = draft.access.permissionUsers.filter((id: string) => id !== info.senderId);
        draft.access.c2cAllow = [...new Set([...draft.access.c2cAllow, info.senderId])];
        if (draft.access.c2cMode === 'disabled') draft.access.c2cMode = 'allowlist';
        renderForm(); markDirty(); renderPeers();
      };
      card.append(owner);
    }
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
        : session.readingReply ? '语音生成中' : session.busy ? '回复中' : session.queued ? '准备中'
        : session.task ? '桌面执行中' : session.role === 'owner' ? '主用户' : session.role === 'trusted' ? '已授权' : '';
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
      settings: section => openSessionSettings(latest(), section),
      direct: () => openDirectMessage(key),
      automations: () => void openAutomations(latest(), state.config.appId),
      queue: () => queue.open(latest(), state.config.appId),
      projects: () => void openDesktopSessions(key),
      send: () => submitChat(latest()),
      stop: async () => {
        const pending = new Set(record.optimistic.map(item => item.id));
        const result = await action('session', { scope: session.scope, target_id: session.peerId, action: 'stop' },
          latest().route === 'desktop' ? '已停止回传，桌面任务请在 Codex 中停止' : '已请求中止');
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
        await refresh();
      },
    });
    renderChatMessages(key);
  }
  $('chatTitle').textContent = sessionTitle(session); $('chatTitle').title = sessionIdentity(session);
  $('chatScope').textContent = sessionTitle(session).startsWith(sessionScope(session)) ? '' : sessionScope(session);
  $('chatStorage').textContent = session.storage?.directory ? '存储目录 · ' + session.storage.directory : '';
  $('chatStorage').title = session.storage?.directory || '';
  const permissions = session.permissions || state.config;
  $('chatPermissions').textContent = roleTitle(session.role);
  $('effectiveScope').textContent = labels[permissions.sandbox] || '跟随默认';
  $('effectiveApproval').textContent = labels[permissions.approvalPolicy] || '跟随默认';
  $('effectiveNetwork').textContent = permissions.networkAccess ? '允许联网' : '禁止联网';
  $('effectiveSearch').textContent = labels[permissions.webSearch] || '跟随默认';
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

  const operation = currentContextOperation(session);
  const progress = operation?.status === 'running' ? operation.kind === 'compact' ? '正在压缩历史' : '正在重置上下文' : undefined;
  const taskStatus = progress || (awaitingReply(session) ? '等待回答' : session.task?.phase ||
    (session.readingReply ? '正在生成回复语音' : session.busy ? '回复中' : session.queued ? '正在准备会话' : ''));
  $('chatState').textContent = [taskStatus || '已就绪', effectiveModel(session), custom ? '会话自定义' : '使用通用设置'].join(' · ');
  updateChatTools(effectiveModel(session), values.effort || state.config.presets?.[values.preset || state.config.preset]?.effort || state.config.effort || '',
    labels[permissions.sandbox] || '默认权限', values.cwd || session.cwd || state.config.cwd || '');
  renderTaskProgress(session.task, taskStatus);
  queue.sync(session, state.config.appId);
  renderContextUsage(session);
  $('chatStop').hidden = !session.busy && !session.queued;
  $<HTMLButtonElement>('openDirectMessage').disabled = !state.connected || directSending;
  updateSend(state.connected, Boolean(record.sending), record.draft);
  $('chatSendError').textContent = record.error || (!state.connected ? 'QQ 尚未连接，连接恢复后可发送消息。' : session.sidebarError || '');
  refreshSessionSettings(session);
  renderContextOperation(session);
  $('openDesktopSessions').hidden = session.role === 'group' || session.role === 'guest';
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
    const result = await api('session', { scope: session.scope, target_id: session.peerId, action: 'chat', text });
    if (!record.pending.length && qqCommands.has(text.split(/\s+/, 1)[0]!.toLowerCase())) {
      if (selectedSession === key) pageFeedback('命令已提交，回复将发往 QQ。');
    } else if (!record.pending.length && !result.waiting) record.optimistic.push({ id: `local-pending-${Date.now()}`, role: 'user', source: 'local', text, knownUserIds });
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
  $('contextUsageDetails').textContent = text;
  const bar = $<HTMLProgressElement>('sessionUsageBar');
  bar.hidden = percent == null;
  bar.value = Math.min(100, Math.max(0, percent || 0));
}

function currentContextOperation(session: any): ContextOperation | undefined {
  const key = sessionKey(session);
  const local = contextRequests.get(key);
  const remote: ContextOperation | undefined = session.contextOperation;
  if (local?.status === 'failed' && (contextNoticeRemaining(local) <= 0 || remote?.status === 'running' ||
    remote && remote.startedAt >= local.startedAt)) contextRequests.delete(key);
  return contextRequests.get(key) ?? remote;
}

function renderContextOperation(session: any): void {
  const key = sessionKey(session);
  const operation = currentContextOperation(session);
  const running = operation?.status === 'running';
  if ($('sessions').firstElementChild?.getAttribute('data-session') === key) renderContextNotice($('chatContextOperation'), operation);
  if ($<HTMLDialogElement>('sessionSettingsDialog').open && $('sessionSettingsDialog').dataset.session === key) {
    renderContextNotice($('contextOperationStatus'), operation);
    $<HTMLButtonElement>('compactContext').disabled = Boolean(running || session.busy || session.queued || !state.connected);
    $<HTMLButtonElement>('resetContext').disabled = Boolean(running || !state.connected);
    $<HTMLButtonElement>('compactContext').textContent = running && operation.kind === 'compact' ? '正在压缩…' : '压缩历史';
    $<HTMLButtonElement>('resetContext').textContent = running && operation.kind === 'reset' ? '正在重置…' : '重置上下文';
  }
}

async function contextAction(session: any, kind: ContextOperation['kind']): Promise<void> {
  const key = sessionKey(session);
  if (currentContextOperation(session)?.status === 'running') return;
  const startedAt = Date.now();
  contextRequests.set(key, { kind, status: 'running', startedAt, message: kind === 'reset' ? '正在重置上下文…' : '正在提交压缩请求…' });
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
    contextRequests.set(key, { kind, status: 'failed', startedAt, finishedAt: Date.now(),
      message: `${kind === 'reset' ? '重置上下文' : '压缩历史'}失败：${error instanceof Error ? error.message : error}` });
    renderContextOperation(state.sessions.find((item: any) => sessionKey(item) === key) || session);
  }
}

const openAutomations = bindAutomations(api, sessionTitle);
const queue = bindQueue(api, sessionTitle, refresh);
const { openSessionSettings, refreshSessionSettings, dirtySessions } = bindSessionSettings({
  getState: () => state, sessionTitle, sessionIdentity, renderContextOperation, contextAction,
  save: (session, settings) => action('session', { scope: session.scope, target_id: session.peerId, action: 'configure', settings }, '会话设置已保存'),
});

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
    $('qqSymbol').dataset.ready = String(Boolean(state.connected));
    if (state.error) pageError(state.error);
    else if (connectionError && $('error').textContent === connectionError) pageError('');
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
    pageError(connectionError);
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
    $('login').textContent = value.authenticated ? '重新登录' : '登录 Codex';
    $('codexSymbol').dataset.ready = String(Boolean(value.authenticated));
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
    $('catalogSkills').hidden = !catalog.skills.length;
    $('catalogSkillsList').textContent = catalog.skills.map((skill: any) => skill.name).join('、');
    showFeedback($('catalogInfo'), `${models.data.length} 个模型 · ${catalog.skills.length} 个可用技能`, 'info');
  } catch (error) { showFeedback($('catalogInfo'), `读取失败：${error instanceof Error ? error.message : error}`, 'error'); }
  finally { control.disabled = false; control.textContent = '刷新列表'; control.setAttribute('aria-busy', 'false'); }
}

function bindNavigation(): void {
  const modules: Record<string, Icon> = { connection: 'connection', access: 'access', models: 'models',
    prompts: 'chat', media: 'image', live: 'live', runtime: 'sliders' };
  document.querySelectorAll<HTMLElement>('[data-tab]').forEach(button => {
    button.insertAdjacentHTML('afterbegin', icon(modules[button.dataset.tab!]!));
    button.title = button.querySelector('small')?.textContent || '';
  });
  document.querySelectorAll<HTMLElement>('[data-view-button]').forEach(button =>
    button.insertAdjacentHTML('afterbegin', icon(button.dataset.viewButton === 'sessions' ? 'chat' : 'gear')));
  $('qqSymbol').innerHTML = icon('robot');
  $('codexSymbol').innerHTML = icon('terminal');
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
    if (!event.isComposing && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      const dialog = document.querySelector('dialog[open]');
      if (dialog?.id === 'sessionSettingsDialog') { event.preventDefault(); $('saveSession').click(); }
      else if (!dialog && view === 'settings') { event.preventDefault(); $(selectedSetting === 'live' ? 'saveLiveSettings' : 'save').click(); }
      return;
    }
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
  bindChatMenuDismissal();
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
      pageFeedback(`已通过 QQ Bot 发送至 ${sessionTitle(session)}${files.length ? `，共 ${files.length} 个文件` : ''}`); await refresh();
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
    if (patch.access) {
      patch.accessBaseline = structuredClone(savedDraft.access);
      patch.accessAppId = savedDraft.appId;
    }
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
  $('sessionModelFields').addEventListener('focusin', event => {
    if (!catalogReady && event.target instanceof HTMLInputElement && event.target.hasAttribute('list')) void catalog();
  });
  $('refreshAccount').onclick = () => { void account(); };
  $('login').onclick = async () => {
    const result = await action('login');
    if (result?.authUrl) {
      const link = $<HTMLAnchorElement>('loginLink'); link.href = result.authUrl; link.style.display = 'inline';
      showFeedback($('accountStatus'), '请打开登录链接完成授权，再刷新状态。', 'info');
    }
  };
  $('shutdown').onclick = async () => { const result = await action('shutdown'); if (result) { $('connectionStatus').textContent = '后台已退出'; pageFeedback('可从插件入口重新启动。', 'info'); } };
  $('addPreset').onclick = () => {
    const input = $<HTMLInputElement>('newPresetId'); const id = input.value.trim();
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) { pageError('预设 ID 使用字母、数字、下划线或短横线。', true); return; }
    if (draft.presets[id]) { pageError('此预设 ID 已存在。', true); return; }
    pageError(connectionError || '');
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
void main().catch((error) => { pageError(error.message); });
