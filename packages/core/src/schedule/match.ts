import type { ScheduledTask } from '@cahciua/contracts';
import chineseDays from 'chinese-days';

const ISO_WEEKDAYS: Readonly<Record<string, number>> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

const toLocalTime = (
  now: Date,
  timezone: string,
): { readonly date: string; readonly time: string; readonly weekday: number } => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    // `hour12: false` renders midnight as "24" in some ICU versions.
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
  }).formatToParts(now).map(part => [part.type, part.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
    weekday: ISO_WEEKDAYS[parts.weekday!]!,
  };
};

/**
 * Decides whether a task is due at `now`. Returns the local date to record as
 * fired, or `null` for one-shot tasks, which are disabled after firing.
 * Overdue one-shot tasks still fire; missed recurring minutes are not backfilled.
 */
export const matchDueTask = (
  task: Pick<ScheduledTask, 'recurrence' | 'lastFiredLocalDate'>,
  now: Date,
): { readonly firedLocalDate: string | null } | undefined => {
  const { recurrence } = task;
  if (recurrence.type === 'once')
    return now.getTime() >= recurrence.onceAtMs ? { firedLocalDate: null } : undefined;

  const local = toLocalTime(now, recurrence.timezone);
  if (local.time !== recurrence.time || local.date === task.lastFiredLocalDate) return undefined;
  if (recurrence.type === 'weekly' && !recurrence.weekdays.includes(local.weekday)) return undefined;
  // `chinese-days` treats years beyond its published data as plain Mon-Fri weeks, so
  // upgrade it whenever the State Council announces the next year's holidays.
  if (recurrence.type === 'cn_workday' && !chineseDays.isWorkday(local.date)) return undefined;
  return { firedLocalDate: local.date };
};
