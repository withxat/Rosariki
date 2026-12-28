import { mergeLinkPreviews } from '@cahciua/contracts';
import type {
  ChatAttachment,
  ChatEditPayload,
  ChatEventPayload,
  ChatLinkPreview,
  ChatMemberEntry,
  ChatMessagePayload,
  ChatProfile,
  ChatUser,
  JsonValue,
  MessageSnapshot,
  ProbeDecisionKind,
  StoredChatEvent,
} from '@cahciua/contracts';
import { and, asc, desc, eq, gte, inArray, lt, lte, sql } from 'drizzle-orm';

import type { DB } from './client';
import {
  chatMemoryRevisions,
  chatWindows,
  codemodeStore,
  compactions,
  events,
  probeLogs,
  userMemoryRevisions,
} from './schema';

const STICKER_CUE_THRESHOLD = 0.55;
const STICKER_CUE_RE = /\bscue=([0-9]+(?:\.[0-9]+)?)\b/;

export interface HistoricalProbeTrigger {
  readonly decision: ProbeDecisionKind;
  readonly reason?: string;
  readonly encourageSticker?: boolean;
  readonly encourageEcho?: boolean;
}

export interface HistoricalWindowSnapshot {
  readonly targetEvent: StoredChatEvent;
  readonly windowEpochId: number;
  readonly cursorEventId: number;
  readonly summary: string | null;
  readonly probeCheckpoints: readonly number[];
  readonly probeTrigger?: HistoricalProbeTrigger;
}

export interface HistoricalBotIdentity {
  readonly botUserId: string;
  readonly botUsername?: string;
}

export interface HistoricalChatDirectory {
  readonly members: readonly ChatMemberEntry[];
  readonly profile?: ChatProfile;
}

const toStoredChatEvent = (row: typeof events.$inferSelect): StoredChatEvent => ({
  id: row.id,
  event: {
    chatId: row.chatId,
    receivedAtMs: row.receivedAtMs,
    timestampSec: row.timestampSec,
    utcOffsetMin: row.utcOffsetMin,
    payload: row.payload,
  },
});

const parseProbeReasonFlags = (
  decision: ProbeDecisionKind,
  reason: string | null,
): HistoricalProbeTrigger => {
  if (!reason) return { decision };
  const encourageEcho = decision === 'act' && reason.includes('group echo moment');
  const scueMatch = STICKER_CUE_RE.exec(reason);
  const scueScore = scueMatch ? Number(scueMatch[1]) : NaN;
  const isSpamOnly = reason.startsWith('Spam moderation needed (silent');
  const encourageSticker = decision === 'act'
    && !isSpamOnly
    && Number.isFinite(scueScore)
    && scueScore >= STICKER_CUE_THRESHOLD;
  return {
    decision,
    reason,
    ...(encourageSticker ? { encourageSticker: true } : {}),
    ...(encourageEcho ? { encourageEcho: true } : {}),
  };
};

/**
 * Reconstructs the exact active window epoch, compaction cursor/summary, frozen
 * probe checkpoints, and optional probe trigger flags immediately at `targetEventId`.
 */
