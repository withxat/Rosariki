import type { ChatEvent, ScheduleRecurrence } from '@cahciua/contracts';
import { createDatabase, createScheduledTaskStore, runMigrations } from '@cahciua/db';
import { useGlobalLogger } from '@guiiai/logg';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createScheduleManager } from './manager';
import { matchDueTask } from './match';

const logger = useGlobalLogger('schedule-test');
const SHANGHAI = 'Asia/Shanghai';

const due = (recurrence: ScheduleRecurrence, iso: string, lastFiredLocalDate: string | null = null) =>
  matchDueTask({ recurrence, lastFiredLocalDate }, new Date(iso))?.firedLocalDate;

describe('matchDueTask', () => {
  it('follows Chinese holidays and make-up workdays, including 2027', () => {
    const recurrence = { type: 'cn_workday', time: '10:30', timezone: SHANGHAI } as const;
    expect(due(recurrence, '2026-02-14T10:30:20+08:00')).toBe('2026-02-14'); // make-up Saturday
    expect(due(recurrence, '2026-02-16T10:30:20+08:00')).toBeUndefined(); // Spring Festival Monday
    expect(due(recurrence, '2027-01-01T10:30:20+08:00')).toBeUndefined(); // New Year's Day, a Friday
  });

  it('uses the local date and weekday of the task time zone, also right after midnight', () => {
    const daily = { type: 'daily', time: '00:05', timezone: SHANGHAI } as const;
    expect(due(daily, '2026-06-09T16:05:00Z')).toBe('2026-06-10');
    expect(due(daily, '2026-06-09T16:05:40Z', '2026-06-10')).toBeUndefined();
    expect(due(daily, '2026-06-09T16:06:00Z')).toBeUndefined();
    // 2026-06-10 is a Wednesday in Shanghai but still Tuesday in UTC.
    expect(due({ ...daily, type: 'weekly', weekdays: [3] }, '2026-06-09T16:05:00Z')).toBe('2026-06-10');
    expect(due({ ...daily, type: 'weekly', weekdays: [2] }, '2026-06-09T16:05:00Z')).toBeUndefined();
  });
});

describe('createScheduleManager', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('fires recurring tasks once per day, one-shot tasks once, and cancels only within the same chat', () => {
    vi.useFakeTimers({ now: new Date('2026-06-09T09:59:30+08:00') });
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const fired: ChatEvent[] = [];
    const manager = createScheduleManager({
      store: createScheduledTaskStore(db),
      chatIds: ['C1', 'C2'],
      emitEvent: event => { fired.push(event); },
      logger,
    });
    const c1 = manager.controlFor('C1');
    c1.create({ instruction: 'lunch', recurrence: { type: 'daily', time: '10:00', timezone: SHANGHAI } });
    c1.create({ instruction: 'once', recurrence: { type: 'once', onceAtMs: Date.parse('2026-06-09T10:02:00+08:00') } });
    const cancelled = c1.create({ instruction: 'never', recurrence: { type: 'daily', time: '10:00', timezone: SHANGHAI } });
    expect(manager.controlFor('C2').cancel(cancelled.id)).toBe(false);
    expect(c1.cancel(cancelled.id)).toBe(true);

    manager.start();
    vi.advanceTimersByTime(24 * 60 * 60_000 + 60_000);
    manager.stop();

    expect(fired.map(e => e.payload)).toMatchObject([
      { type: 'schedule_triggered', instruction: 'lunch' },
      { type: 'schedule_triggered', instruction: 'once' },
      { type: 'schedule_triggered', instruction: 'lunch' },
    ]);
    expect(c1.list().map(task => task.instruction)).toEqual(['lunch']);
    db.$client.close();
  });
});
