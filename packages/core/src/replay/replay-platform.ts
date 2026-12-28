import type {
  AgentCollabControl,
  ChatAttachment,
  ChatEvent,
  ChatInfoDetail,
  ChatMemberEntry,
  ChatPlatform,
  EventStore,
  ImageGenControl,
  ImageGenModelInfo,
  ListedAgentEntry,
  MediaBlobLookup,
  SendMessageAttachment,
  SendStickerTarget,
  StickerPackControl,
  StickerPackListPage,
  StickerPackSummaryEntry,
  SubagentBackendInfo,
  UserProfileDetail,
  WindowStickerPacksSnapshot,
} from '@cahciua/contracts';
import {
  createStickerPackStore,
  loadAvatar,
  loadCustomEmoji,
  loadHistoricalChatDirectory,
  loadHistoricalTopNumericMessageId,
  toStickerPackSummaryEntry,
} from '@cahciua/db';
import type { DB, StoredStickerPack } from '@cahciua/db';

import type { StickerPackService } from '../sticker-packs';
import type {
  ReplayAgentMessageRecord,
  ReplayGeneratedImageRecord,
  ReplayOutboundAction,
  ReplaySpawnedAgentRecord,
} from './types';

// Minimal valid 1x1 transparent RGBA PNG so downstream `inspectImageWithAlpha`
// and `prepareTelegramStickerWebp` succeed cleanly when replay sends a generated image.
const SYNTHETIC_1X1_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const isAnimatedAttachment = (att: ChatAttachment): boolean =>
  att.type === 'animation'
  || (att.type === 'sticker' && (
    att.mimeType === 'application/x-tgsticker'
    || att.mimeType === 'video/webm'
    || Boolean(att.frameTimestamps && att.frameTimestamps.length > 1)
  ));

const normalizeUsername = (raw: string): string => raw.replace(/^@+/, '').toLowerCase();

const memberDisplayName = (m: ChatMemberEntry): string =>
  m.lastName ? `${m.firstName} ${m.lastName}` : m.firstName;

const describeStickerRef = (sticker: SendStickerTarget): string => {
  switch (sticker.kind) {
  case 'pack':
    return `sticker:${sticker.packId}:${sticker.sticker.index}`;
  case 'message':
    return `${sticker.sourceMessageId}:${sticker.attachmentIndex ?? 0}`;
  case 'upload':
    return `upload:${sticker.width}x${sticker.height}`;
  }
};

export interface ReplayPlatformParams {
  readonly db: DB;
  readonly chatId: string;
  readonly maxEventId: number;
  readonly botUserId: string;
  readonly botUsername?: string;
  readonly eventStore: EventStore;
  readonly lookupMediaBlob: MediaBlobLookup;
  readonly clock: () => { readonly nowMs: number; readonly utcOffsetMin: number };
  readonly appendEvent: (event: Omit<ChatEvent, 'chatId'>) => { id: number; deduplicatedEcho: boolean };
}

export interface ReplayPlatformHandle {
  readonly platform: ChatPlatform;
  readonly outboundActions: readonly ReplayOutboundAction[];
  readonly groupStickerPackId?: string;
}

/**
 * Stateful offline `ChatPlatform` for historical replay: serves directory and
 * cached media lookups from `db <= maxEventId`, and captures all outbound writes
 * in memory while mirroring synthetic self-sent events into the COW `EventStore`.
 */
