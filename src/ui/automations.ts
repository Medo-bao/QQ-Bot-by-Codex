import type { AutomationView } from '../automations.ts';
import { icon } from './icons.ts';
import { cancelDismiss, dismissAfter } from './feedback.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => $<HTMLInputElement>(id);
const dateTime = (at: number) => {
  const date = new Date(at);
  return new Date(at - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
const format = (at: number) => dateTime(at).replace('T', ' ');
const repeat = { once: '仅一次', daily: '每天', weekdays: '周一至周五', weekly: '每周' };

export function bindAutomations(api: (action: string, args: object) => Promise<AutomationView>, title: (session: any) => string) {
  const dialog = $<HTMLDialogElement>('automationDialog');
  const fields = $<HTMLFieldSetElement>('automationFields');
  const feedback = $('automationFeedback');
  const composer = $<HTMLFormElement>('scheduleForm');
  const discussion = $<HTMLFormElement>('discussionPane');
  const body = dialog.querySelector<HTMLElement>('.dialog-body')!;
  let target: { appId: string; scope: string; target_id: string };
  let savedPolicy: AutomationView['discussion'];
  let epoch = 0, ready = false;
  let refreshTimer: number | undefined;

  function note(message = '', error = false) {
    cancelDismiss(feedback);
    feedback.textContent = message;
    feedback.hidden = !message;
    feedback.className = error ? 'form-error' : 'notice';
    if (message) body.scrollTop = 0;
  }
  function pane(group: boolean) {
    $('scheduleTab').setAttribute('aria-pressed', String(!group));
    $('discussionTab').setAttribute('aria-pressed', String(group));
    $('schedulePane').hidden = group;
    discussion.hidden = !group;
    if (ready) note();
    body.scrollTop = 0;
    refreshStatus();
  }

  function options() {
    const enabled = input('discussionEnabled').checked;
    const quiet = input('discussionQuiet').checked;
    $('discussionOptions').hidden = !enabled;
    $('discussionHours').hidden = !quiet;
    for (const el of $('discussionOptions').querySelectorAll<HTMLInputElement>('input,textarea'))
      el.disabled = !enabled || el.type === 'time' && !quiet;
  }

  function display(data: AutomationView, sync: boolean) {
    const list = $('scheduleList');
    const history = $('scheduleHistoryList');
    list.replaceChildren();
    history.replaceChildren();
    $('scheduleListTitle').textContent = '待发送 · ' + data.jobs.length;
    const row = (area: HTMLElement, content: string, caption: string, error?: string) => {
      const entry = document.createElement('div'); entry.className = 'auto-item';
      const text = document.createElement('div');
      const label = document.createElement('small'); label.textContent = caption;
      const message = document.createElement('p'); message.textContent = content;
      text.append(label, message); entry.append(text); area.append(entry);
      if (error) {
        const detail = document.createElement('small'); detail.className = 'form-error';
        detail.textContent = error; text.append(detail);
      }
      return entry;
    };
    for (const job of data.jobs) {
      const entry = row(list, job.text, [format(job.at), repeat[job.repeat], job.kind === 'reminder' ? '提醒' : '原文发送'].join(' · '));
      const button = document.createElement('button');
      button.type = 'button'; button.disabled = !!job.sending;
      button.textContent = job.sending ? '发送中' : '取消';
      button.onclick = () => void run({ operation: 'cancel', id: job.id }, '已取消任务');
      entry.append(button);
    }
    if (!data.jobs.length) {
      const empty = document.createElement('p'); empty.className = 'notice'; empty.textContent = '当前会话还没有定时任务。'; list.append(empty);
    }
    $('scheduleHistory').hidden = !data.history.length;
    for (const h of data.history) row(history, h.text, format(h.at) + (h.error ? ' · 未送达' : ' · 已发送'), h.error);
    const d = data.discussion;
    savedPolicy = d;
    if (sync) {
      input('discussionEnabled').checked = d.enabled;
      input('discussionTopics').value = d.topics;
      input('discussionInterval').value = String(d.interval);
      input('discussionCooldown').value = String(d.cooldown ?? d.interval);
      input('discussionLimit').value = String(d.dailyLimit);
      input('discussionQuiet').checked = d.quiet;
      input('discussionFrom').value = d.from;
      input('discussionTo').value = d.to;
      options();
    }
    displayStatus(data);
  }

  function displayStatus(data: AutomationView) {
    const d = data.discussion, m = data.meter;
    const status = $('discussionStatus'), content = document.createDocumentFragment();
    const state = document.createElement('strong');
    state.textContent = data.discussionStatus || (d.enabled ? '已开启' : '未开启');
    const detail = document.createElement('small');
    detail.textContent = '今日已发言 ' + data.today + ' / ' + d.dailyLimit + ' 次';
    content.append(state, detail);
    if (m.note && (m.notedAt || m.checked)) {
      const last = document.createElement('p'); last.textContent = format(m.notedAt || m.checked) + ' · ' + m.note;
      content.append(last);
    }
    if (m.lastText) {
      const line = document.createElement('p'); line.textContent = '上次发言 · ' + m.lastText; content.append(line);
    }
    if (status.textContent !== content.textContent) status.replaceChildren(content);
  }

  // Refresh only the readout, keeping unsaved form values and focus intact.
  function refreshStatus() {
    window.clearTimeout(refreshTimer);
    if (!ready || !dialog.open || discussion.hidden || fields.disabled) return;
    const request = epoch;
    refreshTimer = window.setTimeout(async () => {
      if (request !== epoch) return;
      try {
        if (!document.hidden) {
          const data = await api('session', { ...target, action: 'automation', operation: 'list' });
          if (request === epoch && dialog.open && !discussion.hidden) displayStatus(data);
        }
      } catch {
        if (request === epoch) $('discussionStatus').textContent = '暂时无法读取参与状态，正在重试…';
      } finally { if (request === epoch) refreshStatus(); }
    }, 3000);
  }

  async function run(params: Record<string, unknown>, success = '', sync = false) {
    const request = ++epoch;
    fields.disabled = true;
    note(ready ? '' : '正在读取…');
    try {
      const data = await api('session', { ...target, action: 'automation', ...params });
      if (request !== epoch || !dialog.open) return;
      display(data, sync);
      ready = true;
      if (params.operation === 'create') {
        input('scheduleText').value = '';
        input('scheduleTime').value = dateTime(Date.now() + 10 * 60000);
      }
      note(success);
      if (success) dismissAfter(feedback, 3500, () => note());
    } catch (error) {
      if (request === epoch) note(error instanceof Error ? error.message : '请稍后再试。', true);
    } finally {
      if (request === epoch) { fields.disabled = !ready; refreshStatus(); }
    }
  }

  function syncKind() {
    const reminder = input('scheduleKind').value === 'reminder';
    $('scheduleHint').textContent = reminder ? '到时发送「提醒 · 消息内容」。' : '按原文发送，无需 AI 处理。';
    $('scheduleCreate').textContent = reminder ? '添加提醒' : '定时发送';
    $('scheduleTimeLabel').textContent = input('scheduleRepeat').value === 'once' ? '发送时间' : '首次发送时间';
  }
  $('scheduleKind').onchange = $('scheduleRepeat').onchange = syncKind;
  $('scheduleRefresh').innerHTML = icon('refresh');
  $('scheduleRefresh').onclick = () => void run({ operation: 'list' });
  $('automationClose').innerHTML = icon('close');
  $('automationClose').onclick = () => dialog.close();
  dialog.addEventListener('close', () => { epoch++; window.clearTimeout(refreshTimer); });
  $('scheduleTab').onclick = () => pane(false);
  $('discussionTab').onclick = () => pane(true);
  input('discussionEnabled').onchange = input('discussionQuiet').onchange = options;
  composer.onsubmit = event => {
    event.preventDefault();
    const at = new Date(input('scheduleTime').value).getTime();
    const text = input('scheduleText').value.trim();
    if (!text || !Number.isFinite(at) || at <= Date.now()) return note('请填写消息内容并选择未来的时间。', true);
    void run({ operation: 'create', job: { kind: input('scheduleKind').value, repeat: input('scheduleRepeat').value, at, text } }, '已添加到当前会话的定时任务');
  };
  discussion.onsubmit = event => {
    event.preventDefault();
    const enabled = input('discussionEnabled').checked;
    void run({ operation: 'discussion', discussion: enabled ? { enabled, topics: input('discussionTopics').value,
      interval: Number(input('discussionInterval').value), cooldown: Number(input('discussionCooldown').value),
      dailyLimit: Number(input('discussionLimit').value),
      quiet: input('discussionQuiet').checked, from: input('discussionFrom').value, to: input('discussionTo').value,
    } : { ...savedPolicy, enabled } }, enabled ? '已开启本群的 AI 参与' : '已关闭本群的 AI 参与', true);
  };

  return async (session: any, appId: string) => {
    target = { appId, scope: session.scope, target_id: session.peerId };
    ready = false;
    composer.reset(); discussion.reset(); syncKind();
    fields.disabled = true; fields.hidden = true;
    $('automationPeer').textContent = title(session);
    $('automationSwitch').hidden = $('automationGroupNote').hidden = session.scope !== 'group';
    input('scheduleTime').value = dateTime(Date.now() + 10 * 60000);
    $<HTMLDetailsElement>('scheduleHistory').open = false;
    pane(false);
    dialog.showModal();
    await run({ operation: 'list' }, '', true);
    fields.hidden = !ready;
  };
}
