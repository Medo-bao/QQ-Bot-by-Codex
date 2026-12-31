import type { ContextOperation } from '../bridge.ts';

export type FeedbackTone = 'info' | 'pending' | 'success' | 'error';

const dismissals = new WeakMap<HTMLElement, number>();

export function cancelDismiss(element: HTMLElement): void {
  window.clearTimeout(dismissals.get(element));
  dismissals.delete(element);
}

export function dismissAfter(element: HTMLElement, delay: number, dismiss: () => void): void {
  cancelDismiss(element);
  dismissals.set(element, window.setTimeout(() => {
    dismissals.delete(element);
    dismiss();
  }, delay));
}

// Both surfaces read the same operation from status. Polling and remounting a
// chat must not restart the display period, even when no new status arrives.
export function contextNoticeRemaining(operation: ContextOperation): number {
  if (operation.status === 'running') return Infinity;
  const duration = operation.status === 'failed' ? 10000 : 5000;
  return duration - Math.max(0, Date.now() - (operation.finishedAt ?? operation.startedAt));
}

export function renderContextNotice(element: HTMLElement, result?: ContextOperation): void {
  cancelDismiss(element);
  const remaining = result ? contextNoticeRemaining(result) : 0;
  const operation = remaining > 0 ? result : undefined;
  const running = operation?.status === 'running';
  const elapsed = running ? ` · 已进行 ${Math.floor(Math.max(0, Date.now() - operation.startedAt) / 1000)} 秒` : '';
  element.hidden = !operation;
  element.dataset.status = operation?.status || '';
  const text = operation ? operation.message + elapsed : '';
  if (element.textContent !== text) element.textContent = text;
  element.setAttribute('aria-busy', String(running));
  if (operation && !running) dismissAfter(element, remaining, () => renderContextNotice(element));
}

export function showFeedback(element: HTMLElement, text: string, tone: FeedbackTone = 'info'): void {
  if (element.textContent !== text) element.textContent = text;
  element.dataset.feedback = tone;
}

export function showModuleBadge(module: string, text: string, tone: FeedbackTone = 'info'): void {
  const button = document.querySelector<HTMLButtonElement>(`#settingsNavigation [data-tab="${module}"]`)!;
  let badge = button.querySelector<HTMLElement>('.settings-module-state');
  if (!badge) {
    badge = document.createElement('span');
    badge.className = 'settings-module-state';
    button.append(badge);
  }
  badge.hidden = !text;
  showFeedback(badge, text, tone);
}
