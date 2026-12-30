import type {
  ChatMemberEntry,
  ChatPlatform,
  ChatUser,
  ChatUserRole,
  ListEmojiResult,
  UserProfileDetail,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import type { UsersInfoResponse, WebClient } from '@slack/web-api';
import pLimit from 'p-limit';

import { getSlackErrorCode } from './web-api-errors';

type SlackMember = NonNullable<UsersInfoResponse['user']>;

const USER_CACHE_TTL_MS = 10 * 60_000;
const EMOJI_CACHE_TTL_MS = 5 * 60_000;
const USER_LOOKUP_CONCURRENCY = 8;
const PAGE_SIZE = 200;
const DEFAULT_MEMBER_LIMIT = 50;
const DEFAULT_EMOJI_LIMIT = 200;

const nonEmpty = (value: string | undefined): string | undefined =>
  value !== undefined && value.length > 0 ? value : undefined;

const memberName = (member: SlackMember, userId: string): string =>
  nonEmpty(member.profile?.display_name)
  ?? nonEmpty(member.profile?.real_name)
  ?? nonEmpty(member.real_name)
  ?? nonEmpty(member.name)
  ?? userId;

const memberRole = (member: SlackMember): ChatUserRole | undefined => {
  if (member.is_owner || member.is_primary_owner) return 'creator';
  return member.is_admin ? 'admin' : undefined;
};

const toMemberEntry = (member: SlackMember, userId: string): ChatMemberEntry => ({
  userId,
  firstName: memberName(member, userId),
  ...(member.name ? { username: member.name } : {}),
  role: memberRole(member) ?? 'member',
  isBot: member.is_bot ?? false,
  ...(member.deleted ? { isDeleted: true } : {}),
});

const matchesQuery = (member: SlackMember, query: string): boolean =>
  [member.name, member.real_name, member.profile?.display_name, member.profile?.real_name]
    .some(name => name?.toLowerCase().includes(query));

export interface SlackDirectory {
  /** Resolves a sender for ingress; falls back to the bare ID when Slack refuses the lookup. */
  readonly loadChatUser: (userId: string) => Promise<ChatUser>;
  readonly listChatMembers: NonNullable<ChatPlatform['listChatMembers']>;
  readonly getUserProfile: NonNullable<ChatPlatform['getUserProfile']>;
  readonly getChatInfo: NonNullable<ChatPlatform['getChatInfo']>;
  readonly listEmoji: NonNullable<ChatPlatform['listEmoji']>;
  readonly invalidateEmoji: () => void;
}

/** Cached Slack user, channel, and emoji lookups. */
export const createSlackDirectory = (client: WebClient, logger: Logger): SlackDirectory => {
  const log = logger.withContext('slack');
  const lookupLimit = pLimit(USER_LOOKUP_CONCURRENCY);
  const users = new Map<string, { readonly expiresAtMs: number; readonly member: Promise<SlackMember> }>();
  let emoji: { readonly expiresAtMs: number; readonly entries: Promise<Record<string, string>> } | undefined;

  const loadMember = (userId: string): Promise<SlackMember> => {
    const cached = users.get(userId);
    if (cached && cached.expiresAtMs > Date.now()) return cached.member;
    const member = lookupLimit(async () => {
      const { user } = await client.users.info({ user: userId });
      if (!user) throw new Error(`Slack returned no user for ${userId}`);
      return user;
    });
    users.set(userId, { expiresAtMs: Date.now() + USER_CACHE_TTL_MS, member });
    member.catch(() => { users.delete(userId); });
    return member;
  };

  const loadChatUser = async (userId: string): Promise<ChatUser> => {
    let member: SlackMember;
    try {
      member = await loadMember(userId);
    } catch (error) {
      log.withError(error).withFields({ userId }).warn('Slack user lookup failed; using the bare user ID');
      return { id: userId, displayName: userId, isBot: false };
    }
    const role = memberRole(member);
    return {
      id: userId,
      displayName: memberName(member, userId),
      ...(member.name ? { username: member.name } : {}),
      isBot: member.is_bot ?? false,
      ...(role ? { role } : {}),
    };
  };

  const loadMemberIds = async (chatId: string): Promise<string[]> => {
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.conversations.members({
        channel: chatId,
        limit: PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      });
      ids.push(...(page.members ?? []));
      cursor = nonEmpty(page.response_metadata?.next_cursor);
    } while (cursor);
    return ids;
  };

  const loadMembers = async (ids: readonly string[]): Promise<Array<{ id: string; member: SlackMember }>> =>
    await Promise.all(ids.map(async id => ({ id, member: await loadMember(id) })));

  const listChatMembers: SlackDirectory['listChatMembers'] = async (chatId, options = {}) => {
    const { filter = 'recent', limit = DEFAULT_MEMBER_LIMIT, offset = 0 } = options;
    const ids = await loadMemberIds(chatId);

    if (filter === 'recent') {
      const page = await loadMembers(ids.slice(offset, offset + limit));
      const nextOffset = offset + page.length;
      const hasMore = nextOffset < ids.length;
      return {
        members: page.map(({ id, member }) => toMemberEntry(member, id)),
        totalCount: ids.length,
        hasMore,
        ...(hasMore ? { nextOffset } : {}),
      };
    }

    const query = options.query?.toLowerCase() ?? '';
    const matched = (await loadMembers(ids)).filter(({ member }) => {
      if (filter === 'admins') return memberRole(member) !== undefined;
      if (filter === 'bots') return member.is_bot === true;
      return matchesQuery(member, query);
    });
    const page = matched.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    const hasMore = nextOffset < matched.length;
    return {
      members: page.map(({ id, member }) => toMemberEntry(member, id)),
      totalCount: matched.length,
      hasMore,
      ...(hasMore ? { nextOffset } : {}),
    };
  };

  const findUserIdByName = async (username: string): Promise<string | undefined> => {
    const wanted = username.toLowerCase();
    let cursor: string | undefined;
    do {
      const page = await client.users.list({ limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) });
      const match = page.members?.find(member =>
        member.name?.toLowerCase() === wanted || member.profile?.display_name?.toLowerCase() === wanted);
      if (match?.id) return match.id;
      cursor = nonEmpty(page.response_metadata?.next_cursor);
    } while (cursor);
    return undefined;
  };

  const getUserProfile: SlackDirectory['getUserProfile'] = async (chatId, query) => {
    const userId = 'userId' in query ? query.userId : await findUserIdByName(query.username);
    if (userId === undefined) return null;

    let member: SlackMember;
    try {
      member = await loadMember(userId);
    } catch (error) {
      const code = getSlackErrorCode(error);
      if (code === 'user_not_found' || code === 'user_not_visible') return null;
      throw error;
    }
    const [{ profile }, memberIds] = await Promise.all([
      client.users.profile.get({ user: userId, include_labels: true }),
      loadMemberIds(chatId),
    ]);

    const status = [profile?.status_emoji, profile?.status_text].map(nonEmpty).filter(Boolean).join(' ');
    const about = [
      ...(profile?.title ? [`Title: ${profile.title}`] : []),
      ...(status ? [`Status: ${status}`] : []),
      ...(member.tz ? [`Timezone: ${member.tz}`] : []),
      ...Object.values(profile?.fields ?? {}).flatMap(field =>
        field.label && field.value ? [`${field.label}: ${field.value}`] : []),
    ].join('\n');
    const inChat = memberIds.includes(userId);
    const realName = nonEmpty(profile?.real_name);
    const entry = toMemberEntry(member, userId);
    return {
      userId,
      firstName: entry.firstName,
      ...(realName && realName !== entry.firstName ? { contactName: realName } : {}),
      ...(entry.username ? { username: entry.username } : {}),
      isBot: entry.isBot,
      ...(entry.isDeleted ? { isDeleted: true } : {}),
      ...(about ? { about } : {}),
      photos: [],
      currentChatMembership: { inChat, ...(inChat ? { role: entry.role } : {}) },
    } satisfies UserProfileDetail;
  };

  const getChatInfo: SlackDirectory['getChatInfo'] = async chatId => {
    const { channel } = await client.conversations.info({ channel: chatId, include_num_members: true });
    if (!channel) return null;
    // `properties` is returned by Slack but missing from the SDK's channel type.
    const canvasId = (channel as { properties?: { canvas?: { file_id?: string } } }).properties?.canvas?.file_id;
    const about = [
      ...(channel.topic?.value ? [`Topic: ${channel.topic.value}`] : []),
      ...(channel.purpose?.value ? [`Purpose: ${channel.purpose.value}`] : []),
      ...(canvasId ? [`Channel canvas ID: ${canvasId}`] : []),
    ].join('\n');
    return {
      chatId,
      kind: channel.is_mpim ? 'group' : 'channel',
      ...(channel.name ? { title: channel.name } : {}),
      ...(about ? { about } : {}),
      ...(channel.num_members !== undefined ? { memberCount: channel.num_members } : {}),
      pinnedMessages: [],
      botPermissions: {
        status: channel.is_member === false ? 'left' : 'member',
        isAdmin: false,
        canDeleteMessages: false,
        canBanUsers: false,
        canPinMessages: false,
        canInviteUsers: false,
        canChangeInfo: false,
        canManageTopics: false,
      },
    };
  };

  const loadEmoji = (): Promise<Record<string, string>> => {
    if (emoji && emoji.expiresAtMs > Date.now()) return emoji.entries;
    const entries = client.emoji.list().then(result => result.emoji ?? {});
    const loaded = { expiresAtMs: Date.now() + EMOJI_CACHE_TTL_MS, entries };
    emoji = loaded;
    entries.catch(() => { if (emoji === loaded) emoji = undefined; });
    return entries;
  };

  const listEmoji: SlackDirectory['listEmoji'] = async (options = {}): Promise<ListEmojiResult> => {
    const query = options.query?.toLowerCase();
    const matched = Object.entries(await loadEmoji())
      .filter(([name]) => query === undefined || name.toLowerCase().includes(query))
      .sort(([a], [b]) => a.localeCompare(b));
    const page = matched.slice(0, options.limit ?? DEFAULT_EMOJI_LIMIT);
    return {
      names: page.map(([name]) => name),
      aliases: Object.fromEntries(page.flatMap(([name, value]) =>
        value.startsWith('alias:') ? [[name, value.slice('alias:'.length)]] : [])),
      totalCount: matched.length,
      truncated: page.length < matched.length,
    };
  };

  return {
    loadChatUser,
    listChatMembers,
    getUserProfile,
    getChatInfo,
    listEmoji,
    invalidateEmoji: () => { emoji = undefined; },
  };
};