export const createReplayPlatform = (params: ReplayPlatformParams): ReplayPlatformHandle => {
  const { db, chatId, maxEventId, botUserId, botUsername, eventStore, lookupMediaBlob, clock, appendEvent } = params;
  const directory = loadHistoricalChatDirectory(db, chatId, maxEventId);
  const outboundActions: ReplayOutboundAction[] = [];
  const ownSentMessageIds = new Set<string>();
  let nextMessageId = loadHistoricalTopNumericMessageId(db, chatId, maxEventId);

  const botSender = {
    id: botUserId,
    displayName: botUsername ?? 'Cahciua',
    ...(botUsername ? { username: botUsername } : {}),
    isBot: true,
  };

  const makeEventTimestamp = () => {
    const { nowMs, utcOffsetMin } = clock();
    return { receivedAtMs: nowMs, timestampSec: Math.floor(nowMs / 1000), utcOffsetMin };
  };

  const mapSentAttachments = (attachments?: SendMessageAttachment[]): ChatAttachment[] => {
    if (!attachments || attachments.length === 0) return [];
    return attachments.map(att => ({
      type: att.type === 'video_note' ? 'video' : att.type,
      ...(att.fileName ? { fileName: att.fileName } : {}),
    }));
  };

  const isOwnMessage = (messageId: string): boolean => {
    if (ownSentMessageIds.has(messageId)) return true;
    const snap = eventStore.loadMessageSnapshot(messageId);
    return snap?.sender?.id === botUserId;
  };

  const platform: ChatPlatform = {
    channelName: 'telegram',
    botUserId,
    ...(botUsername ? { botUsername } : {}),
    start: async () => undefined,
    stop: async () => undefined,

    sendMessage: async (_chatId, text, replyToMessageId, attachments) => {
      const messageId = String(++nextMessageId);
      const ts = makeEventTimestamp();
      ownSentMessageIds.add(messageId);

      outboundActions.push({
        kind: 'send_message',
        messageId,
        text,
        ...(replyToMessageId ? { replyToMessageId } : {}),
        ...(attachments && attachments.length > 0
          ? {
              attachments: attachments.map(a => ({
                type: a.type,
                ...(a.fileName ? { fileName: a.fileName } : {}),
                ...(a.path ? { path: a.path } : {}),
                ...(a.buffer ? { byteLength: a.buffer.byteLength } : {}),
              })),
            }
          : {}),
        timestampMs: Date.now(),
      });

      appendEvent({
        ...ts,
        payload: {
          type: 'message',
          messageId,
          sender: botSender,
          content: text.length > 0 ? [{ type: 'text', text }] : [],
          plainText: text,
          attachments: mapSentAttachments(attachments),
          ...(replyToMessageId ? { replyToMessageId } : {}),
          isSelfSent: true,
        },
      });

      return { messageId, date: ts.timestampSec };
    },

    sendSticker: async (_chatId, sticker, replyToMessageId, caption) => {
      const messageId = String(++nextMessageId);
      const ts = makeEventTimestamp();
      ownSentMessageIds.add(messageId);

      outboundActions.push({
        kind: 'send_sticker',
        messageId,
        stickerKind: sticker.kind,
        sourceRef: describeStickerRef(sticker),
        ...(replyToMessageId ? { replyToMessageId } : {}),
        ...(caption ? { caption } : {}),
        timestampMs: Date.now(),
      });

      const attachment: ChatAttachment = sticker.kind === 'message'
        ? sticker.attachment
        : sticker.kind === 'pack'
          ? {
              type: 'sticker',
              ...(sticker.sticker.emoji ? { emoji: sticker.sticker.emoji } : {}),
              stickerSetName: sticker.title,
              stickerSetShortName: sticker.packId,
              ...(sticker.sticker.width ? { width: sticker.sticker.width } : {}),
              ...(sticker.sticker.height ? { height: sticker.sticker.height } : {}),
            }
          : {
              type: 'sticker',
              width: sticker.width,
              height: sticker.height,
            };

      appendEvent({
        ...ts,
        payload: {
          type: 'message',
          messageId,
          sender: botSender,
          content: caption ? [{ type: 'text', text: caption }] : [],
          plainText: caption ?? '',
          attachments: [attachment],
          ...(replyToMessageId ? { replyToMessageId } : {}),
          isSelfSent: true,
        },
      });

      return { messageId, date: ts.timestampSec };
    },

    forwardMessages: async (_chatId, messageIds, options) => {
      const ts = makeEventTimestamp();
      const dropAuthor = Boolean(options?.dropAuthor);
      const forwarded: { messageId: string; date: number }[] = [];

      for (const sourceId of messageIds) {
        const snap = eventStore.loadMessageSnapshot(sourceId);
        if (!snap) {
          return {
            status: 'rejected',
            reason: 'unknown_message',
            message: `Unknown message_id "${sourceId}" in this chat.`,
          };
        }
        const newId = String(++nextMessageId);
        ownSentMessageIds.add(newId);
        forwarded.push({ messageId: newId, date: ts.timestampSec });

        const attachments = eventStore.loadMessageAttachments(sourceId) ?? [];
        appendEvent({
          ...ts,
          payload: {
            type: 'message',
            messageId: newId,
            sender: botSender,
            content: snap.content,
            plainText: snap.plainText,
            attachments,
            ...(!dropAuthor && snap.sender
              ? { forwardInfo: { sender: snap.sender, senderName: snap.sender.displayName, fromUserId: snap.sender.id } }
              : {}),
            isSelfSent: true,
          },
        });
      }

      outboundActions.push({
        kind: 'forward_messages',
        sourceMessageIds: [...messageIds],
        forwardedMessageIds: forwarded.map(f => f.messageId),
        dropAuthor,
        timestampMs: Date.now(),
      });

      return { status: 'forwarded', messages: forwarded };
    },

    editOwnMessage: async (_chatId, messageId, text) => {
      if (!eventStore.messageExists(messageId)) {
        return {
          status: 'rejected',
          reason: 'unknown_message',
          message: `Unknown message_id "${messageId}".`,
        };
      }
      if (!isOwnMessage(messageId)) {
        return {
          status: 'rejected',
          reason: 'not_own_message',
          message: `Message "${messageId}" was not sent by the bot.`,
        };
      }
      const ts = makeEventTimestamp();
      outboundActions.push({
        kind: 'edit_own_message',
        messageId,
        text,
        timestampMs: Date.now(),
      });
      appendEvent({
        ...ts,
        payload: {
          type: 'edit',
          messageId,
          sender: botSender,
          content: [{ type: 'text', text }],
          plainText: text,
          attachments: eventStore.loadMessageAttachments(messageId) ?? [],
        },
      });
      return { status: 'edited', messageId, editedAtSec: ts.timestampSec };
    },

    deleteOwnMessage: async (_chatId, messageId) => {
      if (!eventStore.messageExists(messageId)) {
        return {
          status: 'rejected',
          reason: 'unknown_message',
          message: `Unknown message_id "${messageId}".`,
        };
      }
      if (!isOwnMessage(messageId)) {
        return {
          status: 'rejected',
          reason: 'not_own_message',
          message: `Message "${messageId}" was not sent by the bot.`,
        };
      }
      const ts = makeEventTimestamp();
      outboundActions.push({
        kind: 'delete_own_message',
        messageId,
        timestampMs: Date.now(),
      });
      appendEvent({
        ...ts,
        payload: {
          type: 'delete',
          messageIds: [messageId],
        },
      });
      return { status: 'deleted', messageId };
    },

    setMessageReaction: async (_chatId, messageId, emoji) => {
      outboundActions.push({
        kind: 'react',
        messageId,
        emoji: emoji ?? null,
        timestampMs: Date.now(),
      });
    },

    sendTypingAction: async () => undefined,
    setTypingPolling: () => undefined,

    downloadMessageMedia: async (_chatId, messageId, attachmentIndex = 0) => {
      const att = eventStore.loadMessageAttachments(messageId)?.[attachmentIndex];
      if (!att?.thumbnailHash) return undefined;
      // Animated attachments only store a pre-stitched WebP frame strip in `media_blobs`,
      // not the original GIF/TGS/WebM stream expected by `extractFrames`.
      if (isAnimatedAttachment(att)) return undefined;
      return lookupMediaBlob(att.thumbnailHash) ?? undefined;
    },

    downloadWebPagePhoto: async (_chatId, messageId) => {
      const previews = eventStore.loadMessageLinkPreviews(messageId);
      const hash = previews?.find(p => p.image?.thumbnailHash)?.image?.thumbnailHash;
      return hash ? (lookupMediaBlob(hash) ?? undefined) : undefined;
    },

    downloadUserAvatar: async (_userId, photoId) => {
      const avatar = loadAvatar(db, photoId);
      return avatar ? Buffer.from(avatar.thumbnailWebp, 'base64') : undefined;
    },

    downloadChatAvatar: async (_chatId, photoId) => {
      const avatar = loadAvatar(db, photoId);
      return avatar ? Buffer.from(avatar.thumbnailWebp, 'base64') : undefined;
    },

    getCustomEmojiInfo: async customEmojiIds => {
      const items = [];
      for (const id of customEmojiIds) {
        const cached = loadCustomEmoji(db, id);
        if (cached?.status !== 'ready') continue;
        const buf = Buffer.from(cached.thumbnailWebp, 'base64');
        items.push({
          customEmojiId: id,
          format: 'static' as const,
          download: async () => buf,
        });
      }
      return items;
    },

    banSpammer: async (_chatId, messageId) => {
      const snap = eventStore.loadMessageSnapshot(messageId);
      const userId = snap?.sender?.id ?? 'unknown';
      outboundActions.push({
        kind: 'ban_spammer',
        messageId,
        ...(snap?.sender?.id ? { userId: snap.sender.id } : {}),
        timestampMs: Date.now(),
      });
      return {
        status: 'completed',
        userId,
        ban: { status: 'banned' },
        deletion: {
          deletedMessageIds: [messageId],
          unavailableMessageIds: [],
          notDeletableMessageIds: [],
          failedMessageIds: [],
        },
      };
    },

    listChatMembers: async (_chatId, options) => {
      const filter = options?.filter ?? 'recent';
      const query = options?.query?.trim().toLowerCase();
      const offset = Math.max(0, options?.offset ?? 0);
      const limit = Math.max(1, Math.min(200, options?.limit ?? 50));

      let filtered = [...directory.members];
      if (filter === 'admins') {
        filtered = filtered.filter(m => m.role === 'creator' || m.role === 'admin');
      } else if (filter === 'bots') {
        filtered = filtered.filter(m => m.isBot);
      } else if (filter === 'search' && query) {
        filtered = filtered.filter(m => {
          const hay = [
            memberDisplayName(m),
            m.contactName ?? '',
            m.username ?? '',
            m.tag ?? '',
          ].join(' ').toLowerCase();
          return hay.includes(query);
        });
      }

      const slice = filtered.slice(offset, offset + limit);
      const hasMore = offset + slice.length < filtered.length;
      return {
        members: slice,
        totalCount: filtered.length,
        ...(hasMore ? { nextOffset: offset + slice.length } : {}),
        hasMore,
      };
    },

    getUserProfile: async (_chatId, query) => {
      const found = 'userId' in query
        ? directory.members.find(m => m.userId === query.userId)
        : directory.members.find(
            m => m.username !== undefined && normalizeUsername(m.username) === normalizeUsername(query.username),
          );
      if (!found) return null;
      const detail: UserProfileDetail = {
        userId: found.userId,
        firstName: found.firstName,
        ...(found.lastName ? { lastName: found.lastName } : {}),
        ...(found.contactName ? { contactName: found.contactName } : {}),
        ...(found.username ? { username: found.username } : {}),
        isBot: found.isBot,
        ...(found.lastSeen ? { lastSeen: found.lastSeen } : {}),
        ...(found.avatarPhotoId ? { currentAvatarPhotoId: found.avatarPhotoId } : {}),
        photos: found.avatarPhotoId
          ? [{ photoId: found.avatarPhotoId, dateSec: found.lastSeen?.state === 'offline' ? found.lastSeen.wasOnlineSec : 0 }]
          : [],
        currentChatMembership: {
          inChat: true,
          role: found.role,
          ...(found.tag ? { tag: found.tag } : {}),
        },
      };
      return detail;
    },

    getChatInfo: async () => {
      const profile = directory.profile;
      const adminsCount = directory.members.filter(m => m.role === 'creator' || m.role === 'admin').length;
      const pinned = profile?.pinnedMessage;
      const info: ChatInfoDetail = {
        chatId,
        kind: 'supergroup',
        ...(profile?.title ? { title: profile.title } : {}),
        memberCount: directory.members.length,
        adminsCount,
        ...(profile?.avatarPhotoId ? { avatarPhotoId: profile.avatarPhotoId } : {}),
        ...(profile?.groupStickerPackId ? { groupStickerPackId: profile.groupStickerPackId } : {}),
        pinnedMessages: pinned
          ? [{
              messageId: pinned.messageId,
              dateSec: pinned.timestampSec ?? 0,
              ...(pinned.sender?.id ? { senderId: pinned.sender.id } : {}),
              ...(pinned.sender?.displayName ? { senderName: pinned.sender.displayName } : {}),
              ...(pinned.sender?.username ? { senderUsername: pinned.sender.username } : {}),
              text: pinned.plainText,
            }]
          : [],
        botPermissions: {
          status: 'admin',
          isAdmin: true,
          canDeleteMessages: true,
          canBanUsers: true,
          canPinMessages: false,
          canInviteUsers: false,
          canChangeInfo: false,
          canManageTopics: false,
        },
      };
      return info;
    },
  };

  return {
    platform,
    outboundActions,
    ...(directory.profile?.groupStickerPackId ? { groupStickerPackId: directory.profile.groupStickerPackId } : {}),
  };
};

