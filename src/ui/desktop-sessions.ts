import { renderMarkdown } from './markdown.ts';
import { cancelDismiss, dismissAfter } from './feedback.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

interface DesktopOptions {
  api: (action: string, payload: any) => Promise<any>;
  sessionFor: (key: string) => any;
  sessionTitle: (session: any) => string;
}

export function bindDesktopSessions({ api, sessionFor, sessionTitle }: DesktopOptions) {
  const desktopDrafts = new Map<string, { prompt: string; title: string }>();
  let desktopThreads: any[] = [];
  let desktopCursor: string | null = null;
  let desktopGeneration = 0;
  let desktopJobsLoading = false;
  let loadingThreads = false;
  let creating = false;
  let draftKey = '';
  const dialog = $<HTMLDialogElement>('desktopSessionsDialog');
  const prompt = $<HTMLTextAreaElement>('desktopPrompt');
  const title = $<HTMLInputElement>('desktopNewTitle');
  const projectPicker = $<HTMLSelectElement>('desktopNewProject');
  const send = $<HTMLButtonElement>('desktopDispatch');
  const status = $('desktopDispatchStatus');
  const errorBox = $('desktopError');

  async function desktopApi(payload: any): Promise<any> {
    const session = sessionFor(dialog.dataset.session!);
    if (!session) throw new Error('发起任务的 QQ 会话已不存在。');
    return api('session', { ...payload, scope: session.scope, target_id: session.peerId, operation: payload.action, action: 'desktop' });
  }
  function saveDesktopDraft(): void {
    if (!draftKey) return;
    if (prompt.value || title.value) desktopDrafts.set(draftKey, { prompt: prompt.value, title: title.value });
    else desktopDrafts.delete(draftKey);
  }

  function loadDraft(target: string): void {
    saveDesktopDraft();
    draftKey = target ? JSON.stringify([dialog.dataset.session, creating, target]) : '';
    const draft = desktopDrafts.get(draftKey);
    prompt.value = draft?.prompt || '';
    title.value = draft?.title || '';
    cancelDismiss(status);
    status.textContent = '';
    updateDesktopSend();
  }

  function updateDesktopSend(): void {
    const busy = Boolean(send.dataset.sending);
    send.disabled = busy || (!creating && loadingThreads) || !draftKey || !prompt.value.trim();
    send.textContent = creating ? (busy ? '创建中…' : '新建并派发') : (busy ? '派发中…' : '派发任务');
    prompt.disabled = busy || !draftKey;
    title.disabled = busy || !creating || !draftKey;
  }

  function selectProject(): void {
    dialog.dataset.project = projectPicker.value;
    $('desktopNewPath').textContent = projectPicker.selectedOptions[0]?.title || '';
    loadDraft(projectPicker.value);
  }

  async function loadProjects(): Promise<void> {
    const generation = desktopGeneration;
    const reload = $<HTMLButtonElement>('desktopReloadProjects');
    projectPicker.disabled = reload.disabled = true;
    projectPicker.replaceChildren(new Option('正在读取项目…', ''));
    loadDraft('');
    errorBox.textContent = $('desktopNewPath').textContent = '';
    try {
      const result = await desktopApi({ action: 'projects' });
      if (generation !== desktopGeneration) return;
      projectPicker.replaceChildren(new Option(result.projects.length ? '请选择本机项目' : '暂无本机项目', ''));
      const seen = new Set<string>(), repeated = new Set<string>();
      for (const { label } of result.projects) {
        if (seen.has(label)) repeated.add(label);
        seen.add(label);
      }
      for (const project of result.projects) {
        const label = repeated.has(project.label) ? project.label + ' · ' + project.path : project.label;
        const option = new Option(label, project.projectId);
        option.title = project.path;
        projectPicker.add(option);
      }
      projectPicker.value = dialog.dataset.project || '';
      if (projectPicker.selectedIndex < 0) projectPicker.selectedIndex = 0;
      selectProject();
      projectPicker.disabled = !result.projects.length;
      if (!result.projects.length) $('desktopNewPath').textContent = '请先在 Codex 中打开一个本机项目，再刷新。';
    } catch (error) {
      if (generation !== desktopGeneration) return;
      errorBox.textContent = error instanceof Error ? error.message : String(error);
      projectPicker.replaceChildren(new Option('读取失败，请刷新', ''));
    } finally {
      if (generation === desktopGeneration) reload.disabled = false;
    }
  }

  function desktopOptions(preferred?: string): void {
    const select = $<HTMLSelectElement>('desktopThreadList');
    const query = $<HTMLInputElement>('desktopSearch').value.trim().toLowerCase();
    const project = $<HTMLSelectElement>('desktopProject').value;
    const shown = desktopThreads.filter(thread => (!project || thread.cwd === project) && (!query || `${thread.title} ${thread.cwd}`.toLowerCase().includes(query)));
    select.replaceChildren(...shown.map(thread => {
      const option = document.createElement('option'); option.value = thread.id; option.textContent = thread.title || '未命名会话'; option.title = `${thread.title}\n${thread.cwd || ''}`; return option;
    }));
    select.value = preferred && shown.some(thread => thread.id === preferred) ? preferred : shown[0]?.id || '';
    $('desktopListStatus').textContent = `${shown.length} 个匹配会话${desktopCursor ? ' · 可继续加载较早会话' : ''}`;
    $('desktopMore').hidden = !desktopCursor;
    void selectDesktopThread();
  }
  async function selectDesktopThread(): Promise<void> {
    const id = $<HTMLSelectElement>('desktopThreadList').value;
    dialog.dataset.thread = id;
    loadDraft(id);
    $('desktopHistory').replaceChildren();
    const thread = desktopThreads.find(thread => thread.id === id);
    $('desktopTargetTitle').textContent = thread?.title || '选择一项会话'; $('desktopTargetInfo').textContent = thread?.cwd || '';
    const link = $<HTMLAnchorElement>('desktopOpenTarget'); link.hidden = !id; link.href = `codex://threads/${encodeURIComponent(id)}`;
    if (!id) return;
    const generation = desktopGeneration;
    $('desktopHistory').textContent = '正在读取近期回复与状态…';
    try {
      const result = await desktopApi({ action: 'read', thread_id: id });
      if (generation !== desktopGeneration || dialog.dataset.thread !== id) return;
      const list = document.createDocumentFragment();
      for (const turn of [...(result.turns || [])].reverse()) for (const item of turn.items || []) {
        if (!['userMessage', 'agentMessage'].includes(item.type)) continue;
        const text = item.type === 'userMessage' ? (item.content || []).filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n') : item.text;
        if (!text) continue;
        const article = document.createElement('article'); const label = document.createElement('small'); label.textContent = item.type === 'userMessage' ? '用户' : item.phase === 'commentary' ? '活动' : 'Codex';
        const body = renderMarkdown(text); article.append(label, body); list.append(article);
      }
      $('desktopHistory').replaceChildren(list);
      if (!$('desktopHistory').childElementCount) $('desktopHistory').textContent = '暂无可显示的消息。';
      $('desktopHistory').scrollTop = $('desktopHistory').scrollHeight;
    } catch (error) { if (generation === desktopGeneration && dialog.dataset.thread === id) $('desktopHistory').textContent = `读取失败：${error instanceof Error ? error.message : error}`; }
  }
  function renderDesktopJobs(jobs: any[]): void {
    const labels: Record<string, string> = { queued: '等待派发', submitting: '正在派发', submitted: '已派发', running: '执行中', waiting: '等待确认', completed: '已完成', failed: '失败', cancelled: '已取消', unknown: '待核实' };
    const container = $('desktopJobs'); container.replaceChildren();
    if (!jobs.length) { container.textContent = '还没有从当前 QQ 会话派发的任务。'; return; }
    for (const job of jobs) {
      const card = document.createElement('article'); card.className = 'desktop-job';
      const title = document.createElement('strong'); title.textContent = `${job.title} · ${labels[job.status] || job.status}`;
      const prompt = document.createElement('p'); prompt.className = 'notice'; prompt.textContent = job.prompt;
      const detail = document.createElement('p'); detail.textContent = job.result || job.error || job.progress || '';
      const buttons = document.createElement('div'); buttons.className = 'row';
      if (job.threadId) {
        const open = document.createElement('a'); open.textContent = '在 Codex 中打开';
        open.href = `codex://threads/${encodeURIComponent(job.threadId)}`; buttons.append(open);
      }
      if (job.status === 'queued' || job.deliveryError) {
        const button = document.createElement('button'); button.type = 'button'; button.textContent = job.deliveryError ? '重试回传 QQ' : '取消等待';
        button.onclick = async () => { button.disabled = true; try { await desktopApi({ action: job.deliveryError ? 'retry_delivery' : 'cancel', job_id: job.id }); await refreshDesktopJobs(); }
          catch (error) { errorBox.textContent = error instanceof Error ? error.message : String(error); } finally { button.disabled = false; } };
        buttons.append(button);
      }
      card.append(title, prompt, detail);
      if (job.deliveryError) { const error = document.createElement('p'); error.className = 'form-error'; error.textContent = `回传未完成：${job.deliveryError}`; card.append(error); }
      else if (job.delivered) { const done = document.createElement('p'); done.className = 'notice'; done.textContent = '结果已回传 QQ'; card.append(done); }
      card.append(buttons); container.append(card);
    }
  }
  async function refreshDesktopJobs(): Promise<void> {
    if (!dialog.open || desktopJobsLoading) return;
    desktopJobsLoading = true; const generation = desktopGeneration;
    try { const result = await desktopApi({ action: 'jobs' }); if (generation === desktopGeneration) renderDesktopJobs(result.jobs || []); }
    catch (error) { if (generation === desktopGeneration) errorBox.textContent = error instanceof Error ? error.message : String(error); }
    finally { desktopJobsLoading = false; }
  }
  async function loadDesktopThreads(more = false): Promise<void> {
    const generation = desktopGeneration; const preferred = dialog.dataset.thread;
    const reload = $<HTMLButtonElement>('desktopReload');
    const older = $<HTMLButtonElement>('desktopMore');
    loadingThreads = reload.disabled = older.disabled = true;
    updateDesktopSend();
    errorBox.textContent = ''; $('desktopListStatus').textContent = '正在读取 Codex 会话…';
    try {
      const result = await desktopApi({ action: 'list', ...(more && desktopCursor ? { cursor: desktopCursor } : {}) });
      if (generation !== desktopGeneration) return;
      desktopThreads = [...new Map([...(more ? desktopThreads : []), ...(result.threads || [])].map(thread => [thread.id, thread])).values()];
      desktopCursor = result.nextCursor;
      const project = $<HTMLSelectElement>('desktopProject'); const selected = project.value;
      project.replaceChildren(); const all = document.createElement('option'); all.value = ''; all.textContent = '全部项目'; project.append(all);
      for (const path of [...new Set<string>(desktopThreads.map(thread => thread.cwd).filter(Boolean))]) {
        const option = document.createElement('option'); option.value = path; option.textContent = path.split(/[\\/]/).filter(Boolean).at(-1) || path; option.title = path; project.append(option);
      }
      if ([...project.options].some(option => option.value === selected)) project.value = selected;
      desktopOptions(preferred); renderDesktopJobs(result.jobs || []);
    } catch (error) { if (generation === desktopGeneration) { errorBox.textContent = error instanceof Error ? error.message : String(error); $('desktopListStatus').textContent = '未能读取会话，可重试。'; } }
    finally {
      if (generation === desktopGeneration) {
        loadingThreads = reload.disabled = older.disabled = false;
        updateDesktopSend();
      }
    }
  }

  async function showMode(create: boolean): Promise<void> {
    desktopGeneration++;
    loadDraft('');
    creating = create;
    $('desktopNewMode').setAttribute('aria-pressed', String(create));
    $('desktopExistingMode').setAttribute('aria-pressed', String(!create));
    $('desktopNewPicker').hidden = $('desktopNewDetail').hidden = !create;
    $('desktopExistingPicker').hidden = $('desktopExistingDetail').hidden = create;
    $('desktopHint').textContent = create
      ? '在所选本机项目中开启独立会话，立即执行首条任务。需要确认时，请在 Codex 中处理。'
      : '沿用已有会话的模型、权限和上下文。目标忙碌时等待空闲，需要确认时请在 Codex 中处理。';
    $('desktopPromptLabel').textContent = create ? '首条任务' : '下达任务';
    prompt.placeholder = create ? '希望新会话完成的任务' : '希望选中会话完成的任务';
    updateDesktopSend();
    if (create) {
      void refreshDesktopJobs();
      await loadProjects();
    } else {
      desktopThreads = []; desktopCursor = null;
      $('desktopThreadList').replaceChildren();
      $('desktopHistory').replaceChildren();
      $('desktopTargetTitle').textContent = '选择一项会话';
      $('desktopTargetInfo').textContent = '';
      $('desktopOpenTarget').hidden = $('desktopMore').hidden = true;
      $('desktopSearch').focus();
      await loadDesktopThreads();
    }
  }

  async function openDesktopSessions(key: string): Promise<void> {
    if (dialog.dataset.session !== key) {
      delete dialog.dataset.thread;
      delete dialog.dataset.project;
      $<HTMLInputElement>('desktopSearch').value = '';
      $<HTMLSelectElement>('desktopProject').value = '';
      $<HTMLInputElement>('desktopNotify').checked = true;
    }
    dialog.dataset.session = key;
    $('desktopSource').textContent = `发起与接收结果：${sessionTitle(sessionFor(key))}`;
    $('desktopJobs').replaceChildren();
    if (!dialog.open) dialog.showModal();
    await showMode(false);
  }

  $('closeDesktopSessions').onclick = () => dialog.close();
  dialog.oncancel = event => { if (send.dataset.sending) event.preventDefault(); };
  dialog.onclose = () => { saveDesktopDraft(); desktopGeneration++; };
  $('desktopExistingMode').onclick = () => { if (creating) void showMode(false); };
  $('desktopNewMode').onclick = () => { if (!creating) void showMode(true); };
  $('desktopReloadProjects').onclick = () => { void loadProjects(); };
  projectPicker.onchange = selectProject;
  $('desktopSearch').oninput = () => desktopOptions(dialog.dataset.thread);
  $('desktopProject').onchange = () => desktopOptions(dialog.dataset.thread);
  $('desktopThreadList').onchange = () => { void selectDesktopThread(); };
  $('desktopReload').onclick = () => { void loadDesktopThreads(); };
  $('desktopMore').onclick = () => { void loadDesktopThreads(true); };
  $('desktopRefreshJobs').onclick = () => { void refreshDesktopJobs(); };
  prompt.oninput = updateDesktopSend;
  const form = $<HTMLFormElement>('desktopTaskForm');
  prompt.onkeydown = event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
      event.preventDefault();
      if (!send.disabled) form.requestSubmit();
    }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (send.disabled || send.dataset.sending) return;
    const destination = creating
      ? { action: 'create', project_id: projectPicker.value, ...(title.value.trim() ? { title: title.value.trim() } : {}) }
      : { action: 'dispatch', thread_id: dialog.dataset.thread };
    const generation = desktopGeneration;
    send.dataset.sending = 'true';
    const controls = ['closeDesktopSessions', 'desktopExistingMode', 'desktopNewMode', 'desktopNotify',
      ...(creating ? ['desktopNewProject', 'desktopReloadProjects'] : ['desktopThreadList', 'desktopProject', 'desktopSearch', 'desktopReload', 'desktopMore'])];
    for (const id of controls) $<HTMLInputElement | HTMLButtonElement>(id).disabled = true;
    updateDesktopSend();
    errorBox.textContent = '';
    cancelDismiss(status);
    status.textContent = creating ? '正在创建本机会话…' : '正在提交任务…';
    try {
      const job = await desktopApi({ ...destination, prompt: prompt.value.trim(), notify_qq: $<HTMLInputElement>('desktopNotify').checked });
      if (generation !== desktopGeneration) return;
      prompt.value = title.value = '';
      desktopDrafts.delete(draftKey);
      if (job.status === 'unknown') status.textContent = '提交结果待核实，请先查看 Codex，避免重复提交。';
      else if (creating) {
        status.textContent = '已创建并提交首条任务。';
        const open = document.createElement('a');
        open.textContent = '打开新会话';
        open.href = `codex://threads/${encodeURIComponent(job.threadId)}`;
        status.append(open);
      } else {
        status.textContent = job.status === 'queued' ? '已加入队列，目标空闲后派发。' : '任务已派发，可在下方查看进度。';
        dismissAfter(status, 3500, () => { status.textContent = ''; });
      }
      await refreshDesktopJobs();
    } catch (error) {
      errorBox.textContent = error instanceof Error ? error.message : String(error);
      status.textContent = creating ? '未收到创建确认，已保留内容。请先核对任务记录。' : '任务未能提交，内容已保留。';
    } finally {
      delete send.dataset.sending;
      for (const id of controls) $<HTMLInputElement | HTMLButtonElement>(id).disabled = false;
      updateDesktopSend();
    }
  };

  return { openDesktopSessions, refreshDesktopJobs };
}
