export type ScheduleRecurrence =
  /** China workdays, including make-up workdays (调休) and excluding statutory holidays. */
  | { readonly type: 'cn_workday'; readonly time: string; readonly timezone: string }
  | { readonly type: 'daily'; readonly time: string; readonly timezone: string }
  /** `weekdays`: 1 (Monday) through 7 (Sunday). */
  | { readonly type: 'weekly'; readonly time: string; readonly timezone: string; readonly weekdays: readonly number[] }
  | { readonly type: 'once'; readonly onceAtMs: number };

export interface ScheduledTask {
  readonly id: number;
  readonly chatId: string;
  readonly name: string | null;
  readonly instruction: string;
  readonly recurrence: ScheduleRecurrence;
  readonly lastFiredLocalDate: string | null;
  readonly createdAtMs: number;
}

export interface CreateScheduledTaskInput {
  readonly name?: string;
  readonly instruction: string;
  readonly recurrence: ScheduleRecurrence;
}

/** Chat-scoped scheduled task access exposed to tools. */
export interface ScheduleControl {
  readonly create: (input: CreateScheduledTaskInput) => ScheduledTask;
  readonly list: () => ScheduledTask[];
  readonly cancel: (scheduleId: number) => boolean;
}
