import type { CreateScheduledTaskInput, ScheduledTask } from '@cahciua/contracts';
import { and, eq } from 'drizzle-orm';

import type { DB } from './client';
import { scheduledTasks } from './schema';

const toScheduledTask = (row: typeof scheduledTasks.$inferSelect): ScheduledTask => ({
  id: row.id,
  chatId: row.chatId,
  name: row.name,
  instruction: row.instruction,
  recurrence: row.recurrence,
  lastFiredLocalDate: row.lastFiredLocalDate,
  createdAtMs: row.createdAt,
});

export interface ScheduledTaskStore {
  readonly create: (chatId: string, input: CreateScheduledTaskInput) => ScheduledTask;
  readonly listEnabled: (chatId: string) => ScheduledTask[];
  readonly cancel: (chatId: string, scheduleId: number) => boolean;
  /** Records a firing: recurring tasks pass the local date, one-shot tasks pass `null` and are disabled. */
  readonly markFired: (scheduleId: number, localDate: string | null) => void;
}

export const createScheduledTaskStore = (db: DB): ScheduledTaskStore => ({
  create: (chatId, input) => toScheduledTask(
    db.insert(scheduledTasks).values({
      chatId,
      name: input.name ?? null,
      instruction: input.instruction,
      recurrence: input.recurrence,
      createdAt: Date.now(),
    }).returning().get(),
  ),
  listEnabled: chatId => db.select().from(scheduledTasks)
    .where(and(eq(scheduledTasks.chatId, chatId), eq(scheduledTasks.enabled, true)))
    .orderBy(scheduledTasks.id)
    .all()
    .map(toScheduledTask),
  cancel: (chatId, scheduleId) => db.update(scheduledTasks)
    .set({ enabled: false })
    .where(and(
      eq(scheduledTasks.id, scheduleId),
      eq(scheduledTasks.chatId, chatId),
      eq(scheduledTasks.enabled, true),
    ))
    .run().changes > 0,
  markFired: (scheduleId, localDate) => {
    db.update(scheduledTasks)
      .set(localDate === null ? { enabled: false } : { lastFiredLocalDate: localDate })
      .where(eq(scheduledTasks.id, scheduleId))
      .run();
  },
});