/**
 * Copy-on-write `StickerPackService` reading synced packs and rendered contact
 * sheets from the read-only DB while keeping favorite/recency edits in memory.
 */
export const createReplayStickerPackService = (params: {
  readonly db: DB;
  readonly groupStickerPackId?: string;
  readonly windowLimit: number;
}): StickerPackService => {
  const store = createStickerPackStore(params.db);
  const favoriteOverrides = new Map<string, boolean>();

  const loadPack = (packId: string): StoredStickerPack | null => store.load(packId);

  const listFavoritesPage = (offset: number, limit: number, excludePackId?: string): StickerPackListPage => {
    const basePage = store.listFavoritesPage({ offset: 0, limit: 1_000, ...(excludePackId ? { excludePackId } : {}) });
    const byId = new Map<string, StickerPackSummaryEntry>(basePage.packs.map(p => [p.packId, p]));
    for (const [packId, fav] of favoriteOverrides) {
      if (excludePackId && packId === excludePackId) continue;
      if (!fav) {
        byId.delete(packId);
      } else if (!byId.has(packId)) {
        const stored = loadPack(packId);
        if (stored) byId.set(packId, toStickerPackSummaryEntry(stored));
      }
    }
    const all = [...byId.values()];
    const clampedOffset = Math.max(0, offset);
    const slice = all.slice(clampedOffset, clampedOffset + Math.max(1, limit));
    return {
      packs: slice,
      total: all.length,
      skipped: Math.min(clampedOffset, all.length),
      shown: slice.length,
      omitted: Math.max(0, all.length - clampedOffset - slice.length),
    };
  };

  const control: StickerPackControl = {
    addFavorite: async packId => {
      const stored = loadPack(packId);
      if (!stored)
        throw new Error(`Sticker pack "${packId}" is not available in the offline replay database.`);
      const already = favoriteOverrides.get(stored.packId) ?? stored.favorite;
      favoriteOverrides.set(stored.packId, true);
      return {
        ...toStickerPackSummaryEntry(stored),
        alreadyFavorited: already,
      };
    },
    removeFavorite: packId => {
      const stored = loadPack(packId);
      const wasFav = favoriteOverrides.get(packId) ?? stored?.favorite ?? false;
      favoriteOverrides.set(packId, false);
      return { removed: wasFav };
    },
    listFavorites: (offset, limit) => listFavoritesPage(offset, limit),
    viewPack: async (packId, page) => {
      const stored = loadPack(packId);
      if (!stored)
        throw new Error(`Sticker pack "${packId}" is not available in the offline replay database.`);
      if (page < 1 || page > stored.pageCount)
        throw new Error(`Page ${page} is out of range for sticker pack "${stored.packId}" (valid pages: 1..${stored.pageCount}).`);
      const sheet = store.loadSheet(stored.packId, page);
      if (!sheet)
        throw new Error(`Rendered sheet page ${page} for sticker pack "${stored.packId}" is missing.`);
      return {
        ...sheet,
        packId: stored.packId,
        title: stored.title,
        pageCount: stored.pageCount,
      };
    },
    resolvePackSticker: async (packId, index) => {
      const stored = loadPack(packId);
      if (!stored)
        throw new Error(`Sticker pack "${packId}" is not available in the offline replay database.`);
      const sticker = stored.stickers.find(s => s.index === index);
      if (!sticker)
        throw new Error(`Sticker #${index} is out of range for pack "${stored.packId}" (valid range: 1..${stored.stickers.length}).`);
      return {
        packId: stored.packId,
        title: stored.title,
        sticker,
      };
    },
    recordPackUsed: () => undefined,
  };

  const buildWindowSnapshot = (): WindowStickerPacksSnapshot => {
    const storedGroup = params.groupStickerPackId ? loadPack(params.groupStickerPackId) : null;
    const groupPack = storedGroup ? toStickerPackSummaryEntry(storedGroup) : undefined;
    const favorites = listFavoritesPage(0, params.windowLimit, groupPack?.packId);
    return {
      ...(groupPack ? { groupPack } : {}),
      favorites,
    };
  };

  return {
    control,
    buildWindowSnapshot,
    onChatProfile: () => undefined,
    syncTracked: async () => undefined,
    startPolling: () => undefined,
    stop: async () => undefined,
  };
};

