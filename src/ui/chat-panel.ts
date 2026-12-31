import { efforts } from './settings-fields.ts';
import { icon } from './icons.ts';
import { cancelDismiss, dismissAfter } from './feedback.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const modelName = (id: string) => id.replace(/^gpt-/i, 'GPT-');

interface PanelActions {
  rename: () => void;
  settings: (section?: 'permissionMode' | 'cwd' | 'context') => void;
  direct: () => void;
  automations: () => void;
  queue: () => void;
  projects: () => void;
  stop: () => Promise<void>;
  send: () => Promise<void>;
  draft: (text: string) => void;
  scroll: (offset: number, following: boolean) => void;
  modelList: () => Promise<string[]>;
  updateModel: (model: string, effort: string) => Promise<void>;
  modelDefaults: () => { model?: string; effort?: string };
}

function closeMenus(): void {
  for (const menu of document.querySelectorAll<HTMLElement>('#sessions .composer-menu:not([hidden])')) {
    cancelDismiss(menu);
    menu.hidden = true;
    $('sessions').querySelector(`[aria-controls="${menu.id}"]`)?.setAttribute('aria-expanded', 'false');
  }
}

// Bind once for all chats, including clicks on non-focusable areas outside the panel.
export function bindChatMenuDismissal(): void {
  const outside = (event: Event) => {
    if (!(event.target as Element).closest('.composer-menu,#chatModel,#chatPlus,#chatContextUsage')) closeMenus();
  };
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('focusin', outside);
  window.addEventListener('blur', closeMenus);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing && document.querySelector('#sessions .composer-menu:not([hidden])')) {
      event.preventDefault();
      closeMenus();
      $('chatInput').focus();
    }
  });
}

