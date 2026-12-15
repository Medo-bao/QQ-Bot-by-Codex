import type { SessionTasks } from '../task-queue.ts';

type Task = ReturnType<SessionTasks['snapshot']>;
let ticker: number | undefined;

function duration(since: number): string {
  const total = Math.max(0, Math.floor((Date.now() - since) / 1000));
  return [Math.floor(total / 60), total % 60].map(part => String(part).padStart(2, '0')).join(':');
}

export function renderTaskProgress(task: Task, label: string) {
  const status = document.getElementById('chatTaskStatus')!;
  status.textContent = label;
  status.hidden = !label;
  const panel = document.getElementById('chatProgress')!;
  window.clearInterval(ticker);
  panel.hidden = !task;
  if (!task) return;
  const clock = document.createElement('span');
  const steps = document.createElement('span');
  const queue = document.createElement('span');
  steps.textContent = [task.merged ? '合并 ' + (task.merged + 1) + ' 条消息' : '',
    task.completedSteps ? '已完成 ' + task.completedSteps + ' 步' : ''].filter(Boolean).join(' · ');
  panel.replaceChildren(clock, steps, queue);
  const update = () => {
    if (!clock.isConnected) { window.clearInterval(ticker); return; }
    if (document.visibilityState === 'hidden') return;
    if (task.startedAt) clock.textContent = '已运行 ' + duration(task.startedAt);
    if (task.waiting) queue.textContent = '排队 ' + task.waiting + ' 项' +
      (task.oldestQueuedAt ? ' · 最早已等待 ' + duration(task.oldestQueuedAt) : '');
  };
  update();
  // Update only the clocks between status polls. Keep the live region limited to phase changes.
  ticker = window.setInterval(update, 1000);
}