export interface ReplayCollabHandle {
  readonly collab: AgentCollabControl;
  readonly spawnedAgents: readonly ReplaySpawnedAgentRecord[];
  readonly agentMessages: readonly ReplayAgentMessageRecord[];
}

const VALID_TASK_NAME_RE = /^[a-z0-9_]+$/;

/**
 * Stateful mock `AgentCollabControl` recording every subagent delegation brief
 * without executing background worker LLM turns during primary-model benchmarks.
 */
export const createReplayCollabControl = (
  maxDepth: number,
  backends: readonly SubagentBackendInfo[] = [],
): ReplayCollabHandle => {
  const spawnedAgents: ReplaySpawnedAgentRecord[] = [];
  const agentMessages: ReplayAgentMessageRecord[] = [];
  const agents = new Map<string, ListedAgentEntry>();

  const normalizePath = (target: string): string =>
    target.startsWith('/') ? target : `/root/${target}`;

  const collab: AgentCollabControl = {
    callerPath: '/root',
    depth: 0,
    maxDepth,
    backends,
    spawnAgent: async ({ taskName, message, model }) => {
      const cleaned = taskName.trim();
      if (!VALID_TASK_NAME_RE.test(cleaned)) {
        return { error: `Invalid task_name "${taskName}": use lowercase letters, digits, and underscores.` };
      }
      let resolvedModel = model;
      if (backends.length > 0) {
        const matched = model !== undefined
          ? backends.find(b => b.key === model)
          : backends[0];
        if (!matched) {
          const available = backends.map(b => b.key).join(', ');
          return { error: `Unknown subagent model "${model ?? ''}". Available models: ${available}.` };
        }
        resolvedModel = matched.key;
      }
      const agentPath = `/root/${cleaned}`;
      if (agents.has(agentPath)) {
        return { error: `An agent already exists at "${agentPath}".` };
      }
      agents.set(agentPath, { agentPath, status: 'running' });
      spawnedAgents.push({
        agentPath,
        taskName: cleaned,
        ...(resolvedModel ? { model: resolvedModel } : {}),
        message,
        timestampMs: Date.now(),
      });
      return { agentPath };
    },
    messageAgent: async ({ target, message }) => {
      const canonical = normalizePath(target.trim());
      if (!agents.has(canonical))
        return { error: `Unknown agent "${canonical}".` };
      agentMessages.push({ target: canonical, message, timestampMs: Date.now() });
      return { target: canonical };
    },
    stopAgent: async target => {
      const canonical = normalizePath(target.trim());
      if (!agents.has(canonical))
        return { error: `Unknown agent "${canonical}".` };
      agents.set(canonical, { agentPath: canonical, status: 'idle' });
      return { ok: true };
    },
    listAgents: pathPrefix => {
      const list = [...agents.values()].filter(
        a => !pathPrefix || a.agentPath === pathPrefix || a.agentPath.startsWith(`${pathPrefix}/`),
      );
      return { agents: list };
    },
  };

  return { collab, spawnedAgents, agentMessages };
};

