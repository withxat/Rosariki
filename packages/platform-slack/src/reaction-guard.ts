export interface ReactionGuard {
  /** Returns the message already reacted to when `senderId` got a reaction on another message recently. */
  readonly findRecent: (chatId: string, senderId: string, messageId: string) => string | undefined;
  readonly record: (chatId: string, senderId: string, messageId: string) => void;
}

const DEFAULT_WINDOW_MS = 120_000;

/** Limits the bot to one reacted message per sender within a burst. */
export const createReactionGuard = (windowMs = DEFAULT_WINDOW_MS): ReactionGuard => {
  const recent = new Map<string, { readonly messageId: string; readonly atMs: number }>();
  const keyOf = (chatId: string, senderId: string): string => `${chatId}:${senderId}`;

  return {
    findRecent: (chatId, senderId, messageId) => {
      const prior = recent.get(keyOf(chatId, senderId));
      if (!prior || prior.messageId === messageId || Date.now() - prior.atMs > windowMs) return undefined;
      return prior.messageId;
    },
    record: (chatId, senderId, messageId) => {
      recent.set(keyOf(chatId, senderId), { messageId, atMs: Date.now() });
    },
  };
};
