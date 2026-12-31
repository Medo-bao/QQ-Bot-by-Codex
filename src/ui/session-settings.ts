import { sessionKey } from './chat-history.ts';
import { showFeedback } from './feedback.ts';
import { icon, type Icon } from './icons.ts';
import { closePermissionMenus, permissionPicker } from './permissions.ts';
import { field, labels, type Field } from './settings-fields.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
type Shortcut = 'permissionMode' | 'cwd' | 'context';
interface Actions {
  getState(): any;
  sessionTitle(session: any): string;
  sessionIdentity(session: any): string;
  renderContextOperation(session: any): void;
  contextAction(session: any, action: 'reset' | 'compact'): Promise<void>;
  save(session: any, settings: Record<string, unknown>): Promise<any>;
}

// Empty overrides continue to inherit future global changes, including context length.
// Explicit zero requests the model's own window, and an empty custom prompt removes the role.
function overrides(source: any = {}) {
  return {
    model: source.model === '(Codex default)' ? '' : source.model || '', modelProvider: source.modelProvider || '',
    effort: source.effort || '', preset: source.preset || '', cwd: source.cwd || '', imageMode: source.imageMode || '',
    sandbox: source.sandbox || '', approvalPolicy: source.approvalPolicy || '', approvalsReviewer: source.approvalsReviewer || '',
    networkAccess: source.networkAccess || '', webSearch: source.webSearch || '', contextWindow: source.contextWindow ?? null,
    prompt: source.prompt ?? null,
  };
}
function localDraft(source: any) {
  const base = overrides(source);
  return { ...base, useCustomPrompt: base.prompt != null, prompt: base.prompt ?? '' };
}
function payload(draft: ReturnType<typeof localDraft>) {
  return overrides({ ...draft, prompt: draft.useCustomPrompt ? draft.prompt : null });
}
const isRestricted = (s: any) => s.role === 'guest' || s.role === 'group';
const empty = JSON.stringify(overrides());

