import { NonRetriableEnrichmentError } from '@cahciua/contracts';
import type { ChatEvent, InboundEnrichmentPipeline, PlatformStore } from '@cahciua/contracts';
import { useGlobalLogger } from '@guiiai/logg';
import type { App } from '@slack/bolt';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createSlackGateway } from './gateway';

const CHAT = 'C1';
const BOT = 'UBOT';
const logger = useGlobalLogger('slack-test');

const slackError = (code: string): Error => Object.assign(new Error(code), { data: { ok: false, error: code } });

const createMemoryStore = (): { store: PlatformStore; events: ChatEvent[] } => {
  const events: ChatEvent[] = [];
  const versions = (chatId: string, messageId: string) => events.flatMap(({ chatId: c, payload }) =>
    c === chatId && (payload.type === 'message' || payload.type === 'edit') && payload.messageId === messageId ? [payload] : []);
  return {
    events,
    store: {
      messageExists: (chatId, messageId) => versions(chatId, messageId).length > 0,
      persistEvent: event => ({ id: events.push(event), deduplicatedEcho: false }),
      loadReplyToMessageId: (chatId, messageId) => {
        const original = versions(chatId, messageId)[0];
        return original?.type === 'message' ? original.replyToMessageId : undefined;
      },
      loadLatestEventContent: (chatId, messageId) => versions(chatId, messageId).at(-1),
      findModerationAuthor: (chatId, messageId) => {
        const senderId = versions(chatId, messageId)[0]?.sender?.id;
        return senderId ? { userId: senderId } : undefined;
      },
      loadKnownChatIds: () => [],
      loadTopMessageId: () => undefined,
      loadForwardSource: () => undefined,
      loadMessageLinkPreviews: () => undefined,
      loadLatestChatProfile: () => undefined,
      loadPinnedMessage: () => undefined,
      loadModerationMessageIds: () => [],
    },
  };
};

