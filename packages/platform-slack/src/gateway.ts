import {
  NonRetriableEnrichmentError,
  isNonRetriableEnrichmentError,
  isProgrammerError,
  retryTransient,
} from '@cahciua/contracts';
import type {
  ChatAttachment,
  ChatEvent,
  ChatEventPayload,
  ChatLinkPreview,
  ChatPlatform,
  ChatPlatformHandlers,
  ChatUser,
  DeleteOwnMessageResult,
  EditOwnMessageResult,
  InboundBestEffortEnrichTarget,
  InboundEnrichmentPipeline,
  InboundRequiredEnrichTarget,
  PlatformStore,
  RichTextNode,
  SendMessageAttachment,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import { App, LogLevel } from '@slack/bolt';

import { createSlackDirectory } from './directory';
import { markdownToMrkdwn } from './markdown-to-mrkdwn';
import { collectMentionedUserIds, parseMrkdwn, richTextToPlainText } from './mrkdwn';
import { createReactionGuard } from './reaction-guard';
import { getSlackErrorCode } from './web-api-errors';

const DEFAULT_THREAD_LIMIT = 50;
const UPLOAD_SHARE_ATTEMPTS = 10;
const UPLOAD_SHARE_POLL_MS = 500;
const INGESTED_SUBTYPES = new Set([undefined, 'file_share', 'thread_broadcast', 'me_message']);

export interface SlackAppOptions {
  readonly botToken: string;
  readonly appToken: string;
}

export const createSlackApp = (options: SlackAppOptions): App => new App({
  token: options.botToken,
  appToken: options.appToken,
  socketMode: true,
  logLevel: LogLevel.WARN,
});

export interface SlackGatewayDeps {
  readonly app: App;
  /** Authorizes private file downloads. */
  readonly botToken: string;
  readonly store: PlatformStore;
  readonly enricher: InboundEnrichmentPipeline;
  readonly readFile: (path: string) => Promise<Buffer>;
  readonly configuredChatIds: ReadonlySet<string>;
  readonly logger: Logger;
}

interface SlackFile {
  readonly id?: string;
  readonly name?: string | null;
  readonly title?: string | null;
  readonly mimetype?: string;
  readonly mode?: string;
  readonly original_w?: number | string;
  readonly original_h?: number | string;
  readonly duration_ms?: number;
  readonly url_private?: string;
  readonly url_private_download?: string;
}

/** Fields read from `message`, `app_mention`, and the nested message of `message_changed`. */
interface SlackMessageEvent {
  readonly subtype?: string;
  readonly channel?: string;
  readonly ts?: string;
  readonly thread_ts?: string;
  readonly user?: string;
  readonly bot_id?: string;
  readonly text?: string;
  readonly files?: readonly SlackFile[];
  readonly edited?: { readonly ts?: string };
  readonly message?: SlackMessageEvent;
  readonly deleted_ts?: string;
}

interface IngressMeta {
  readonly receivedAtMs: number;
  readonly utcOffsetMin: number;
}

interface PreparedContent {
  readonly content: RichTextNode[];
  readonly plainText: string;
  readonly attachments: ChatAttachment[];
  readonly linkPreviews?: ChatLinkPreview[];
}

const captureIngressMeta = (): IngressMeta => {
  const nowMs = Date.now();
  return { receivedAtMs: nowMs, utcOffsetMin: -new Date(nowMs).getTimezoneOffset() };
};

const tsToSec = (ts: string): number => Math.floor(Number(ts));

const attachmentType = (mimeType: string): ChatAttachment['type'] => {
  if (mimeType === 'image/gif') return 'animation';
  if (mimeType.startsWith('image/') && mimeType !== 'image/svg+xml') return 'photo';
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType.startsWith('audio/')) return 'audio';
  return 'document';
};

const adaptFile = (file: SlackFile): ChatAttachment => {
  const fileName = file.name ?? file.title;
  return {
    type: attachmentType(file.mimetype ?? ''),
    ...(file.mimetype ? { mimeType: file.mimetype } : {}),
    ...(fileName ? { fileName } : {}),
    ...(file.original_w ? { width: Number(file.original_w) } : {}),
    ...(file.original_h ? { height: Number(file.original_h) } : {}),
    ...(file.duration_ms ? { duration: Math.round(file.duration_ms / 1000) } : {}),
    // The Slack file ID, which later on-demand downloads resolve through `files.info`.
    ...(file.id ? { documentId: file.id } : {}),
  };
};

