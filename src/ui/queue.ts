import type { QueueItem, QueueView } from '../task-queue.ts';
import { icon, type Icon } from './icons.ts';
import { cancelDismiss, dismissAfter } from './feedback.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const hint = '仅管理当前会话的等待项，正在执行的任务不受影响。';
const elapsed = (from: number) => {
  const seconds = Math.max(0, Math.floor((Date.now() - from) / 1000));
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
};

function preview(item: QueueItem) {
  const text = document.createElement('button');
  text.className = 'queue-text';
  text.textContent = [item.quoted ? '引用消息' : '', item.text, ...item.files.map(file => '附件 · ' + file)].filter(Boolean).join('\n') || '空消息';
  text.title = '展开或收起消息';
  text.setAttribute('aria-expanded', 'false');
  text.onclick = () => text.setAttribute('aria-expanded', String(text.getAttribute('aria-expanded') !== 'true'));
  return text;
}

export function bindQueue(api: (action: string, params: object) => Promise<QueueView>,
  title: (session: any) => string, refresh: () => Promise<void>) {
  const dialog = $<HTMLDialogElement>('queueDialog');
  const list = $('queueItems'), current = $('queueCurrent'), feedback = $('queueFeedback');
  const reload = $<HTMLButtonElement>('queueRefresh'), clear = $<HTMLButtonElement>('queueClear');
  const confirm = $('queueConfirm'), apply = $<HTMLButtonElement>('queueApply');
  let target: { appId: string; scope: string; target_id: string };
  let data: QueueView | undefined, timer: number | undefined;
  let request = 0, loading = false;
  let editing: string | undefined;

  function note(text = hint, error = false) {
    cancelDismiss(feedback);
    feedback.textContent = text;
    feedback.classList.toggle('queue-error', error);
    confirm.hidden = true;
  }

  function clocks() {
    for (const clock of dialog.querySelectorAll('time')) {
      clock.textContent = (clock.closest('#queueCurrent') ? '已运行 ' : '已等待 ') + elapsed(Number(clock.dataset.since));
    }
  }

  function ask(item?: QueueItem) {
    if (!data || loading) return;
    note(item ? '取消「' + (item.text || item.files[0] || '引用消息').slice(0, 30) + '」的排队？' :
      '清空这 ' + data.items.length + ' 个等待项？当前任务会继续执行。');
    confirm.hidden = false;
    apply.textContent = item ? '确认取消' : '确认清空';
    apply.onclick = () => void run(item ? 'cancel' : 'clear', item?.id);
    $('queueBack').focus();
  }

  function edit(item: QueueItem, row: HTMLElement) {
    note('保存后仍按原位置执行。');
    editing = item.id;
    const form = document.createElement('form');
    const input = document.createElement('textarea');
    input.value = item.text; input.rows = 3; input.setAttribute('aria-label', '编辑本机排队消息');
    const back = document.createElement('button'), save = document.createElement('button');
    back.type = 'button'; back.textContent = '取消编辑';
    save.type = 'submit'; save.className = 'primary'; save.textContent = '保存';
    back.onclick = () => { editing = undefined; void run('list'); };
    form.onsubmit = event => {
      event.preventDefault();
      if (!input.value.trim() || input.value.trimStart().startsWith('/')) return note('请输入普通消息，不能改为命令。', true);
      void run('edit', item.id, input.value.trim());
    };
    for (const btn of list.querySelectorAll('button')) btn.disabled = true;
    clear.disabled = reload.disabled = true;
    form.append(input, back, save); row.replaceChildren(form); input.focus();
  }

  function draw(view: QueueView) {
    current.replaceChildren();
    current.hidden = !view.current;
    if (view.current) {
      const meta = document.createElement('div');
      const phase = document.createElement('strong');
      phase.textContent = view.phase || '正在执行';
      meta.append(phase, document.createTextNode(view.current.source));
      if (view.current.startedAt) {
        const clock = document.createElement('time');
        clock.dataset.since = String(view.current.startedAt); meta.append(clock);
      }
      current.append(meta, preview(view.current));
    }
    $('queueCount').textContent = '等待执行 · ' + view.items.length;
    clear.hidden = !view.items.length;
    $('queueEmpty').hidden = Boolean(view.items.length);
    list.replaceChildren();
    view.items.forEach((item, i) => {
      const row = document.createElement('li'), number = document.createElement('span');
      number.textContent = String(i + 1);
      const content = document.createElement('div'), meta = document.createElement('div');
      const sender = document.createElement('span'), clock = document.createElement('time');
      sender.textContent = item.source;
      clock.dataset.since = String(item.queuedAt);
      meta.append(sender, clock);
      if (item.count > 1) meta.append('合并 ' + item.count + ' 条');
      content.append(meta, preview(item));
      const controls = document.createElement('div'); controls.className = 'queue-controls';
      function button(glyph: Icon, label: string, action: () => void, disabled = false) {
        const btn = document.createElement('button'); btn.className = 'tool-button';
        btn.setAttribute('aria-label', label + '第 ' + (i + 1) + ' 项'); btn.title = label;
        btn.innerHTML = icon(glyph); btn.disabled = disabled; btn.onclick = action; controls.append(btn);
      }
      if (item.editable) button('edit', '编辑', () => edit(item, row));
      if (view.items.length > 1) {
        button('first', '置顶', () => void run('first', item.id), !i);
        button('up', '上移', () => void run('up', item.id), !i);
        button('lower', '下移', () => void run('down', item.id), i === view.items.length - 1);
      }
      button('close', '取消排队', () => ask(item));
      row.dataset.id = item.id; row.append(number, content, controls); list.append(row);
    });
    clocks();
  }

  async function run(operation: string, id?: string, text?: string) {
    if (loading || !dialog.open) return;
    const token = ++request;
    loading = clear.disabled = reload.disabled = apply.disabled = true;
    list.inert = true;
    try {
      const previous = operation === 'edit' ? data?.items.find(item => item.id === id)?.text : undefined;
      const next = await api('session', { ...target, action: 'queue', operation, revision: data?.revision, id, text, previous });
      if (!dialog.open || token !== request) return;
      data = next; editing = undefined;
      draw(next);
      note(operation === 'cancel' ? '已取消排队。' : operation === 'clear' ? '已清空等待项。' :
        operation === 'edit' ? '消息已更新。' : operation === 'list' ? hint : '已调整执行顺序。');
      if (operation !== 'list') dismissAfter(feedback, 3500, () => note());
      if (id) Array.from(list.children).find(row => (row as HTMLElement).dataset.id === id)?.scrollIntoView({ block: 'nearest' });
      if (operation !== 'list') void refresh();
    } catch (error) {
      if (token !== request) return;
      note(error instanceof Error ? error.message : '队列读取失败，请刷新后重试。', true);
      if (operation !== 'list') void refresh();
    } finally {
      if (token === request) {
        loading = apply.disabled = list.inert = false;
        clear.disabled = reload.disabled = Boolean(editing);
      }
    }
  }

  $('queueClose').innerHTML = icon('close');
  $('queueClose').onclick = () => dialog.close();
  $('queueBack').onclick = () => note();
  reload.innerHTML = icon('refresh');
  reload.onclick = () => void run('list');
  clear.onclick = () => ask();
  dialog.addEventListener('close', () => { request++; window.clearInterval(timer); });

  return {
    open(session: any, appId: string) {
      target = { appId, scope: session.scope, target_id: session.peerId };
      data = undefined; editing = undefined; loading = false;
      $('queuePeer').textContent = title(session);
      $('queueCount').textContent = '正在读取…'; list.replaceChildren();
      current.hidden = clear.hidden = $('queueEmpty').hidden = true;
      note(); dialog.showModal();
      timer = window.setInterval(clocks, 1000);
      void run('list');
    },
    sync(session: any, appId: string) {
      if (!dialog.open) return;
      if (appId !== target.appId || session.scope !== target.scope || session.peerId !== target.target_id) return dialog.close();
      if (!data || loading || editing) return;
      if (session.task?.revision && session.task.revision !== data.revision || !session.task && (data.current || data.items.length)) {
        void run('list');
      } else if (data.current && session.task?.phase !== data.phase) {
        data.phase = session.task?.phase;
        current.querySelector('strong')!.textContent = data.phase || '正在执行';
      }
    },
  };
}