const setup = async (enrichRequired: InboundEnrichmentPipeline['enrichRequired'] = async () => undefined) => {
  const listeners = new Map<string, (args: { event: unknown }) => Promise<void>>();
  const names: Record<string, string> = { U1: 'Alice', U2: 'Bob', [BOT]: 'Rosariki' };
  const client = {
    auth: { test: vi.fn(async () => ({ user_id: BOT, user: 'rosariki', team: 'T' })) },
    users: {
      info: vi.fn(async ({ user }: { user: string }) => {
        if (!names[user]) throw slackError('user_not_found');
        return { user: { id: user, name: user.toLowerCase(), profile: { display_name: names[user] } } };
      }),
    },
    chat: {
      postMessage: vi.fn(async (_args: Record<string, unknown>) => ({ ts: '900.000001' })),
      update: vi.fn(async (_args: Record<string, unknown>) => ({})),
      delete: vi.fn(async (_args: Record<string, unknown>) => ({})),
    },
    reactions: {
      add: vi.fn(async (_args: Record<string, unknown>) => ({})),
      remove: vi.fn(async (_args: Record<string, unknown>) => ({})),
      get: vi.fn(async () => ({
        message: { reactions: [{ name: 'eyes', users: [BOT, 'U1'] }, { name: 'tada', users: ['U1'] }] },
      })),
    },
    files: { info: vi.fn(async (): Promise<unknown> => ({ file: {} })) },
    filesUploadV2: vi.fn(async (_args: Record<string, unknown>) => ({ files: [{ files: [{ id: 'F9' }] }] })),
  };
  const app = {
    client,
    event: (name: string, listener: (args: { event: unknown }) => Promise<void>) => { listeners.set(name, listener); },
    error: () => undefined,
    start: async () => undefined,
    stop: async () => undefined,
  } as unknown as App;
  const { store, events } = createMemoryStore();
  const gateway = createSlackGateway({
    app,
    botToken: 'xoxb-test',
    store,
    enricher: {
      enrichRequired,
      enrichBestEffort: async () => undefined,
      enrichAvatar: async () => false,
      enrichLateWebPage: async () => null,
    },
    readFile: async path => Buffer.from(path),
    configuredChatIds: new Set([CHAT]),
    logger,
  });
  const onEvent = vi.fn();
  await gateway.start({ onEvent, onTyping: () => undefined });
  const emit = (name: string, event: Record<string, unknown>): Promise<void> => listeners.get(name)!({ event });
  const message = (ts: string, text: string, extra: Record<string, unknown> = {}): Promise<void> =>
    emit('message', { type: 'message', channel: CHAT, ts, text, user: 'U1', ...extra });
  return { gateway, client, events, onEvent, emit, message };
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Slack ingress', () => {
  it('records a mention delivered as both message and app_mention once, and ignores other channels and bots', async () => {
    const { emit, message, events, onEvent } = await setup();
    await Promise.all([
      message('100.000100', `<@${BOT}> hi`),
      emit('app_mention', { type: 'app_mention', channel: CHAT, ts: '100.000100', text: `<@${BOT}> hi`, user: 'U1' }),
      message('100.000200', 'elsewhere', { channel: 'C2' }),
      message('100.000300', 'from a bot', { bot_id: 'B1' }),
    ]);
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      timestampSec: 100,
      payload: {
        type: 'message',
        messageId: '100.000100',
        sender: { id: 'U1', displayName: 'Alice' },
        plainText: '@Rosariki hi',
      },
    });
  });

  it('marks thread replies with their root but not the root itself', async () => {
    const { message, events } = await setup();
    await message('100.000100', 'root', { thread_ts: '100.000100' });
    await message('100.000200', 'reply', { thread_ts: '100.000100', subtype: 'thread_broadcast' });
    expect(events.map(e => e.payload.type === 'message' && e.payload.replyToMessageId)).toEqual([undefined, '100.000100']);
  });

  it('records text edits from the outer channel field and skips unfurl updates', async () => {
    const { emit, message, events } = await setup();
    await message('100.000100', 'one');
    const change = (text: string, edited?: { ts: string }) => emit('message', {
      subtype: 'message_changed',
      channel: CHAT,
      message: { ts: '100.000100', user: 'U1', text, ...(edited ? { edited } : {}) },
    });
    await change('one');
    await change('two', { ts: '105.000000' });
    await change('two', { ts: '105.000000' });
    expect(events.map(e => e.payload.type)).toEqual(['message', 'edit']);
    expect(events[1]).toMatchObject({ timestampSec: 105, payload: { messageId: '100.000100', plainText: 'two' } });
  });

  it('commits in arrival order even when an earlier message is slower to prepare', async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { message, events } = await setup(async target => {
      await gate;
      target.attachmentEnrichments = [{ thumbnailHash: 'h' }];
    });
    const slow = message('100.000100', 'slow', { files: [{ id: 'F1', name: 'a.png', mimetype: 'image/png', original_w: 8 }] });
    const fast = message('100.000200', 'fast');
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(events).toHaveLength(0);
    release();
    await Promise.all([slow, fast]);
    expect(events.map(e => e.payload.type === 'message' && e.payload.plainText)).toEqual(['slow', 'fast']);
    expect(events[0]!.payload).toMatchObject({
      attachments: [{ type: 'photo', fileName: 'a.png', width: 8, documentId: 'F1', thumbnailHash: 'h' }],
    });
  });

  it('keeps a message whose media can never be enriched', async () => {
    const { message, events } = await setup(async () => { throw new NonRetriableEnrichmentError('gone'); });
    await message('100.000100', 'pic', { files: [{ id: 'F1', mimetype: 'image/png' }] });
    expect(events[0]!.payload).toMatchObject({ plainText: 'pic', attachments: [{ type: 'photo', documentId: 'F1' }] });
  });

  it('records reactions with colon-wrapped names', async () => {
    const { emit, events } = await setup();
    await emit('reaction_added', { user: 'U2', reaction: 'eyes', item: { type: 'message', channel: CHAT, ts: '100.000100' } });
    expect(events[0]!.payload).toMatchObject({
      type: 'reaction',
      messageId: '100.000100',
      added: [{ reaction: { kind: 'emoji', emoji: ':eyes:' }, actor: { displayName: 'Bob' } }],
      removed: [],
    });
  });
});

