import type { ToolDefinition } from '@cahciua/agent';
import type { ScheduleControl, ScheduledTask, ScheduleRecurrence } from '@cahciua/contracts';
import * as v from 'valibot';

const DEFAULT_TIMEZONE = 'Asia/Shanghai';

const isTimeZone = (value: string): boolean => {
  try {
    void new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
};

const CreateScheduleSchema = v.object({
  instruction: v.pipe(
    v.string(),
    v.trim(),
    v.minLength(1),
    v.description('What to do when the schedule fires (the intent, not the final message text; you compose the message at that time).'),
  ),
  name: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.description('Short label.'))),
  type: v.pipe(
    v.picklist(['cn_workday', 'daily', 'weekly', 'once']),
    v.description('`cn_workday` follows the Chinese statutory calendar: skips public holidays and includes make-up workdays.'),
  ),
  time: v.optional(v.pipe(
    v.string(),
    v.regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    v.description('Local 24-hour `HH:MM`; required unless `type` is `once`.'),
  )),
  timezone: v.optional(v.pipe(
    v.string(),
    v.check(isTimeZone, 'Unknown IANA time zone'),
    v.description(`IANA time zone (default \`${DEFAULT_TIMEZONE}\`).`),
  )),
  weekdays: v.optional(v.pipe(
    v.array(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(7))),
    v.minLength(1),
    v.description('1 (Monday) through 7 (Sunday); required when `type` is `weekly`.'),
  )),
  once_at: v.optional(v.pipe(
    v.string(),
    v.isoTimestamp(),
    v.description('ISO 8601 time with offset, such as `2026-06-09T16:00:00+08:00`; required when `type` is `once`.'),
  )),
});

const toRecurrence = (input: v.InferOutput<typeof CreateScheduleSchema>): ScheduleRecurrence | { readonly error: string } => {
  if (input.type === 'once') {
    if (input.once_at === undefined) return { error: '`once_at` is required when `type` is "once".' };
    const onceAtMs = Date.parse(input.once_at);
    return onceAtMs > Date.now()
      ? { type: 'once', onceAtMs }
      : { error: '`once_at` must be in the future.' };
  }
  if (input.time === undefined) return { error: `\`time\` is required when \`type\` is "${input.type}".` };
  const base = { time: input.time, timezone: input.timezone ?? DEFAULT_TIMEZONE };
  if (input.type !== 'weekly') return { type: input.type, ...base };
  return input.weekdays
    ? { type: 'weekly', ...base, weekdays: input.weekdays }
    : { error: '`weekdays` is required when `type` is "weekly".' };
};

const formatTask = (task: ScheduledTask): Record<string, unknown> => ({
  schedule_id: task.id,
  ...(task.name ? { name: task.name } : {}),
  instruction: task.instruction,
  ...(task.recurrence.type === 'once'
    ? { type: 'once', once_at: new Date(task.recurrence.onceAtMs).toISOString() }
    : task.recurrence),
});

const CancelScheduleSchema = v.object({
  schedule_id: v.pipe(v.number(), v.integer(), v.minValue(1), v.description('ID returned by `create_schedule` or `list_schedules`.')),
});

export const createScheduleTools = (schedules: ScheduleControl): ToolDefinition[] => [
  {
    name: 'create_schedule',
    description: 'Create a recurring or one-shot task in this chat. When it fires you receive `<schedule-triggered>` with the instruction.',
    schema: CreateScheduleSchema,
    meta: { concurrency: 'exclusive', recordEvent: true, truncateOutput: false },
    execute: input => {
      const params = input as v.InferOutput<typeof CreateScheduleSchema>;
      const recurrence = toRecurrence(params);
      if ('error' in recurrence)
        return { content: JSON.stringify({ ok: false, error: recurrence.error }) };
      const task = schedules.create({
        instruction: params.instruction,
        ...(params.name !== undefined ? { name: params.name } : {}),
        recurrence,
      });
      return { content: JSON.stringify({ ok: true, ...formatTask(task) }) };
    },
  },
  {
    name: 'list_schedules',
    description: 'List active scheduled tasks in this chat.',
    schema: v.object({}),
    meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: true },
    execute: () => ({ content: JSON.stringify({ schedules: schedules.list().map(formatTask) }) }),
  },
  {
    name: 'cancel_schedule',
    description: 'Cancel an active scheduled task in this chat.',
    schema: CancelScheduleSchema,
    meta: { concurrency: 'exclusive', recordEvent: true, truncateOutput: false },
    execute: input => {
      const { schedule_id } = input as v.InferOutput<typeof CancelScheduleSchema>;
      return {
        content: JSON.stringify(schedules.cancel(schedule_id)
          ? { ok: true, schedule_id }
          : { ok: false, error: `No active schedule #${schedule_id} in this chat.` }),
      };
    },
  },
];