export const loadHistoricalWindowSnapshot = (
  db: DB,
  chatId: string,
  targetEventId: number,
): HistoricalWindowSnapshot => {
  const targetRow = db.select().from(events)
    .where(and(eq(events.chatId, chatId), eq(events.id, targetEventId)))
    .limit(1)
    .get();
  if (!targetRow)
    throw new Error(`Event #${targetEventId} was not found in chat "${chatId}".`);
  const targetEvent = toStoredChatEvent(targetRow);

  // Match the exact Probe log at `targetEventId` first (allowing up to 120s debounce/processing lag),
  // falling back to the nearest earlier Probe log to pinpoint the active `windowEpochId`.
  const exactProbe = db.select().from(probeLogs)
    .where(and(
      eq(probeLogs.chatId, chatId),
      eq(probeLogs.fedUpToEventId, targetEventId),
      lte(probeLogs.requestedAtMs, targetRow.receivedAtMs + 120_000),
    ))
    .orderBy(desc(probeLogs.id))
    .limit(1)
    .get();

  const nearestProbe = exactProbe ?? db.select().from(probeLogs)
    .where(and(
      eq(probeLogs.chatId, chatId),
      lte(probeLogs.fedUpToEventId, targetEventId),
      lte(probeLogs.requestedAtMs, targetRow.receivedAtMs + 120_000),
    ))
    .orderBy(desc(probeLogs.id))
    .limit(1)
    .get();

  // Strictly bound `createdAt` so later compactions whose kept tail overlaps `targetEventId`
  // are never mistaken for the window that was active when `targetEventId` occurred.
  const priorCompaction = db.select().from(compactions)
    .where(and(
      eq(compactions.chatId, chatId),
      lte(compactions.newCursorEventId, targetEventId),
      lte(compactions.createdAt, targetRow.receivedAtMs + 60_000),
    ))
    .orderBy(desc(compactions.id))
    .limit(1)
    .get();

  let windowEpochId = 1;
  let cursorEventId = 0;
  let summary: string | null = null;

  if (nearestProbe) {
    windowEpochId = nearestProbe.windowEpochId;
    const epochCompaction = db.select().from(compactions)
      .where(and(
        eq(compactions.chatId, chatId),
        eq(compactions.windowEpochId, windowEpochId),
        lte(compactions.newCursorEventId, targetEventId),
      ))
      .orderBy(desc(compactions.id))
      .limit(1)
      .get();
    if (epochCompaction) {
      cursorEventId = epochCompaction.newCursorEventId;
      summary = epochCompaction.summary;
    } else {
      const currentWin = db.select().from(chatWindows)
        .where(eq(chatWindows.chatId, chatId))
        .limit(1)
        .get();
      if (currentWin?.windowEpochId === windowEpochId && currentWin.cursorEventId <= targetEventId) {
        cursorEventId = currentWin.cursorEventId;
        summary = currentWin.summary;
      } else if (priorCompaction && priorCompaction.windowEpochId <= windowEpochId) {
        // An epoch without a compaction row after an earlier compaction indicates a `/clear`;
        // approximate its start from the earliest Probe log in that epoch when available.
        const firstProbeInEpoch = db.select({ minFed: sql<number | null>`min(${probeLogs.fedUpToEventId})` })
          .from(probeLogs)
          .where(and(eq(probeLogs.chatId, chatId), eq(probeLogs.windowEpochId, windowEpochId)))
          .get();
        cursorEventId = firstProbeInEpoch?.minFed && firstProbeInEpoch.minFed <= targetEventId
          ? firstProbeInEpoch.minFed
          : priorCompaction.newCursorEventId;
        summary = null;
      }
    }
  } else if (priorCompaction) {
    windowEpochId = priorCompaction.windowEpochId;
    cursorEventId = priorCompaction.newCursorEventId;
    summary = priorCompaction.summary;
  }

  const checkpointRows = db.selectDistinct({ fedUpToEventId: probeLogs.fedUpToEventId })
    .from(probeLogs)
    .where(and(
      eq(probeLogs.chatId, chatId),
      eq(probeLogs.windowEpochId, windowEpochId),
      lt(probeLogs.fedUpToEventId, targetEventId),
    ))
    .orderBy(asc(probeLogs.fedUpToEventId))
    .all();

  const probeCheckpoints = checkpointRows
    .map(r => r.fedUpToEventId)
    .filter(id => id >= cursorEventId && id > 0);

  const probeTrigger = exactProbe
    ? parseProbeReasonFlags(exactProbe.decision, exactProbe.reason)
    : undefined;

  return {
    targetEvent,
    windowEpochId,
    cursorEventId,
    summary,
    probeCheckpoints,
    ...(probeTrigger ? { probeTrigger } : {}),
  };
};

export const loadEventsInRange = (
  db: DB,
  chatId: string,
  fromEventId: number,
  maxEventId: number,
): StoredChatEvent[] => {
  if (fromEventId > maxEventId) return [];
  const cond = fromEventId > 0
    ? and(eq(events.chatId, chatId), gte(events.id, fromEventId), lte(events.id, maxEventId))
    : and(eq(events.chatId, chatId), lte(events.id, maxEventId));
  return db.select().from(events)
    .where(cond)
    .orderBy(asc(events.id))
    .all()
    .map(toStoredChatEvent);
};

export const loadHistoricalMessageSnapshot = (
  db: DB,
  chatId: string,
  messageId: string,
  maxEventId: number,
): MessageSnapshot | undefined => {
  const row = db.select({ payload: events.payload })
    .from(events)
    .where(and(
      eq(events.chatId, chatId),
      eq(events.messageId, messageId),
      inArray(events.type, ['message', 'edit']),
      lte(events.id, maxEventId),
    ))
    .orderBy(desc(events.id))
    .limit(1)
    .get();
  if (!row) return undefined;
  const payload = row.payload as ChatMessagePayload | ChatEditPayload;
  let sender = payload.sender;
  if (!sender && payload.type === 'edit') {
    const orig = db.select({ payload: events.payload })
      .from(events)
      .where(and(
        eq(events.chatId, chatId),
        eq(events.messageId, messageId),
        eq(events.type, 'message'),
        lte(events.id, maxEventId),
      ))
      .orderBy(asc(events.id))
      .limit(1)
      .get();
    if (orig?.payload.type === 'message') sender = orig.payload.sender;
  }
  return {
    ...(sender ? { sender } : {}),
    content: payload.content,
    plainText: payload.plainText,
  };
};

