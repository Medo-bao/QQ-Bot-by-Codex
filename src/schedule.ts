import { z } from 'zod';

export const two = (n: number) => String(n).padStart(2, '0');
export const localDay = (d: Date) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
export function localTime(at: number) {
  const d = new Date(at);
  return localDay(d) + ' ' + two(d.getHours()) + ':' + two(d.getMinutes());
}

export const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const scheduleSchema = z.object({
  kind: z.enum(['reminder', 'message']),
  text: z.string().trim().min(1).max(1000).refine(text => !/<\s*(?:qqbot-|@)|@全体成员|::[a-z-]+\{/i.test(text)),
  repeat: z.enum(['once', 'daily', 'weekdays', 'weekly']),
  at: z.number().int().positive().max(8640000000000000),
});
export type Schedule = z.infer<typeof scheduleSchema>;
export const repeatLabel = { once: '仅一次', daily: '每天', weekdays: '周一至周五', weekly: '每周' };

function weekend(d: Date) { return d.getDay() === 6 || d.getDay() === 0; }

// Advance the local calendar, not 24-hour offsets, even after sleep or a clock change.
export function nextTime(job: Schedule, now: number) {
  const first = new Date(job.at);
  if (job.repeat === 'once') return job.at;
  const d = new Date(Math.max(job.at, now));
  d.setHours(first.getHours(), first.getMinutes(), 0, 0);
  while (d.getTime() <= now || (job.repeat === 'weekdays' && weekend(d)) ||
    (job.repeat === 'weekly' && d.getDay() !== first.getDay())) d.setDate(d.getDate() + 1);
  return d.getTime();
}

export const scheduleHelp = '/remind 10m 喝水\n/schedule 明天 09:00 开会\n/schedule 每天 18:00 收工\n/reminders 查看我的定时任务\n/cancel-reminder 编号';

export function parseSchedule(command: string, args: string, now: number): Schedule {
  const kind = command === '/remind' ? 'reminder' : 'message';
  const relative = /^(\d{1,5})\s*(m|h|d|分钟|小时|天)(?:后)?\s+([\s\S]+)$/i.exec(args);
  if (relative) {
    const minutes = /^(h|小时)$/i.test(relative[2]!) ? 60 : /^(d|天)$/i.test(relative[2]!) ? 1440 : 1;
    return { kind, repeat: 'once', at: now + Number(relative[1]) * minutes * 60000, text: relative[3]! };
  }
  const parts = /^(?:(今天|明天|每天|工作日|每周|daily|weekdays|weekly|\d{4}-\d\d-\d\d)\s*)?(\d{1,2})[:：](\d\d)\s+([\s\S]+)$/.exec(args);
  if (!parts) throw new Error('请指定时间和内容。\n' + scheduleHelp);
  const [, day = '', hour, minute, text] = parts;
  const hm = two(Number(hour)) + ':' + minute;
  if (!clock.safeParse(hm).success) throw new Error('请输入 00:00 至 23:59 之间的时间。');
  const repeat = /^(每天|daily)$/.test(day) ? 'daily' : /^(工作日|weekdays)$/.test(day) ? 'weekdays' :
    /^(每周|weekly)$/.test(day) ? 'weekly' : 'once';
  const date = /^\d/.test(day) ? day : localDay(new Date(now));
  const d = new Date(date + 'T' + hm);
  if (localDay(d) !== date) throw new Error('日期无效。');
  if (day === '明天' || (!day && d.getTime() <= now)) d.setDate(d.getDate() + 1);
  const job: Schedule = { kind, repeat, at: d.getTime(), text: text! };
  return { ...job, at: nextTime(job, now) };
}

// Only unambiguous requests addressed to the bot are handled without a model.
export function reminderShortcut(text: string): string | undefined {
  const request = text.trim().replace(/^(?:请|麻烦)?(?:在)?/, '');
  if (/[?？]$/.test(request)) return;
  const relative = /^(\d{1,5}\s*(?:分钟|小时|天)后)\s*提醒我[，,：:\s]*(.+)$/u.exec(request);
  if (relative) return '/remind ' + relative[1] + ' ' + relative[2];
  const match = /^(今天|明天|每天|工作日|每周)?\s*(早上|上午|中午|下午|晚上)?\s*(\d{1,2})(?:[:：](\d\d)|点(半|\d{1,2}分?)?)\s*提醒我[，,：:\s]*(.+)$/u.exec(request);
  if (!match) return;
  const [, day = '', period, hh, minutes, part, content] = match;
  let hour = Number(hh);
  if (period && hour >= 1 && hour <= 12) {
    if ((period === '中午' && hour < 6) || (['下午', '晚上'].includes(period) && hour < 12)) hour += 12;
    else if (hour === 12 && ['早上', '上午'].includes(period)) hour = 0;
  }
  const minute = minutes ?? (part === '半' ? '30' : two(Number(part?.replace('分', '') || 0)));
  return '/remind ' + day + two(hour) + ':' + minute + ' ' + content;
}