describe('Slack outbound', () => {
  it('replies into the root thread of the target message and records itself', async () => {
    const { gateway, client, message, events } = await setup();
    await message('100.000200', 'reply', { thread_ts: '100.000100' });
    await message('100.000300', 'top level');

    await gateway.sendMessage(CHAT, 'ok', '100.000200');
    await gateway.sendMessage(CHAT, 'ok', '100.000300');
    await gateway.sendMessage(CHAT, 'ok');
    expect(client.chat.postMessage.mock.calls.map(([args]) => args.thread_ts)).toEqual(['100.000100', '100.000300', undefined]);
    expect(events[2]!.payload).toMatchObject({
      type: 'message',
      messageId: '900.000001',
      sender: { id: BOT },
      replyToMessageId: '100.000100',
      isSelfSent: true,
    });
  });

  it('returns the real message ID of an upload once Slack reports the share', async () => {
    vi.useFakeTimers();
    const { gateway, client } = await setup();
    client.files.info
      .mockResolvedValueOnce({ file: { shares: {} } })
      .mockResolvedValueOnce({ file: { shares: { private: { [CHAT]: [{ ts: '950.000001' }] } } } });
    const sent = gateway.sendMessage(CHAT, 'here', undefined, [{ type: 'document', path: '/work/report.pdf' }]);
    await vi.runAllTimersAsync();
    expect((await sent).messageId).toBe('950.000001');
    expect(client.filesUploadV2.mock.calls[0]![0]).toMatchObject({
      channel_id: CHAT,
      initial_comment: 'here',
      file_uploads: [{ filename: 'report.pdf' }],
    });
  });

  it('refuses to edit or delete messages by others without calling Slack', async () => {
    const { gateway, client, message } = await setup();
    await message('100.000100', 'mine');
    expect(await gateway.editOwnMessage!(CHAT, '100.000100', 'x')).toMatchObject({ status: 'rejected', reason: 'not_own_message' });
    expect(await gateway.deleteOwnMessage!(CHAT, '100.000100')).toMatchObject({ status: 'rejected', reason: 'not_own_message' });
    expect(client.chat.update).not.toHaveBeenCalled();
    expect(client.chat.delete).not.toHaveBeenCalled();
  });

  it('records its own deletion once and still records deletions by others', async () => {
    const { gateway, emit, message, events } = await setup();
    await message('100.000100', 'theirs');
    await gateway.sendMessage(CHAT, 'ok');
    await gateway.deleteOwnMessage!(CHAT, '900.000001');
    await emit('message', { subtype: 'message_deleted', channel: CHAT, deleted_ts: '900.000001' });
    await emit('message', { subtype: 'message_deleted', channel: CHAT, deleted_ts: '100.000100' });
    expect(events.flatMap(e => (e.payload.type === 'delete' ? e.payload.messageIds : []))).toEqual(['900.000001', '100.000100']);
  });

  it('reacts to one message per sender within two minutes', async () => {
    const { gateway, client, message } = await setup();
    await message('100.000100', 'a');
    await message('100.000200', 'b');
    await message('100.000300', 'c', { user: 'U2' });
    vi.useFakeTimers();
    expect(await gateway.setMessageReaction(CHAT, '100.000100', ':eyes:')).toBeUndefined();
    expect(await gateway.setMessageReaction(CHAT, '100.000200', 'eyes')).toMatchObject({ skippedReason: expect.stringContaining('100.000100') });
    expect(await gateway.setMessageReaction(CHAT, '100.000300', 'eyes')).toBeUndefined();
    vi.advanceTimersByTime(120_001);
    expect(await gateway.setMessageReaction(CHAT, '100.000200', 'eyes')).toBeUndefined();
    expect(client.reactions.add.mock.calls.map(([args]) => [args.timestamp, args.name])).toEqual([
      ['100.000100', 'eyes'], ['100.000300', 'eyes'], ['100.000200', 'eyes'],
    ]);
  });

  it('explains an unknown emoji name and removes only its own reactions', async () => {
    const { gateway, client, message } = await setup();
    await message('100.000100', 'a');
    client.reactions.add.mockRejectedValueOnce(slackError('invalid_name'));
    expect(await gateway.setMessageReaction(CHAT, '100.000100', '👍')).toMatchObject({ skippedReason: expect.stringContaining('👍') });
    await gateway.setMessageReaction(CHAT, '100.000100', undefined);
    expect(client.reactions.remove.mock.calls.map(([args]) => args.name)).toEqual(['eyes']);
  });

  it('treats a sign-in page as missing file access instead of returning HTML', async () => {
    const { gateway, client, message } = await setup();
    await message('100.000100', 'pic', { files: [{ id: 'F1', mimetype: 'image/png' }] });
    client.files.info.mockResolvedValue({ file: { id: 'F1', mimetype: 'image/png', url_private: 'https://files.slack.com/x' } });
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response('<html>', { headers: { 'content-type': 'text/html' } }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(gateway.downloadMessageMedia(CHAT, '100.000100', 0)).rejects.toThrow('files:read');
    expect(fetchMock.mock.calls[0]![1].headers).toEqual({ Authorization: 'Bearer xoxb-test' });
  });
});