export function bindSessionSettings(actions: Actions) {
  const dialog = $<HTMLDialogElement>('sessionSettingsDialog');
  const body = $('sessionSettingsBody');
  const tabs = Array.from(dialog.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  const save = $<HTMLButtonElement>('saveSession');
  const restore = $<HTMLButtonElement>('resetSessionSettings');
  const discard = $<HTMLButtonElement>('discardSessionSettings');
  const note = $('sessionSaveStatus');
  const drafts = new Map<string, ReturnType<typeof localDraft>>();
  const current = () => actions.getState().sessions.find((item: any) => sessionKey(item) === dialog.dataset.session);
  let key = '', original = overrides(), draft = localDraft(original), saving = false, failure = '';
  let restricted = false;

  function select(tab: HTMLButtonElement, focus = false) {
    closePermissionMenus();
    for (const item of tabs) {
      const active = tab === item;
      item.setAttribute('aria-selected', String(active));
      item.tabIndex = active ? 0 : -1;
      $(item.getAttribute('aria-controls')!).hidden = !active;
    }
    body.scrollTop = 0;
    if (focus) tab.focus();
  }
  const symbols: Icon[] = ['sliders', 'access', 'edit', 'context'];
  tabs.forEach((tab, index) => {
    tab.insertAdjacentHTML('afterbegin', icon(symbols[index]!));
    tab.onclick = () => select(tab);
    tab.onkeydown = event => {
      const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1 }[event.key];
      if (next == null) return;
      event.preventDefault();
      select(tabs[(next + tabs.length) % tabs.length]!, true);
    };
  });
  $('closeSessionSettings').innerHTML = icon('close');
  $('closeSessionSettings').onclick = () => dialog.close();
  dialog.addEventListener('close', () => { closePermissionMenus(); });
  body.addEventListener('scroll', closePermissionMenus);

  function feedback(session: any) {
    const busy = session?.busy || session?.queued || session?.contextOperation?.status === 'running';
    const dirty = drafts.has(key);
    const changeContext = draft.preset !== original.preset || payload(draft).prompt !== original.prompt;
    save.disabled = Boolean(!dirty || busy || saving || !session);
    restore.disabled = saving || JSON.stringify(payload(draft)) === empty;
    discard.hidden = !dirty;
    discard.disabled = saving;
    save.textContent = saving ? '保存中…' : '保存更改';
    save.setAttribute('aria-busy', String(saving));
    if (failure) showFeedback(note, failure, 'error');
    else if (saving) showFeedback(note, '正在保存…', 'pending');
    else if (dirty && busy) showFeedback(note, '任务结束后可保存', 'pending');
    else if (dirty && changeContext) showFeedback(note, '保存后将开始新上下文，历史保留', 'pending');
    else if (dirty) showFeedback(note, '修改未保存，关闭后保留草稿', 'pending');
    else showFeedback(note, '未指定的选项沿用通用设置');
  }

  function render(session: any) {
    const config = actions.getState().config;
    const data = draft;
    restricted = isRestricted(session);
    let permissions: ReturnType<typeof permissionPicker> | undefined;
    const control = (path: string) => body.querySelector<HTMLInputElement | HTMLTextAreaElement>('[data-field="' + path + '"]')!;
    const sync = () => {
      const preset = config.presets?.[data.preset || config.preset];
      for (const name of ['modelProvider', 'model', 'cwd']) {
        control(name).placeholder = preset?.[name] || config[name] || 'Codex 默认';
      }
      const effort = preset?.effort || config.effort;
      const effortOption = body.querySelector<HTMLOptionElement>('[data-field="effort"] option')!;
      const effortLabel = effort ? '跟随默认 · ' + (labels[effort] || effort) : '跟随默认';
      if (effortOption.textContent !== effortLabel) effortOption.textContent = effortLabel;
      const prompt = control('prompt');
      const inherited = [session.scope === 'group' ? config.groupPrompt : config.directPrompt, preset?.prompt].filter(Boolean).join('\n');
      $('inheritedPrompt').hidden = data.useCustomPrompt;
      if (!data.useCustomPrompt) {
        $('inheritedPromptText').textContent = inherited || '未设置额外提示词';
        $('copySessionPrompt').hidden = !inherited || Boolean(data.prompt);
        $('copySessionPrompt').onclick = () => {
          control('useCustomPrompt').click();
          prompt.value = inherited;
          prompt.dispatchEvent(new Event('input'));
          prompt.focus();
        };
      }
      prompt.disabled = !data.useCustomPrompt;
      prompt.closest('label')!.hidden = !data.useCustomPrompt;
      $('sessionPromptHelp').textContent = data.useCustomPrompt
        ? '专属提示词会替代通用和预设提示词。留空可取消角色，保存后原记录仍会保留。'
        : '当前使用' + (session.scope === 'group' ? '群聊' : '私聊') + '的通用提示词' + (preset?.prompt ? '和预设提示词。' : '。');
      permissions?.refresh();
    };
    function changed() {
      if (data !== draft) return;
      failure = '';
      sync();
      if (JSON.stringify(payload(data)) !== JSON.stringify(original) || body.querySelector(':invalid')) drafts.set(key, data);
      else drafts.delete(key);
      feedback(current());
    }
    const renderFields = (element: HTMLElement, specs: Field[]) => {
      element.replaceChildren(...specs.map(spec => field(spec, data, changed)));
    };
    renderFields($('sessionModelFields'), [
      { path: 'model', label: '模型', list: 'models' },
      { path: 'effort', label: '推理强度', kind: 'select', options: ['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
      { path: 'modelProvider', label: '模型提供商', list: 'providers' },
      { path: 'preset', label: '会话预设', kind: 'select', options: ['', ...Object.keys(config.presets || {})] },
    ]);
    renderFields($('sessionWorkFields'), [
      { path: 'cwd', label: '工作目录' },
      { path: 'imageMode', label: '生图方式', kind: 'select', options: ['', 'codex', 'api'] },
    ]);
    const access = $('sessionPermissionFields'), advanced = $('customSessionPermissions');
    const advancedFields = advanced.querySelector<HTMLElement>('.settings-list')!;
    access.hidden = advanced.hidden = $('sessionPermissionHeading').hidden = restricted;
    $('sessionRestriction').hidden = !restricted;
    access.replaceChildren(); advancedFields.replaceChildren();
    if (!restricted) {
      renderFields(advancedFields, [
        { path: 'sandbox', label: '执行范围', kind: 'select', options: ['', 'read-only', 'workspace-write', 'danger-full-access'] },
        { path: 'approvalPolicy', label: '操作确认', kind: 'select', options: ['', 'on-request', 'untrusted', 'never'] },
        { path: 'approvalsReviewer', label: '审批方式', kind: 'select', options: ['', 'user', 'auto_review'] },
        { path: 'networkAccess', label: '命令联网', kind: 'select', options: ['', 'enabled', 'disabled'] },
      ]);
      renderFields(access, [{ path: 'webSearch', label: '网页搜索', kind: 'select', options: ['', 'live', 'cached', 'indexed', 'disabled'] }]);
      permissions = permissionPicker(data, body, changed, true, config);
      access.prepend(permissions.element);
    }
    renderFields($('sessionPromptFields'), [
      { path: 'useCustomPrompt', label: '使用专属提示词', kind: 'boolean', help: '只对当前会话生效。' },
      { path: 'prompt', label: '专属提示词', kind: 'textarea' },
    ]);
    renderFields($('sessionWindowField'), [
      { path: 'contextWindow', label: '上下文长度（Tokens）', kind: 'number', nullable: true, min: 0,
        help: '留空跟随通用设置，填 0 使用模型默认值。下一轮生效。' },
    ]);
    control('contextWindow').placeholder = config.contextWindow > 0 ? String(config.contextWindow) : '模型默认';
    const imageMode = config.imageGeneration?.mode || 'codex';
    body.querySelector<HTMLOptionElement>('[data-field="imageMode"] option')!.textContent = '跟随默认 · ' + (labels[imageMode] || imageMode);
    if (config.preset) body.querySelector<HTMLOptionElement>('[data-field="preset"] option')!.textContent = '跟随默认 · ' + config.preset;
    sync();
    feedback(session);
  }

  function openSessionSettings(session: any, shortcut?: Shortcut) {
    if (!session || saving) return;
    key = sessionKey(session);
    dialog.dataset.session = key;
    original = overrides(session.settings || session);
    draft = drafts.get(key) ?? localDraft(original);
    failure = '';
    const title = actions.sessionTitle(session);
    const scope = session.scope === 'group' ? '群聊' : '私聊';
    $('sessionSettingsPeer').textContent = title.startsWith(scope) ? title : scope + ' · ' + title;
    $('sessionSettingsPeer').title = actions.sessionIdentity(session);
    for (const details of body.querySelectorAll('details')) details.open = false;
    render(session);
    const tab = shortcut === 'context' ? 'context' : shortcut === 'permissionMode' ? 'permissions' : 'general';
    select($('session-tab-' + tab));
    dialog.showModal();
    actions.renderContextOperation(session);
    if (shortcut === 'cwd' || shortcut === 'permissionMode') {
      body.querySelector<HTMLElement>('[data-field="' + shortcut + '"]')?.focus();
    }
  }

  function refreshSessionSettings(session: any) {
    if (!dialog.open || key !== sessionKey(session)) return;
    if (restricted !== isRestricted(session)) render(session);
    else feedback(session);
  }

  restore.onclick = () => {
    draft = localDraft({});
    failure = '';
    if (JSON.stringify(original) === empty) drafts.delete(key); else drafts.set(key, draft);
    render(current());
  };
  discard.onclick = () => { drafts.delete(key); dialog.close(); };
  save.onclick = async () => {
    const session = current();
    if (!session || save.disabled) return;
    const invalid = body.querySelector<HTMLInputElement>(':invalid');
    if (invalid) {
      select($(invalid.closest('[role="tabpanel"]')!.getAttribute('aria-labelledby')!));
      invalid.reportValidity();
      return;
    }
    const next = payload(draft);
    const patch = Object.fromEntries(Object.entries(next).filter(([path, value]) => value !== original[path as keyof typeof original]));
    saving = true;
    failure = '';
    feedback(session);
    body.inert = true;
    try {
      const result = await actions.save(session, patch);
      if (result) {
        drafts.delete(key);
        dialog.close();
      } else failure = $('error').textContent || '正在处理其他操作，请稍后重试。';
    } finally {
      body.inert = false;
      saving = false;
      if (dialog.open) feedback(current());
    }
  };
  $('compactContext').onclick = () => { if (current()) void actions.contextAction(current(), 'compact'); };
  $('resetContext').onclick = () => { if (current()) void actions.contextAction(current(), 'reset'); };
  return { openSessionSettings, refreshSessionSettings, dirtySessions: drafts };
}
