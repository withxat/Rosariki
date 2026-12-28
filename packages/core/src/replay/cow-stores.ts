import { createHash } from 'node:crypto';

import type {
  AgentSessionRecord,
  AgentSessionRole,
  AgentSessionStore,
  AgentStepLogInput,
  ChatEvent,
  ChatWindowRecord,
  CodemodeKvSnapshot,
  CodemodeKvStore,
  EventStore,
  GeneratedImageStore,
  MemoryStore,
  ProbeLogRecord,
  StoredChatEvent,
  StoredGeneratedImage,
  ToolOutputSlice,
  ToolOutputStore,
  WindowStickerPacksSnapshot,
} from '@cahciua/contracts';
import {
  createChatStores,
  historicalMessageExists,
  loadAvatar,
  loadCustomEmoji,
  loadEventsInRange,
  loadHistoricalChatMemory,
  loadHistoricalCodemodeKv,
  loadHistoricalMessageAttachments,
  loadHistoricalMessageLinkPreviews,
  loadHistoricalMessageSnapshot,
  loadHistoricalUserMemory,
  loadMediaBlob,
  queryChatDb,
} from '@cahciua/db';
import type { ChatStores, ChatWindowStore, DB, HistoricalWindowSnapshot, ProbeStore, SubagentStore } from '@cahciua/db';

import type { ReplayMemoryEditRecord } from './types';

const sliceUtf8ByBytes = (
  text: string,
  offsetChars: number,
  limitChars: number,
  maxBytes?: number,
): { readonly content: string; readonly nextOffset: number; readonly hasMore: boolean } => {
  const start = Math.max(0, Math.min(offsetChars, text.length));
  let end = Math.min(text.length, start + Math.max(1, limitChars));
  let slice = text.slice(start, end);
  if (maxBytes !== undefined && Buffer.byteLength(slice, 'utf8') > maxBytes) {
    let lo = 0;
    let hi = slice.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (Buffer.byteLength(slice.slice(0, mid), 'utf8') <= maxBytes) lo = mid;
      else hi = mid - 1;
    }
    end = start + Math.max(1, lo);
    slice = text.slice(start, end);
  }
  return { content: slice, nextOffset: end, hasMore: end < text.length };
};

const createMemoryAgentSessionStore = (
  chatId: string,
  role: AgentSessionRole,
  recordedSteps: AgentStepLogInput[],
): AgentSessionStore => {
  let nextSessionId = 1;
  let current: AgentSessionRecord | null = null;
  let chunks: string[] = [];

  return {
    load: () => (current ? { ...current } : null),
    replace: input => {
      const now = Date.now();
      current = {
        id: nextSessionId++,
        chatId,
        role,
        backendKind: input.backendKind,
        modelName: input.modelName,
        systemHash: input.systemHash,
        backendState: input.backendState ?? null,
        lastFedCursor: input.lastFedCursor ?? 0,
        lastInputTokens: input.lastInputTokens ?? 0,
        activeImageCount: input.activeImageCount ?? 0,
        stepCount: input.stepCount ?? 0,
        turnState: input.turnState ?? { status: 'idle' },
        createdAt: now,
        updatedAt: now,
      };
      chunks = [];
      return { ...current };
    },
    clear: () => {
      current = null;
      chunks = [];
    },
    update: (sessionId, patch) => {
      if (current?.id !== sessionId) return;
      current = {
        ...current,
        ...(patch.backendState !== undefined ? { backendState: patch.backendState } : {}),
        ...(patch.lastFedCursor !== undefined ? { lastFedCursor: patch.lastFedCursor } : {}),
        ...(patch.lastInputTokens !== undefined ? { lastInputTokens: patch.lastInputTokens } : {}),
        ...(patch.activeImageCount !== undefined ? { activeImageCount: patch.activeImageCount } : {}),
        ...(patch.stepCount !== undefined ? { stepCount: patch.stepCount } : {}),
        ...(patch.turnState !== undefined ? { turnState: patch.turnState } : {}),
        updatedAt: Date.now(),
      };
    },
    loadChunks: sessionId => (current?.id === sessionId ? [...chunks] : []),
    appendChunks: (sessionId, newChunks) => {
      if (current?.id !== sessionId) return;
      chunks.push(...newChunks);
    },
    recordStep: input => {
      recordedSteps.push(input);
    },
    inTransaction: fn => fn(),
  };
};

const createStubSubagentStore = (): SubagentStore => {
  const unsupported = (): never => {
    throw new Error('SubagentStore persistence is disabled in replay mode.');
  };
  return {
    create: unsupported,
    update: unsupported,
    loadLive: () => null,
    loadById: unsupported,
    loadAllLive: () => [],
    retireByIds: () => undefined,
    retireAllLive: () => [],
    appendEvent: unsupported,
    loadEventsFromId: () => [],
  };
};