export const loadHistoricalMessageAttachments = (
  db: DB,
  chatId: string,
  messageId: string,
  maxEventId: number,
): ChatAttachment[] | undefined => {
  const row = db.select({ payload: events.payload })
    .from(events)
    .where(and(
      eq(events.chatId, chatId),
      eq(events.messageId, messageId),
      inArray(events.type, ['message', 'edit']),
      lte(events.id, maxEventId),
    ))
    .orderBy(desc(events.id))
    .limit(1)
    .get();
  if (!row) return undefined;
  const payload = row.payload as ChatMessagePayload | ChatEditPayload;
  return payload.attachments;
};

export const loadHistoricalMessageLinkPreviews = (
  db: DB,
  chatId: string,
  messageId: string,
  maxEventId: number,
): ChatLinkPreview[] | undefined => {
  const rows = db.select({ payload: events.payload })
    .from(events)
    .where(and(
      eq(events.chatId, chatId),
      eq(events.messageId, messageId),
      inArray(events.type, ['message', 'edit', 'message_enrich']),
      lte(events.id, maxEventId),
    ))
    .orderBy(asc(events.id))
    .all();
  if (rows.length === 0) return undefined;

  let previews: ChatLinkPreview[] = [];
  for (const row of rows) {
    const p = row.payload;
    if (p.type === 'message' || p.type === 'edit') {
      previews = p.linkPreviews ? p.linkPreviews.map(lp => ({ ...lp })) : [];
    } else if (p.type === 'message_enrich' && p.linkPreviews) {
      previews = mergeLinkPreviews(previews, p.linkPreviews).previews;
    }
  }
  return previews;
};

export const historicalMessageExists = (
  db: DB,
  chatId: string,
  messageId: string,
  maxEventId: number,
): boolean =>
  db.select({ id: events.id })
    .from(events)
    .where(and(
      eq(events.chatId, chatId),
      eq(events.messageId, messageId),
      inArray(events.type, ['message', 'edit']),
      lte(events.id, maxEventId),
    ))
    .limit(1)
    .get() != null;

export const loadHistoricalTopNumericMessageId = (
  db: DB,
  chatId: string,
  maxEventId: number,
): number => {
  const row = db.select({ top: sql<number | null>`max(CAST(${events.messageId} AS INTEGER))` })
    .from(events)
    .where(and(
      eq(events.chatId, chatId),
      lte(events.id, maxEventId),
    ))
    .get();
  return row?.top ?? 10_000;
};

export const loadHistoricalChatMemory = (
  db: DB,
  chatId: string,
  maxEventId: number,
): string => {
  const row = db.select({ content: chatMemoryRevisions.content })
    .from(chatMemoryRevisions)
    .where(and(
      eq(chatMemoryRevisions.chatId, chatId),
      lte(chatMemoryRevisions.afterEventId, maxEventId),
    ))
    .orderBy(desc(chatMemoryRevisions.id))
    .limit(1)
    .get();
  return row?.content ?? '';
};

export const loadHistoricalUserMemory = (
  db: DB,
  userId: string,
  maxCreatedAtMs: number,
): string => {
  const row = db.select({ content: userMemoryRevisions.content })
    .from(userMemoryRevisions)
    .where(and(
      eq(userMemoryRevisions.userId, userId),
      lte(userMemoryRevisions.createdAt, maxCreatedAtMs),
    ))
    .orderBy(desc(userMemoryRevisions.id))
    .limit(1)
    .get();
  return row?.content ?? '';
};

export const loadHistoricalBotIdentity = (
  db: DB,
  chatId: string,
  maxEventId: number,
): HistoricalBotIdentity | null => {
  const tryLoad = (filterChat: boolean): HistoricalBotIdentity | null => {
    const cond = filterChat
      ? and(eq(events.chatId, chatId), eq(events.isSelfSent, true), lte(events.id, maxEventId))
      : and(eq(events.isSelfSent, true), lte(events.id, maxEventId));
    const rows = db.select({ senderId: events.senderId, payload: events.payload })
      .from(events)
      .where(cond)
      .orderBy(desc(events.id))
      .limit(20)
      .all();
    for (const row of rows) {
      if (row.payload.type === 'message' && row.payload.sender?.id) {
        return {
          botUserId: row.payload.sender.id,
          ...(row.payload.sender.username ? { botUsername: row.payload.sender.username } : {}),
        };
      }
      if (row.senderId) return { botUserId: row.senderId };
    }
    return null;
  };

  return tryLoad(true) ?? tryLoad(false);
};

