type Turn = { status: string; durationMs?: number | null; startedAt?: number | null; completedAt?: number | null };

/** Codex records a duration in milliseconds and Unix timestamps in seconds. */
export function turnDurationMs(turn?: Turn): number | undefined {
  if (!turn || !['completed', 'failed', 'interrupted'].includes(turn.status)) return;
  const { durationMs, startedAt, completedAt } = turn;
  if (durationMs != null && Number.isSafeInteger(durationMs) && durationMs >= 0) return durationMs;
  if (typeof startedAt !== 'number' || typeof completedAt !== 'number' || startedAt <= 0 || completedAt < startedAt) return;
  const elapsed = (completedAt - startedAt) * 1000;
  if (Number.isSafeInteger(elapsed)) return elapsed;
}

export function formatTurnDuration(ms: number): string {
  if (ms < 1000) return '用时不足 1 秒';
  const total = Math.floor(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const seconds = total % 60;
  return '用时 ' + [hours && hours + ' 小时', minutes && minutes + ' 分', seconds && seconds + ' 秒'].filter(Boolean).join(' ');
}