export interface ReplayStoresHandle {
  readonly stores: ChatStores;
  readonly recordedSteps: readonly AgentStepLogInput[];
  readonly recordedMemoryEdits: readonly ReplayMemoryEditRecord[];
  readonly recordedProbeLogs: readonly Omit<ProbeLogRecord, 'chatId'>[];
  readonly appendEvent: (event: Omit<ChatEvent, 'chatId'>) => { id: number; deduplicatedEcho: boolean };
}

/**
 * Copy-on-write `ChatStores` overlay backed by a strictly read-only base SQLite
 * database clamped to `snapshot.targetEvent.id`. Every write during replay stays
 * exclusively in memory so the historical database is never mutated.
 */
export const createReplayStores = (
  db: DB,
  chatId: string,
  snapshot: HistoricalWindowSnapshot,
): ReplayStoresHandle => {
  const maxEventId = snapshot.targetEvent.id;
  const targetReceivedAtMs = snapshot.targetEvent.event.receivedAtMs;

  // Read-only base handles strictly used for read lookups (`lookupUserRevision`,
  // `loadChatBeforeEventId`, `loadChatProfileBeforeEventId`, `generatedImages.load`, `toolOutputs.readSlice`).
  const baseStores = createChatStores(db, chatId);

  const overlayEvents: StoredChatEvent[] = [];
  let nextOverlayEventId = maxEventId + 1;

  const appendEvent = (event: Omit<ChatEvent, 'chatId'>): { id: number; deduplicatedEcho: boolean } => {
    const id = nextOverlayEventId++;
    overlayEvents.push({
      id,
      event: { ...event, chatId },
    });
    return { id, deduplicatedEcho: false };
  };

  const findOverlayMessageSnapshot = (messageId: string, beforeEventId?: number) => {
    for (let i = overlayEvents.length - 1; i >= 0; i--) {
      const entry = overlayEvents[i]!;
      if (beforeEventId !== undefined && entry.id >= beforeEventId) continue;
      const p = entry.event.payload;
      if ((p.type === 'message' || p.type === 'edit') && p.messageId === messageId) {
        let sender = p.sender;
        if (!sender && p.type === 'edit') {
          const orig = overlayEvents.find(
            e => (beforeEventId === undefined || e.id < beforeEventId)
              && e.event.payload.type === 'message'
              && e.event.payload.messageId === messageId,
          );
          if (orig?.event.payload.type === 'message') sender = orig.event.payload.sender;
        }
        return {
          ...(sender ? { sender } : {}),
          content: p.content,
          plainText: p.plainText,
        };
      }
    }
    return undefined;
  };

  const eventStore: EventStore = {
    loadEventsFromId: (fromEventId = 0) => {
      const base = loadEventsInRange(db, chatId, fromEventId, maxEventId);
      const extra = overlayEvents.filter(e => e.id >= fromEventId);
      return extra.length > 0 ? [...base, ...extra] : base;
    },
    loadLatestEventId: () => overlayEvents.at(-1)?.id ?? maxEventId,
    querySql: (sqlText, options) => {
      const effectiveMax = options?.maxEventId !== undefined
        ? Math.min(options.maxEventId, maxEventId)
        : maxEventId;
      return queryChatDb(db, chatId, sqlText, {
        ...options,
        maxEventId: effectiveMax,
      });
    },
    persistEvent: appendEvent,
    loadMessageSnapshot: (messageId, beforeEventId) => {
      const fromOverlay = findOverlayMessageSnapshot(messageId, beforeEventId);
      if (fromOverlay) return fromOverlay;
      const effectiveMax = beforeEventId !== undefined
        ? Math.min(maxEventId, beforeEventId - 1)
        : maxEventId;
      return loadHistoricalMessageSnapshot(db, chatId, messageId, effectiveMax);
    },
    loadMessageAttachments: messageId => {
      for (let i = overlayEvents.length - 1; i >= 0; i--) {
        const p = overlayEvents[i]!.event.payload;
        if ((p.type === 'message' || p.type === 'edit') && p.messageId === messageId)
          return p.attachments;
      }
      return loadHistoricalMessageAttachments(db, chatId, messageId, maxEventId);
    },
    loadMessageLinkPreviews: (messageId, beforeEventId) => {
      const effectiveMax = beforeEventId !== undefined
        ? Math.min(maxEventId, beforeEventId - 1)
        : maxEventId;
      const base = loadHistoricalMessageLinkPreviews(db, chatId, messageId, effectiveMax);
      for (let i = overlayEvents.length - 1; i >= 0; i--) {
        const entry = overlayEvents[i]!;
        if (beforeEventId !== undefined && entry.id >= beforeEventId) continue;
        const p = entry.event.payload;
        if ((p.type === 'message' || p.type === 'edit') && p.messageId === messageId)
          return p.linkPreviews ? p.linkPreviews.map(lp => ({ ...lp })) : [];
      }
      return base;
    },
    messageExists: messageId => {
      for (const entry of overlayEvents) {
        const p = entry.event.payload;
        if ((p.type === 'message' || p.type === 'edit') && p.messageId === messageId) return true;
      }
      return historicalMessageExists(db, chatId, messageId, maxEventId);
    },
    loadChatProfileBeforeEventId: beforeEventId => {
      for (let i = overlayEvents.length - 1; i >= 0; i--) {
        const entry = overlayEvents[i]!;
        if (entry.id >= beforeEventId) continue;
        if (entry.event.payload.type === 'chat_profile') return entry.event.payload.profile;
      }
      return baseStores.events.loadChatProfileBeforeEventId(Math.min(beforeEventId, maxEventId + 1));
    },
  };

  let windowRecord: ChatWindowRecord = {
    chatId,
    windowEpochId: snapshot.windowEpochId,
    cursorEventId: snapshot.cursorEventId,
    summary: snapshot.summary,
    lastProcessedEventId: Math.max(0, maxEventId - 1),
    stickerPacksSnapshot: null,
    offline: false,
    updatedAt: targetReceivedAtMs,
  };

  const windowStore: ChatWindowStore = {
    load: () => ({ ...windowRecord }),
    advanceLastProcessedEventId: eventId => {
      if (eventId > windowRecord.lastProcessedEventId) {
        windowRecord = { ...windowRecord, lastProcessedEventId: eventId, updatedAt: Date.now() };
      }
    },
    advanceWindow: ({ cursorEventId, summary }) => {
      windowRecord = {
        ...windowRecord,
        windowEpochId: windowRecord.windowEpochId + 1,
        cursorEventId,
        summary,
        stickerPacksSnapshot: null,
        updatedAt: Date.now(),
      };
      return { ...windowRecord };
    },
    clearWindow: nextCursorEventId => {
      windowRecord = {
        ...windowRecord,
        windowEpochId: windowRecord.windowEpochId + 1,
        cursorEventId: nextCursorEventId,
        summary: null,
        lastProcessedEventId: Math.max(windowRecord.lastProcessedEventId, Math.max(0, nextCursorEventId - 1)),
        stickerPacksSnapshot: null,
        updatedAt: Date.now(),
      };
      return { ...windowRecord };
    },
    ensureStickerPacksSnapshot: (build: () => WindowStickerPacksSnapshot) => {
      if (windowRecord.stickerPacksSnapshot !== null) return windowRecord.stickerPacksSnapshot;
      const built = build();
      windowRecord = { ...windowRecord, stickerPacksSnapshot: built, updatedAt: Date.now() };
      return built;
    },
    setOffline: () => {
      windowRecord = { ...windowRecord, offline: true, updatedAt: Date.now() };
    },
    setOnline: skipUpToEventId => {
      windowRecord = {
        ...windowRecord,
        offline: false,
        lastProcessedEventId: Math.max(windowRecord.lastProcessedEventId, skipUpToEventId),
        updatedAt: Date.now(),
      };
    },
  };

  const recordedProbeLogs: Omit<ProbeLogRecord, 'chatId'>[] = [];
  const probeStore: ProbeStore = {
    persistLog: record => { recordedProbeLogs.push(record); },
    loadCheckpoints: epoch => (epoch === snapshot.windowEpochId ? [...snapshot.probeCheckpoints] : []),
  };

  // In-memory tool outputs starting at high synthetic IDs to avoid colliding with historical rows.
  let nextToolOutputId = 1_000_000;
  const toolOutputsOverlay = new Map<number, { toolName: string; content: string; byteLength: number }>();
  const toolOutputStore: ToolOutputStore = {
    save: (toolName, content) => {
      const id = nextToolOutputId++;
      const byteLength = Buffer.byteLength(content, 'utf8');
      toolOutputsOverlay.set(id, { toolName, content, byteLength });
      return { id, byteLength };
    },
    readSlice: (id, offsetChars, limitChars, maxBytes): ToolOutputSlice | null => {
      const local = toolOutputsOverlay.get(id);
      if (local) {
        const sliced = sliceUtf8ByBytes(local.content, offsetChars, limitChars, maxBytes);
        return {
          id,
          toolName: local.toolName,
          content: sliced.content,
          totalChars: local.content.length,
          byteLength: local.byteLength,
          offset: Math.max(0, Math.min(offsetChars, local.content.length)),
          nextOffset: sliced.nextOffset,
          hasMore: sliced.hasMore,
        };
      }
      return baseStores.toolOutputs.readSlice(id, offsetChars, limitChars, maxBytes);
    },
  };

  let nextGeneratedImageId = 1_000_000;
  const generatedImagesOverlay = new Map<number, StoredGeneratedImage>();
  const generatedImagesStore: GeneratedImageStore = {
    save: input => {
      const id = nextGeneratedImageId++;
      const byteLength = input.data.byteLength;
      generatedImagesOverlay.set(id, {
        id,
        model: input.model,
        mimeType: input.mimeType,
        width: input.width,
        height: input.height,
        hasAlpha: input.hasAlpha,
        data: input.data,
        byteLength,
        createdAt: Date.now(),
      });
      return { id, byteLength };
    },
    load: id => generatedImagesOverlay.get(id) ?? baseStores.generatedImages.load(id),
  };

  const userMemoryOverlay = new Map<string, string>();
  const userRevisionOverlay = new Map<number, string>();
  let nextRevisionId = 1_000_000_000;
  let chatMemoryOverlay: string | undefined;
  const recordedMemoryEdits: ReplayMemoryEditRecord[] = [];

  const memoryStore: MemoryStore = {
    readUser: userId =>
      userMemoryOverlay.get(userId) ?? loadHistoricalUserMemory(db, userId, targetReceivedAtMs),
    saveUser: (userId, content) => {
      const prev = userMemoryOverlay.get(userId) ?? loadHistoricalUserMemory(db, userId, targetReceivedAtMs);
      const changed = prev !== content;
      const revisionId = nextRevisionId++;
      if (changed) {
        userMemoryOverlay.set(userId, content);
        userRevisionOverlay.set(revisionId, content);
      }
      recordedMemoryEdits.push({ scope: 'user', userId, content, changed, timestampMs: Date.now() });
      return { revisionId, changed };
    },
    lookupUserRevision: revisionId =>
      userRevisionOverlay.get(revisionId) ?? baseStores.memories.lookupUserRevision(revisionId),
    readChat: () => chatMemoryOverlay ?? loadHistoricalChatMemory(db, chatId, maxEventId),
    saveChat: content => {
      const prev = chatMemoryOverlay ?? loadHistoricalChatMemory(db, chatId, maxEventId);
      const changed = prev !== content;
      const revisionId = nextRevisionId++;
      if (changed) chatMemoryOverlay = content;
      recordedMemoryEdits.push({ scope: 'chat', content, changed, timestampMs: Date.now() });
      return { revisionId, changed };
    },
    loadChatBeforeEventId: beforeEventId =>
      baseStores.memories.loadChatBeforeEventId(Math.min(beforeEventId, maxEventId + 1)),
  };

  const recordedSteps: AgentStepLogInput[] = [];
  const sessions = new Map<AgentSessionRole, AgentSessionStore>();
  const getSessionStore = (role: AgentSessionRole = 'primary'): AgentSessionStore => {
    let existing = sessions.get(role);
    if (!existing) {
      existing = createMemoryAgentSessionStore(chatId, role, recordedSteps);
      sessions.set(role, existing);
    }
    return existing;
  };

  const codemodeStores = new Map<string, CodemodeKvStore>();
  const getCodemodeStore = (scopeKey: string): CodemodeKvStore => {
    let existing = codemodeStores.get(scopeKey);
    if (!existing) {
      const data = loadHistoricalCodemodeKv(db, chatId, scopeKey, targetReceivedAtMs);
      existing = {
        openSnapshot: (): CodemodeKvSnapshot => {
          const snap = new Map(data);
          return {
            get: key => snap.get(key),
            close: () => { snap.clear(); },
          };
        },
        commit: writes => {
          for (const [key, value] of writes) data.set(key, value);
        },
        clear: () => { data.clear(); },
      };
      codemodeStores.set(scopeKey, existing);
    }
    return existing;
  };

  const mediaBlobOverlay = new Map<string, Buffer>();
  const lookupMediaBlob = (hash: string): Buffer | null =>
    mediaBlobOverlay.get(hash) ?? loadMediaBlob(db, hash);
  const persistMediaBlob = (dataWebp: Buffer): string => {
    const hash = createHash('sha256').update(dataWebp).digest('hex');
    mediaBlobOverlay.set(hash, dataWebp);
    return hash;
  };

  const stores: ChatStores = {
    events: eventStore,
    window: windowStore,
    probe: probeStore,
    subagents: createStubSubagentStore(),
    toolOutputs: toolOutputStore,
    generatedImages: generatedImagesStore,
    memories: memoryStore,
    session: getSessionStore,
    codemodeStore: getCodemodeStore,
    lookupAvatar: photoId => loadAvatar(db, photoId),
    lookupCustomEmoji: customEmojiId => loadCustomEmoji(db, customEmojiId),
    lookupMediaBlob,
    persistMediaBlob,
    inTransaction: fn => fn(),
  };

  return {
    stores,
    recordedSteps,
    recordedMemoryEdits,
    recordedProbeLogs,
    appendEvent,
  };
};