export function mountChatPanel(key: string, draft: string, actions: PanelActions): void {
  // Only static markup and bundled icon paths go into these templates.
  $('sessionTopbar').innerHTML = `<header class="chat-header">
    <div class="chat-heading"><h2 id="chatTitle"></h2><span id="chatScope"></span>
      <button id="renameSession" class="tool-button" aria-label="重命名会话" title="重命名会话">${icon('edit')}</button>
    </div>
    <div class="chat-header-actions">
      <button id="openDesktopSessions" title="项目会话" aria-label="项目会话">${icon('folder')}<span>项目会话</span></button>
      <button id="openDirectMessage" title="直接发送到 QQ，不经过 AI" aria-label="直接发送">${icon('send')}<span>直接发送</span></button>
      <button id="openAutomations" class="tool-button" title="主动消息 · 定时提醒与群聊参与" aria-label="主动消息">${icon('clock')}</button>
      <button id="openSessionSettings" class="tool-button" title="会话设置" aria-label="会话设置">${icon('sliders')}</button>
    </div>
  </header>`;
  const panel = document.createElement('div');
  panel.className = 'chat-window';
  panel.dataset.session = key;
  panel.innerHTML = `
    <div class="chat-timeline">
      <div id="chatHistory" class="chat-history" role="region" tabindex="0" aria-label="聊天记录"></div>
      <button id="scrollToLatest" class="scroll-latest" aria-label="回到最新消息" title="回到最新消息" hidden>${icon('arrow')}</button>
    </div>
    <div class="chat-dock">
      <p id="chatContextOperation" class="context-operation" role="status" hidden></p>
      <div class="work-status">
        <span id="chatTaskStatus" class="chat-task-status" role="status" hidden></span>
        <div id="chatProgress" class="task-progress" hidden></div>
        <button type="button" id="openQueue" aria-haspopup="dialog" title="管理排队消息" hidden>${icon('queue')}<span></span></button>
      </div>
      <form id="chatComposer" class="composer-box">
        <textarea id="chatInput" rows="1" aria-label="输入消息" placeholder="继续对话，或输入 / 查看命令" title="Enter 发送，Shift+Enter 换行"></textarea>
        <div class="composer-actions">
          <button type="button" id="chatPlus" class="tool-button" aria-label="更多操作" aria-expanded="false" aria-controls="chatMenu" title="更多操作">${icon('plus')}</button>
          <button type="button" id="chatAccess" class="composer-link" title="权限与会话设置">${icon('access')}<span></span>${icon('down')}</button>
          <button type="button" id="chatModel" class="composer-link" aria-label="选择模型和推理强度" title="选择模型和推理强度" aria-expanded="false" aria-controls="modelMenu">
            <span id="chatModelLabel"></span><span id="chatEffort"></span>${icon('down')}
          </button>
          <button type="button" id="chatStop" class="send-circle" title="中止任务并取消排队" aria-label="中止任务并取消排队" hidden>
            <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><rect x="1" y="1" width="12" height="12" fill="currentColor" rx="2.5"/></svg>
          </button>
          <button id="chatSend" class="send-circle" type="submit" title="发送 (Enter)" aria-label="发送" disabled>${icon('arrow')}</button>
        </div>
      </form>
      <div class="composer-meta">
        <button id="chatLocation" type="button">${icon('monitor')}<span>本机</span></button>
        <button id="chatContextUsage" type="button" aria-expanded="false" aria-controls="usageMenu">
          <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="7"/><circle id="usageRing" cx="10" cy="10" r="7" pathLength="100"/></svg>
          <span></span>
        </button>
      </div>
      <p id="chatSendError" role="alert"></p>
      <div class="composer-menu" id="chatMenu" hidden>
        <button data-menu-action="openDirectMessage">${icon('send')}直接发送文字或文件</button>
        <button data-menu-action="openQueue">${icon('queue')}排队消息</button>
        <button data-menu-action="openAutomations">${icon('clock')}主动消息</button>
        <button data-menu-action="openDesktopSessions">${icon('folder')}项目会话</button>
        <button data-menu-action="openSessionSettings">${icon('sliders')}会话设置</button>
        <hr><button id="pickCommand">${icon('command')}会话命令<kbd>/</kbd></button>
      </div>
      <div class="composer-menu" id="commandMenu" aria-label="会话命令" hidden></div>
      <div class="composer-menu" id="usageMenu" hidden>
        <strong>上下文窗口</strong><p id="usageAmount"></p><p>接近上限时由 Codex 自动压缩。</p>
        <button id="manageContext">${icon('sliders')}管理上下文</button>
      </div>
      <form class="composer-menu" id="modelMenu" hidden>
        <label>本会话模型<select id="quickModel"></select></label>
        <label>推理强度<select id="quickEffort"></select></label>
        <p id="modelNote" role="status"></p>
        <div><button type="button" data-menu-action="openSessionSettings">更多设置</button><button class="primary" id="applyModel" type="submit">应用</button></div>
      </form>
    </div>`;
  $('sessions').replaceChildren(panel);
  const input = $<HTMLTextAreaElement>('chatInput');
  const form = $<HTMLFormElement>('chatComposer');
  const send = $<HTMLButtonElement>('chatSend');
  const history = $('chatHistory');
  const latest = $('scrollToLatest');
  const plus = $('chatPlus');
  const model = $('chatModel');
  const usage = $('chatContextUsage');
  const shortcuts = $('commandMenu');
  const quick = $<HTMLFormElement>('modelMenu');
  const modelChoice = $<HTMLSelectElement>('quickModel');
  const effortChoice = $<HTMLSelectElement>('quickEffort');
  const note = $('modelNote');
  const apply = $<HTMLButtonElement>('applyModel');
  const usageMenu = $('usageMenu');
  let selected = 0;

  function toggleMenu(button: HTMLElement): boolean {
    const opening = button.getAttribute('aria-expanded') !== 'true';
    closeMenus();
    if (opening) {
      button.setAttribute('aria-expanded', 'true');
      $(button.getAttribute('aria-controls')!).hidden = false;
    }
    return opening;
  }
  $('renameSession').onclick = actions.rename;
  $('openSessionSettings').onclick = () => actions.settings();
  $('chatAccess').onclick = () => actions.settings('permissionMode');
  $('chatLocation').onclick = () => actions.settings('cwd');
  $('manageContext').onclick = () => { closeMenus(); actions.settings('context'); };
  $('openDirectMessage').onclick = actions.direct;
  $('openAutomations').onclick = actions.automations;
  $('openQueue').onclick = actions.queue;
  $('openDesktopSessions').onclick = actions.projects;
  $('chatStop').onclick = () => void actions.stop();
  plus.onclick = () => {
    const direct = panel.querySelector<HTMLButtonElement>('[data-menu-action="openDirectMessage"]')!;
    direct.disabled = $<HTMLButtonElement>('openDirectMessage').disabled;
    $<HTMLButtonElement>('pickCommand').disabled = Boolean(input.value.trim());
    if (toggleMenu(plus)) $('chatMenu').querySelector<HTMLButtonElement>('button:enabled')?.focus();
  };
  const dismissUsage = () => {
    if (usageMenu.hidden) return;
    dismissAfter(usageMenu, 5000, () => {
      if (!usageMenu.isConnected || usageMenu.matches(':focus-within')) return;
      usageMenu.hidden = true;
      usage.setAttribute('aria-expanded', 'false');
    });
  };
  usage.onclick = () => { if (toggleMenu(usage)) dismissUsage(); };
  usageMenu.onpointerenter = event => { if (event.pointerType === 'mouse') cancelDismiss(usageMenu); };
  usageMenu.onpointerleave = dismissUsage;
  usageMenu.addEventListener('focusout', dismissUsage);
  panel.querySelectorAll<HTMLButtonElement>('[data-menu-action]').forEach(btn => {
    btn.onclick = () => { closeMenus(); $(btn.dataset.menuAction!).click(); };
  });
  model.onclick = async () => {
    if (!toggleMenu(model)) return;
    const current = actions.modelDefaults();
    const fill = (items: string[]) => {
      modelChoice.replaceChildren(new Option('跟随全局设置', ''));
      for (const id of new Set([current.model, ...items])) if (id && id !== '(Codex default)') modelChoice.add(new Option(modelName(id), id));
      modelChoice.value = current.model === '(Codex default)' ? '' : current.model || '';
    };
    fill([]);
    effortChoice.replaceChildren(new Option('跟随全局设置', ''), ...Object.entries(efforts).map(([id, name]) => new Option(name, id)));
    effortChoice.value = current.effort || '';
    note.textContent = '正在读取模型…'; apply.disabled = modelChoice.disabled = true;
    const items = await actions.modelList();
    if (!panel.isConnected || quick.hidden) return;
    fill(items);
    note.textContent = items.length ? '只修改本会话，下一条消息生效。' : '模型列表暂不可用，可在更多设置中填写。';
    apply.disabled = modelChoice.disabled = false;
  };
  quick.onsubmit = async e => {
    e.preventDefault();
    if (apply.disabled) return;
    apply.disabled = true;
    try {
      await actions.updateModel(modelChoice.value, effortChoice.value);
      if (panel.isConnected) { closeMenus(); input.focus(); }
    } catch (err) { note.textContent = err instanceof Error ? err.message : String(err); }
    finally { apply.disabled = false; }
  };

  const commands = [
    ['/bot-status', '查看任务进度'], ['/compact', '压缩当前会话历史'], ['/new', '重置 QQ 会话上下文'],
    ['/model', '查看或切换模型'], ['/bot-help', '查看全部命令'], ['/stop', '中止任务并取消排队'],
    ['/remind', '定时提醒 · 10m 喝水'], ['/schedule', '定时发送 · 每天 09:00 早安'],
    ['/reminders', '查看定时任务'], ['/cancel-reminder', '按编号取消定时任务'],
  ] as const;
  const showCommands = () => {
    const value = input.value.toLowerCase();
    const matches = commands.filter(([cmd]) => cmd.startsWith(value));
    selected = 0;
    shortcuts.replaceChildren();
    shortcuts.hidden = !value.startsWith('/') || !matches.length || matches.some(([cmd]) => cmd === value);
    if (shortcuts.hidden) return;
    for (const [command, label] of matches) {
      const button = document.createElement('button');
      button.textContent = label;
      const code = document.createElement('code'); code.textContent = command; button.prepend(code);
      button.onclick = () => { input.value = command; input.dispatchEvent(new Event('input')); input.focus(); };
      shortcuts.append(button);
    }
    shortcuts.firstElementChild?.setAttribute('data-current', '');
    const hint = document.createElement('p'); hint.textContent = '选择后再次按 Enter 提交，回复将发送到 QQ。';
    shortcuts.append(hint);
  };
  $('pickCommand').onclick = () => {
    closeMenus(); input.focus();
    if (!input.value.trim()) { input.value = '/'; input.dispatchEvent(new Event('input')); }
  };
  form.onsubmit = event => { event.preventDefault(); closeMenus(); if (!send.disabled) void actions.send(); };
  input.value = draft;
  sizeComposer(input);
  input.oninput = () => { actions.draft(input.value); sizeComposer(input); showCommands(); };
  input.onkeydown = event => {
    if (event.isComposing) return;
    if (!shortcuts.hidden && ['Enter', 'Tab', 'ArrowDown', 'ArrowUp'].includes(event.key) && !event.shiftKey) {
      event.preventDefault();
      const rows = shortcuts.querySelectorAll('button');
      if (event.key === 'Enter' || event.key === 'Tab') { rows[selected]?.click(); return; }
      rows[selected]?.removeAttribute('data-current');
      selected = (selected + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
      rows[selected]?.setAttribute('data-current', '');
      rows[selected]?.scrollIntoView({ block: 'nearest' }); return;
    }
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); if (!send.disabled) form.requestSubmit(); }
  };
  latest.onclick = () => history.scrollTo({ top: history.scrollHeight, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  history.onscroll = () => {
    if (!history.clientHeight) return;
    const follow = history.scrollHeight - history.scrollTop - history.clientHeight < 76;
    latest.hidden = follow; actions.scroll(history.scrollTop, follow);
  };
}

export function sizeComposer(input: HTMLTextAreaElement): void {
  input.style.height = 'auto';
  input.style.height = `${Math.min(182, Math.max(32, input.scrollHeight))}px`;
}

export function updateSend(connected: boolean, sending: boolean, draft: string): void {
  const button = $<HTMLButtonElement>('chatSend');
  button.disabled = !connected || !draft.trim() || sending;
  button.setAttribute('aria-busy', String(sending));
  button.title = sending ? '正在提交…' : '发送 (Enter)';
}

export function updateChatTools(model: string, effort: string, permission: string, cwd: string): void {
  $('chatModelLabel').textContent = modelName(model);
  $('chatEffort').textContent = efforts[effort] || effort || '';
  $('chatModel').title = [model, efforts[effort] || effort].filter(Boolean).join(' · ');
  $('chatAccess').querySelector('span')!.textContent = permission;
  $('chatAccess').title = '会话权限 · ' + permission;
  const location = $('chatLocation');
  const directory = cwd.split(/[\\/]/).filter(Boolean).at(-1);
  location.querySelector('span')!.textContent = directory ? '本机 · ' + directory : '本机';
  location.title = cwd ? '工作目录 · ' + cwd : '会话设置';
}