export const loadHistoricalCodemodeKv = (
  db: DB,
  chatId: string,
  scopeKey: string,
  maxUpdatedAtMs: number,
): Map<string, JsonValue> => {
  const rows = db.select({ key: codemodeStore.key, valueJson: codemodeStore.valueJson })
    .from(codemodeStore)
    .where(and(
      eq(codemodeStore.chatId, chatId),
      eq(codemodeStore.scopeKey, scopeKey),
      lte(codemodeStore.updatedAt, maxUpdatedAtMs),
    ))
    .all();
  const map = new Map<string, JsonValue>();
  for (const row of rows) {
    try {
      map.set(row.key, JSON.parse(row.valueJson) as JsonValue);
    } catch {
      // Skip malformed historical entry rather than breaking replay setup.
    }
  }
  return map;
};

const splitDisplayName = (displayName: string): { firstName: string; lastName?: string } => {
  const trimmed = displayName.trim();
  const space = trimmed.indexOf(' ');
  if (space <= 0) return { firstName: trimmed || 'Unknown' };
  const firstName = trimmed.slice(0, space);
  const lastName = trimmed.slice(space + 1).trim();
  return lastName.length > 0 ? { firstName, lastName } : { firstName };
};

const senderToMemberEntry = (user: ChatUser, lastSeenSec: number): ChatMemberEntry => {
  const { firstName, lastName } = splitDisplayName(user.displayName);
  return {
    userId: user.id,
    firstName,
    ...(lastName ? { lastName } : {}),
    ...(user.contactName ? { contactName: user.contactName } : {}),
    ...(user.username ? { username: user.username } : {}),
    role: user.role ?? 'member',
    ...(user.tag ? { tag: user.tag } : {}),
    isBot: user.isBot,
    ...(user.avatarPhotoId ? { avatarPhotoId: user.avatarPhotoId } : {}),
    lastSeen: { state: 'offline', wasOnlineSec: lastSeenSec },
  };
};

/**
 * Synthesizes an offline historical member directory and chat profile snapshot
 * from observed `events <= maxEventId` so `list_chat_members`, `get_user_profile`,
 * and `get_chat_info` return coherent point-in-time results without MTProto access.
 */
export const loadHistoricalChatDirectory = (
  db: DB,
  chatId: string,
  maxEventId: number,
  options?: { readonly scanLimit?: number },
): HistoricalChatDirectory => {
  const limit = options?.scanLimit ?? 3_000;
  const rows = db.select({
    timestampSec: events.timestampSec,
    payload: events.payload,
  })
    .from(events)
    .where(and(
      eq(events.chatId, chatId),
      inArray(events.type, ['message', 'edit', 'service']),
      lte(events.id, maxEventId),
    ))
    .orderBy(desc(events.id))
    .limit(limit)
    .all();

  const membersById = new Map<string, ChatMemberEntry>();
  const registerUser = (user: ChatUser | undefined, ts: number): void => {
    if (!user?.id || membersById.has(user.id)) return;
    membersById.set(user.id, senderToMemberEntry(user, ts));
  };

  for (const row of rows) {
    const p: ChatEventPayload = row.payload;
    if (p.type === 'message' || p.type === 'edit') {
      registerUser(p.sender, row.timestampSec);
    } else if (p.type === 'service') {
      registerUser(p.actor, row.timestampSec);
      if (p.action.action === 'members_joined') {
        for (const m of p.action.members) registerUser(m, row.timestampSec);
      } else {
        registerUser(p.action.member, row.timestampSec);
      }
    }
  }

  const profileRow = db.select({ payload: events.payload })
    .from(events)
    .where(and(
      eq(events.chatId, chatId),
      eq(events.type, 'chat_profile'),
      lte(events.id, maxEventId),
    ))
    .orderBy(desc(events.id))
    .limit(1)
    .get();
  const profile = profileRow?.payload.type === 'chat_profile' ? profileRow.payload.profile : undefined;

  return {
    members: [...membersById.values()],
    ...(profile ? { profile } : {}),
  };
};