export interface ReplayImageGenHandle {
  readonly control: ImageGenControl;
  readonly requests: readonly ReplayGeneratedImageRecord[];
}

/**
 * Mock `ImageGenControl` capturing image generation/editing requests and
 * returning a valid 1x1 PNG buffer so downstream sticker/photo sending succeeds.
 */
export const createReplayImageGenControl = (
  models: readonly ImageGenModelInfo[],
): ReplayImageGenHandle => {
  const requests: ReplayGeneratedImageRecord[] = [];
  const control: ImageGenControl = {
    models,
    generate: async request => {
      const chosen = request.modelKey
        ? models.find(m => m.key === request.modelKey)
        : models[0];
      if (!chosen)
        throw new Error(`Unknown image generation model "${request.modelKey ?? ''}".`);
      requests.push({
        modelKey: chosen.key,
        model: chosen.model,
        prompt: request.prompt,
        inputImageCount: request.inputImages?.length ?? 0,
        ...(request.aspectRatio ? { aspectRatio: request.aspectRatio } : {}),
        ...(request.background ? { background: request.background } : {}),
        ...(request.size ? { size: request.size } : {}),
        ...(request.quality ? { quality: request.quality } : {}),
        ...(request.imageSize ? { imageSize: request.imageSize } : {}),
        timestampMs: Date.now(),
      });
      return {
        data: Buffer.from(SYNTHETIC_1X1_PNG),
        mimeType: 'image/png',
        modelKey: chosen.key,
        model: chosen.model,
      };
    },
  };
  return { control, requests };
};
