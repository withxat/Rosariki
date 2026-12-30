import type { ChatEvent, ScheduleControl } from '@cahciua/contracts';
import type { ScheduledTaskStore } from '@cahciua/db';
import type { Logger } from '@guiiai/logg';

import { matchDueTask } from './match';

// Below one minute so timer drift can never skip the matching minute; `lastFiredLocalDate` prevents repeats.
const TICK_INTERVAL_MS = 20_000;

export interface ScheduleManagerDeps {
  readonly store: ScheduledTaskStore;
  readonly chatIds: readonly string[];
  /** Persists the event and hands it to the chat controller. */
  readonly emitEvent: (event: ChatEvent) => void;
  readonly logger: Logger;
}

export interface ScheduleManager {
  readonly controlFor: (chatId: string) => ScheduleControl;
  readonly start: () => void;
  readonly stop: () => void;
}

/** Polls enabled tasks of configured chats and fires due ones as `schedule_triggered` events. */
export const createScheduleManager = (deps: ScheduleManagerDeps): ScheduleManager => {
  const { store, chatIds, emitEvent } = deps;
  const log = deps.logger.withContext('schedule');
  let timer: ReturnType<typeof setInterval> | undefined;

  const tick = (): void => {
    const now = new Date();
    for (const task of chatIds.flatMap(chatId => store.listEnabled(chatId))) {
      try {
        const due = matchDueTask(task, now);
        if (!due) continue;
        store.markFired(task.id, due.firedLocalDate);
        emitEvent({
          chatId: task.chatId,
          receivedAtMs: now.getTime(),
          timestampSec: Math.floor(now.getTime() / 1000),
          utcOffsetMin: -now.getTimezoneOffset(),
          payload: {
            type: 'schedule_triggered',
            scheduleId: task.id,
            ...(task.name ? { name: task.name } : {}),
            instruction: task.instruction,
          },
        });
        log.withFields({ chatId: task.chatId, scheduleId: task.id, type: task.recurrence.type }).log('Scheduled task fired');
      } catch (error) {
        log.withError(error).withFields({ chatId: task.chatId, scheduleId: task.id }).error('Scheduled task failed to fire');
      }
    }
  };

  return {
    controlFor: chatId => ({
      create: input => store.create(chatId, input),
      list: () => store.listEnabled(chatId),
      cancel: scheduleId => store.cancel(chatId, scheduleId),
    }),
    start: () => {
      if (timer) return;
      timer = setInterval(tick, TICK_INTERVAL_MS);
      tick();
    },
    stop: () => {
      clearInterval(timer);
      timer = undefined;
    },
  };
};