export const createSlackGateway = (deps: SlackGatewayDeps): ChatPlatform => {
  const { app, store, enricher, configuredChatIds } = deps;
  const { client } = app;
  const log = deps.logger.withContext('slack');
  const directory = createSlackDirectory(client, deps.logger);
  const reactionGuard = createReactionGuard();
  const stopController = new AbortController();
  const stopSignal = stopController.signal;
  const commitChains = new Map<string, Promise<void>>();
  const selfDeletedKeys = new Set<string>();
  let handlers: ChatPlatformHandlers | undefined;
  let self: ChatUser | undefined;

  const requireSelf = (): ChatUser => {
    if (!self) throw new Error('Slack identity is unavailable before the platform starts');
    return self;
  };

  const downloadFile = async (file: SlackFile, signal?: AbortSignal): Promise<Buffer | undefined> => {
    const url = file.url_private_download ?? file.url_private;
    if (!url) return undefined;
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${deps.botToken}` },
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      const message = `Slack file download failed (HTTP ${response.status})`;
      if (response.status === 408 || response.status === 429 || response.status >= 500)
        throw Object.assign(new Error(message), { status: response.status });
      throw new NonRetriableEnrichmentError(message);
    }
    // Slack answers with its sign-in page (HTTP 200) when the token lacks access to the file.
    if (response.headers.get('content-type')?.startsWith('text/html') && file.mimetype !== 'text/html')
      throw new NonRetriableEnrichmentError('Slack returned a sign-in page instead of the file; check the files:read scope');
    return Buffer.from(await response.arrayBuffer());
  };

  const enrichAttachments = async (
    chatId: string,
    messageId: string,
    files: readonly SlackFile[],
  ): Promise<ChatAttachment[]> => {
    const attachments = files.map(adaptFile);
    if (attachments.length === 0) return attachments;
    const target: InboundRequiredEnrichTarget = {
      chatId,
      messageId,
      attachments,
      customEmojis: [],
      downloadMedia: (index, signal) => downloadFile(files[index]!, signal),
      attachmentEnrichments: [],
    };
    try {
      await retryTransient(() => enricher.enrichRequired(target, stopSignal), {
        maxRetries: Infinity,
        maxDelayMs: 30_000,
        signal: stopSignal,
        shouldRetry: error => !isNonRetriableEnrichmentError(error) && !isProgrammerError(error),
        onRetry: ({ error, attempt, delayMs }) => {
          log.withError(error).withFields({ chatId, messageId, attempt, retryInMs: delayMs })
            .error('Inbound processing failed; retrying');
        },
      });
    } catch (error) {
      if (!isNonRetriableEnrichmentError(error)) throw error;
      log.withError(error).withFields({ chatId, messageId }).warn('Inbound media enrichment permanently failed');
      return attachments;
    }
    return attachments.map((attachment, index) => ({ ...attachment, ...target.attachmentEnrichments[index] }));
  };

  const parseContent = async (text: string): Promise<RichTextNode[]> => {
    const names = await Promise.all(collectMentionedUserIds(text).map(async userId =>
      [userId, (await directory.loadChatUser(userId)).displayName] as const));
    return parseMrkdwn(text, new Map(names));
  };

  const prepareContent = async (chatId: string, message: SlackMessageEvent & { readonly ts: string }): Promise<PreparedContent> => {
    const content = await parseContent(message.text ?? '');
    const bestEffort: InboundBestEffortEnrichTarget = {
      chatId,
      messageId: message.ts,
      content,
      linkPreviews: [],
    };
    const files = (message.files ?? []).filter(file => file.mode !== 'tombstone');
    const [attachments] = await Promise.all([
      enrichAttachments(chatId, message.ts, files),
      enricher.enrichBestEffort(bestEffort, stopSignal),
    ]);
    return {
      content,
      plainText: richTextToPlainText(content),
      attachments,
      ...(bestEffort.linkPreviews.length > 0 ? { linkPreviews: bestEffort.linkPreviews } : {}),
    };
  };

  const isUnchangedEdit = (chatId: string, payload: Extract<ChatEventPayload, { type: 'edit' }>): boolean => {
    const latest = store.loadLatestEventContent(chatId, payload.messageId);
    return latest !== undefined
      && JSON.stringify(latest.content) === JSON.stringify(payload.content)
      && JSON.stringify(latest.attachments) === JSON.stringify(payload.attachments);
  };

  const commit = (event: ChatEvent): void => {
    const { chatId, payload } = event;
    // `message` and `app_mention` both deliver a mention, and Slack redelivers unacknowledged events.
    if (payload.type === 'message' && store.messageExists(chatId, payload.messageId)) return;
    if (payload.type === 'edit' && isUnchangedEdit(chatId, payload)) return;
    const persisted = store.persistEvent(event);
    handlers?.onEvent(chatId, persisted.id, event);
  };

  /** Prepares events in parallel but commits them in arrival order within each chat. */
  const enqueue = (
    chatId: string,
    meta: IngressMeta,
    prepare: () => Promise<{ readonly timestampSec: number; readonly payload: ChatEventPayload }>,
  ): Promise<void> => {
    const prepared = prepare();
    void prepared.catch(() => undefined);
    const next = (commitChains.get(chatId) ?? Promise.resolve()).then(async () => {
      try {
        const event = await prepared;
        if (!stopSignal.aborted) commit({ chatId, ...meta, ...event });
      } catch (error) {
        if (!stopSignal.aborted)
          log.withError(error).withFields({ chatId }).error('Inbound processing failed with non-retriable error');
      }
    });
    commitChains.set(chatId, next);
    return next;
  };

  const enqueueDelete = (chatId: string, messageId: string, meta: IngressMeta): Promise<void> | undefined => {
    if (selfDeletedKeys.delete(`${chatId}:${messageId}`)) return undefined;
    return enqueue(chatId, meta, async () => ({
      timestampSec: Math.floor(meta.receivedAtMs / 1000),
      payload: { type: 'delete', messageIds: [messageId] },
    }));
  };

  const handleMessage = async (event: SlackMessageEvent): Promise<void> => {
    const meta = captureIngressMeta();
    const chatId = event.channel;
    if (chatId === undefined || !configuredChatIds.has(chatId)) return;

    if (event.subtype === 'message_deleted') {
      if (event.deleted_ts) await enqueueDelete(chatId, event.deleted_ts, meta);
      return;
    }

    if (event.subtype === 'message_changed') {
      const changed = event.message;
      const ts = changed?.ts;
      if (!changed || ts === undefined || changed.bot_id) return;
      // Deleting a thread root that still has replies leaves a tombstone instead of `message_deleted`.
      if (changed.subtype === 'tombstone') {
        await enqueueDelete(chatId, ts, meta);
        return;
      }
      // Unfurls and thread metadata also arrive as `message_changed`, without an `edited` marker.
      const editedTs = changed.edited?.ts;
      if (editedTs === undefined) return;
      await enqueue(chatId, meta, async () => {
        const [sender, prepared] = await Promise.all([
          changed.user ? directory.loadChatUser(changed.user) : undefined,
          prepareContent(chatId, { ...changed, ts }),
        ]);
        return {
          timestampSec: tsToSec(editedTs),
          payload: { type: 'edit', messageId: ts, ...(sender ? { sender } : {}), ...prepared },
        };
      });
      return;
    }

    const { ts, thread_ts: threadTs } = event;
    if (ts === undefined || event.bot_id || !INGESTED_SUBTYPES.has(event.subtype)) return;
    await enqueue(chatId, meta, async () => {
      const [sender, prepared] = await Promise.all([
        event.user ? directory.loadChatUser(event.user) : undefined,
        prepareContent(chatId, { ...event, ts }),
      ]);
      return {
        timestampSec: tsToSec(ts),
        payload: {
          type: 'message',
          messageId: ts,
          ...(sender ? { sender } : {}),
          ...prepared,
          ...(threadTs !== undefined && threadTs !== ts ? { replyToMessageId: threadTs } : {}),
        },
      };
    });
  };

  const handleReaction = async (
    event: { readonly user?: string; readonly reaction: string; readonly item: { readonly type?: string; readonly channel?: string; readonly ts?: string } },
    operation: 'added' | 'removed',
  ): Promise<void> => {
    const meta = captureIngressMeta();
    const { channel: chatId, ts } = event.item;
    if (chatId === undefined || ts === undefined || !event.user || !configuredChatIds.has(chatId)) return;
    const userId = event.user;
    await enqueue(chatId, meta, async () => {
      const change = {
        reaction: { kind: 'emoji' as const, emoji: `:${event.reaction}:` },
        actor: await directory.loadChatUser(userId),
      };
      return {
        timestampSec: Math.floor(meta.receivedAtMs / 1000),
        payload: {
          type: 'reaction',
          messageId: ts,
          added: operation === 'added' ? [change] : [],
          removed: operation === 'removed' ? [change] : [],
        },
      };
    });
  };

  app.event('message', async ({ event }) => { await handleMessage(event as SlackMessageEvent); });
  app.event('app_mention', async ({ event }) => { await handleMessage(event as SlackMessageEvent); });
  app.event('reaction_added', async ({ event }) => { await handleReaction(event, 'added'); });
  app.event('reaction_removed', async ({ event }) => { await handleReaction(event, 'removed'); });
  app.event('emoji_changed', async () => { directory.invalidateEmoji(); });
  app.error(async error => { log.withError(error).error('Slack app error'); });

  const start = async (activeHandlers: ChatPlatformHandlers): Promise<void> => {
    handlers = activeHandlers;
    const auth = await client.auth.test();
    if (!auth.user_id) throw new Error('Slack auth.test returned no bot user ID');
    const profile = await directory.loadChatUser(auth.user_id);
    self = { ...profile, ...(auth.user ? { username: auth.user } : {}), isBot: true };
    await app.start();
    log.withFields({ botUserId: self.id, team: auth.team }).log('Slack Socket Mode connected');
  };

  const stop = async (): Promise<void> => {
    stopController.abort();
    await app.stop();
    await Promise.all(commitChains.values());
  };

  /** Slack threads are addressed by their root message, so replies to a threaded message use its root. */
  const resolveThreadTs = (chatId: string, messageId: string): string =>
    store.loadReplyToMessageId(chatId, messageId) ?? messageId;

  const recordSelfSent = async (
    chatId: string,
    messageId: string,
    text: string,
    threadTs: string | undefined,
    attachments: ChatAttachment[],
  ): Promise<number> => {
    const meta = captureIngressMeta();
    const content = await parseContent(text);
    const timestampSec = Math.floor(meta.receivedAtMs / 1000);
    store.persistEvent({
      chatId,
      ...meta,
      timestampSec,
      payload: {
        type: 'message',
        messageId,
        sender: requireSelf(),
        content,
        plainText: richTextToPlainText(content),
        attachments,
        ...(threadTs !== undefined ? { replyToMessageId: threadTs } : {}),
        isSelfSent: true,
      },
    });
    return timestampSec;
  };

  /** `files.uploadV2` returns before Slack posts the message, so poll the file until its share appears. */
  const waitForUploadTs = async (chatId: string, fileId: string): Promise<string | undefined> => {
    for (let attempt = 0; attempt < UPLOAD_SHARE_ATTEMPTS; attempt++) {
      if (attempt > 0) await new Promise(resolve => setTimeout(resolve, UPLOAD_SHARE_POLL_MS));
      const { file } = await client.files.info({ file: fileId });
      const ts = (file?.shares?.public?.[chatId] ?? file?.shares?.private?.[chatId])?.[0]?.ts;
      if (ts) return ts;
    }
    return undefined;
  };

  const uploadAttachments = async (
    chatId: string,
    mrkdwn: string,
    threadTs: string | undefined,
    attachments: readonly SendMessageAttachment[],
  ): Promise<{ messageId: string; sent: ChatAttachment[] }> => {
    const uploads = await Promise.all(attachments.map(async attachment => ({
      type: attachment.type,
      file: attachment.buffer ?? await deps.readFile(attachment.path),
      filename: attachment.fileName ?? attachment.path?.split('/').pop() ?? 'attachment',
    })));
    const response = await client.filesUploadV2({
      channel_id: chatId,
      ...(mrkdwn ? { initial_comment: mrkdwn } : {}),
      ...(threadTs !== undefined ? { thread_ts: threadTs } : {}),
      file_uploads: uploads.map(({ file, filename }) => ({ file, filename, title: filename })),
    } as Parameters<typeof client.filesUploadV2>[0]);
    const fileIds = (response as { files?: Array<{ files?: Array<{ id?: string }> }> }).files
      ?.flatMap(group => group.files ?? [])
      .flatMap(file => (file.id ? [file.id] : [])) ?? [];
    const firstId = fileIds[0];
    if (firstId === undefined) throw new Error('Slack accepted the upload but returned no file IDs');

    const ts = await waitForUploadTs(chatId, firstId);
    if (ts === undefined) {
      // The files are uploaded; failing here would make the model post them twice.
      log.withFields({ chatId, fileId: firstId }).warn('Slack did not report the uploaded message; recording its file ID');
    }
    return {
      messageId: ts ?? `file-${firstId}`,
      sent: uploads.map(({ type, filename }, index) => ({
        type,
        fileName: filename,
        ...(fileIds[index] ? { documentId: fileIds[index] } : {}),
      })),
    };
  };

  const sendMessage: ChatPlatform['sendMessage'] = async (chatId, text, replyToMessageId, attachments = []) => {
    const mrkdwn = markdownToMrkdwn(text);
    const threadTs = replyToMessageId !== undefined ? resolveThreadTs(chatId, replyToMessageId) : undefined;

    if (attachments.length > 0) {
      const { messageId, sent } = await uploadAttachments(chatId, mrkdwn, threadTs, attachments);
      return { messageId, date: await recordSelfSent(chatId, messageId, mrkdwn, threadTs, sent) };
    }

    const sent = await client.chat.postMessage({
      channel: chatId,
      text: mrkdwn,
      ...(threadTs !== undefined ? { thread_ts: threadTs } : {}),
    });
    if (!sent.ts) throw new Error('Slack returned no message timestamp');
    return { messageId: sent.ts, date: await recordSelfSent(chatId, sent.ts, mrkdwn, threadTs, []) };
  };

  const rejectForeignMessage = (
    chatId: string,
    messageId: string,
  ): { readonly status: 'rejected'; readonly reason: 'not_own_message'; readonly message: string } | undefined => {
    const author = store.findModerationAuthor(chatId, messageId);
    return author && author.userId !== requireSelf().id
      ? { status: 'rejected', reason: 'not_own_message', message: `Message ${messageId} was authored by ${author.userId}, not by this bot.` }
      : undefined;
  };

  const editOwnMessage = async (chatId: string, messageId: string, text: string): Promise<EditOwnMessageResult> => {
    const foreign = rejectForeignMessage(chatId, messageId);
    if (foreign) return foreign;
    const mrkdwn = markdownToMrkdwn(text);
    try {
      await client.chat.update({ channel: chatId, ts: messageId, text: mrkdwn });
    } catch (error) {
      switch (getSlackErrorCode(error)) {
      case 'message_not_found':
        return { status: 'rejected', reason: 'message_not_found', message: `Message ${messageId} was not found.` };
      case 'cant_update_message':
        return { status: 'rejected', reason: 'not_own_message', message: `Message ${messageId} was not authored by this bot.` };
      case 'edit_window_closed':
        return { status: 'rejected', reason: 'edit_time_expired', message: `Message ${messageId} is too old to edit.` };
      default:
        throw error;
      }
    }
    const meta = captureIngressMeta();
    const editedAtSec = Math.floor(meta.receivedAtMs / 1000);
    const content = await parseContent(mrkdwn);
    store.persistEvent({
      chatId,
      ...meta,
      timestampSec: editedAtSec,
      payload: {
        type: 'edit',
        messageId,
        sender: requireSelf(),
        content,
        plainText: richTextToPlainText(content),
        attachments: store.loadLatestEventContent(chatId, messageId)?.attachments ?? [],
      },
    });
    return { status: 'edited', messageId, editedAtSec };
  };

  const deleteOwnMessage = async (chatId: string, messageId: string): Promise<DeleteOwnMessageResult> => {
    const foreign = rejectForeignMessage(chatId, messageId);
    if (foreign) return foreign;
    const key = `${chatId}:${messageId}`;
    // Slack echoes the deletion, possibly before `chat.delete` resolves.
    selfDeletedKeys.add(key);
    try {
      await client.chat.delete({ channel: chatId, ts: messageId });
    } catch (error) {
      selfDeletedKeys.delete(key);
      switch (getSlackErrorCode(error)) {
      case 'message_not_found':
        return { status: 'rejected', reason: 'message_not_found', message: `Message ${messageId} was not found or already deleted.` };
      case 'cant_delete_message':
        return { status: 'rejected', reason: 'delete_forbidden', message: `Slack denied deleting message ${messageId}.` };
      default:
        throw error;
      }
    }
    const meta = captureIngressMeta();
    store.persistEvent({
      chatId,
      ...meta,
      timestampSec: Math.floor(meta.receivedAtMs / 1000),
      payload: { type: 'delete', messageIds: [messageId] },
    });
    return { status: 'deleted', messageId };
  };

  const removeOwnReactions = async (chatId: string, messageId: string): Promise<void> => {
    const { message } = await client.reactions.get({ channel: chatId, timestamp: messageId, full: true });
    const own = (message?.reactions ?? []).filter(reaction => reaction.users?.includes(requireSelf().id));
    for (const { name } of own)
      if (name) await client.reactions.remove({ channel: chatId, timestamp: messageId, name });
  };

  const setMessageReaction: ChatPlatform['setMessageReaction'] = async (chatId, messageId, emoji) => {
    if (emoji === undefined) return await removeOwnReactions(chatId, messageId);

    const senderId = store.findModerationAuthor(chatId, messageId)?.userId;
    const recent = senderId ? reactionGuard.findRecent(chatId, senderId, messageId) : undefined;
    if (recent !== undefined) {
      return {
        skippedReason: `Already reacted to message ${recent} from this sender recently. One reaction per burst is enough; leave their other messages alone until the conversation moves on.`,
      };
    }
    try {
      await client.reactions.add({ channel: chatId, timestamp: messageId, name: emoji.replace(/^:|:$/g, '') });
    } catch (error) {
      const code = getSlackErrorCode(error);
      if (code === 'invalid_name') {
        return {
          skippedReason: `Slack has no emoji named "${emoji}". Use a Slack emoji name such as thumbsup or eyes, not a Unicode character.`,
        };
      }
      if (code !== 'already_reacted') throw error;
    }
    if (senderId) reactionGuard.record(chatId, senderId, messageId);
    return undefined;
  };

  return {
    channelName: 'slack',
    textFormat: 'markdown',
    get botUserId() { return requireSelf().id; },
    get botUsername() { return self?.username; },
    start,
    stop,
    sendMessage,
    setMessageReaction,
    // Socket Mode bots can neither send nor observe channel typing indicators.
    sendTypingAction: async () => undefined,
    setTypingPolling: () => undefined,
    downloadMessageMedia: async (chatId, messageId, attachmentIndex = 0) => {
      const fileId = store.loadLatestEventContent(chatId, messageId)?.attachments[attachmentIndex]?.documentId;
      if (fileId === undefined) return undefined;
      const { file } = await client.files.info({ file: fileId });
      return file ? await downloadFile(file) : undefined;
    },
    banSpammer: async () => ({ status: 'rejected', reason: 'unsupported_chat' }),
    listChatMembers: directory.listChatMembers,
    getUserProfile: directory.getUserProfile,
    getChatInfo: directory.getChatInfo,
    editOwnMessage,
    deleteOwnMessage,
    readThread: async (chatId, messageId, limit = DEFAULT_THREAD_LIMIT) => {
      const { messages } = await client.conversations.replies({
        channel: chatId,
        ts: resolveThreadTs(chatId, messageId),
        limit,
      });
      return await Promise.all((messages ?? []).map(async message => ({
        messageId: message.ts ?? '',
        dateSec: tsToSec(message.ts ?? '0'),
        ...(message.user
          ? { senderId: message.user, senderName: (await directory.loadChatUser(message.user)).displayName }
          : {}),
        text: richTextToPlainText(await parseContent(message.text ?? '')),
      })));
    },
    listEmoji: directory.listEmoji,
    readCanvas: async (canvasId, options = {}) => {
      const { sections } = await client.canvases.sections.lookup({
        canvas_id: canvasId,
        criteria: {
          section_types: [...(options.sectionTypes ?? ['any_header'])] as ['any_header'],
          ...(options.containsText ? { contains_text: options.containsText } : {}),
        },
      });
      return sections ?? [];
    },
  };
};
