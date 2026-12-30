import { imageCacheKey, plainPrompt, retryTransient } from '@cahciua/contracts';
import type { ChatPlatform, EmojiSearch, MediaDescription, PlatformEmoji } from '@cahciua/contracts';
import { extractFrames, stitchFrameStrip } from '@cahciua/media';
import type { VisionModelCaller } from '@cahciua/media';
import { renderEmojiDescriptionPrompt } from '@cahciua/prompts';
import type { Logger } from '@guiiai/logg';
import pLimit from 'p-limit';

const DESCRIBE_CONCURRENCY = 12;
const MAX_FRAMES = 3;
const FRAME_EDGE = 128;

export interface EmojiCatalogDeps {
  readonly listEmoji: NonNullable<ChatPlatform['listEmoji']>;
  /** Without a vision model, emoji are searchable by name only. */
  readonly vision?: VisionModelCaller;
  readonly lookupDescription: (hash: string) => MediaDescription | null;
  readonly persistDescription: (record: MediaDescription) => void;
  readonly logger: Logger;
}

export interface EmojiCatalog {
  readonly search: EmojiSearch;
  /** Describes emoji not looked at yet; resolves when the pass ends and never rejects. */
  readonly describeNew: () => Promise<void>;
  readonly stop: () => void;
}

// The URL changes whenever the image does, so described emoji need no download.
const descriptionKey = (imageUrl: string): string => imageCacheKey(Buffer.from(`emoji:${imageUrl}`));

/** Latin terms match at word starts (`cat` finds `cats`, not `location`); CJK has no word boundaries. */
const termMatcher = (term: string): (text: string) => boolean => {
  if (!/^[a-z0-9]+$/.test(term)) return text => text.includes(term);
  const pattern = new RegExp(`(?<![a-z0-9])${term}`);
  return text => pattern.test(text);
};

/** Lets the model find workspace custom emoji by meaning, looking at each image only once. */
export const createEmojiCatalog = (deps: EmojiCatalogDeps): EmojiCatalog => {
  const { listEmoji, vision } = deps;
  const log = deps.logger.withContext('emoji');
  const stopController = new AbortController();
  const { signal } = stopController;
  /** Failures are retried on the next start, not on every search. */
  const failedKeys = new Set<string>();
  let pass: Promise<void> | undefined;

  const describe = async (name: string, imageUrl: string, caller: VisionModelCaller): Promise<string> => {
    const response = await fetch(imageUrl, { signal });
    if (!response.ok)
      throw Object.assign(new Error(`Emoji download failed (HTTP ${response.status})`), { status: response.status });
    const buffer = Buffer.from(await response.arrayBuffer());
    const frames = response.headers.get('content-type')?.startsWith('image/gif')
      ? (await extractFrames(buffer, { type: 'animation', mimeType: 'image/gif' }, MAX_FRAMES, signal)).frames
      : [buffer];
    const { data } = await stitchFrameStrip(frames, { frameMaxEdge: FRAME_EDGE });
    const text = await caller.call({
      system: await renderEmojiDescriptionPrompt({ name, animated: frames.length > 1 }),
      prompt: plainPrompt([{ kind: 'image', data, mimeType: 'image/webp' }, { kind: 'text', text: 'Describe this emoji.' }]),
      signal,
      label: 'emoji-description',
    });
    const description = text.replace(/\s+/g, ' ').trim();
    if (description.length === 0) throw new Error('Emoji description is empty');
    return description;
  };

  const runPass = async (caller: VisionModelCaller): Promise<void> => {
    let emoji: readonly PlatformEmoji[];
    try {
      emoji = await listEmoji();
    } catch (error) {
      log.withError(error).warn('Custom emoji list is unavailable');
      return;
    }
    const limit = pLimit(DESCRIBE_CONCURRENCY);
    let described = 0;
    let failed = 0;
    let lastError: unknown;
    await Promise.all(emoji.map(async ({ name, imageUrl }) => {
      if (imageUrl === undefined) return;
      const hash = descriptionKey(imageUrl);
      if (failedKeys.has(hash) || deps.lookupDescription(hash)) return;
      try {
        const altText = await limit(async () => await retryTransient(
          () => describe(name, imageUrl, caller),
          { signal },
        ));
        signal.throwIfAborted();
        deps.persistDescription({ hash, altText });
        described++;
      } catch (error) {
        failedKeys.add(hash);
        failed++;
        lastError = error;
      }
    }));
    if (signal.aborted) return;
    if (failed > 0)
      log.withError(lastError).withFields({ failed }).warn('Some custom emoji could not be described; they stay searchable by name');
    if (described > 0) log.withFields({ total: emoji.length, described }).log('Described custom emoji');
  };

  const describeNew = (): Promise<void> => {
    if (!vision || signal.aborted) return Promise.resolve();
    return pass ??= runPass(vision).finally(() => { pass = undefined; });
  };

  return {
    search: async ({ query, limit }) => {
      const emoji = await listEmoji();
      void describeNew();
      const matchers = [...new Set(query?.toLowerCase().split(/[\s,，、]+/).filter(Boolean))].map(termMatcher);
      const ranked = emoji
        .map(({ name, aliasFor, imageUrl }) => {
          const description = imageUrl !== undefined ? deps.lookupDescription(descriptionKey(imageUrl))?.altText : undefined;
          const text = `${name} ${aliasFor ?? ''} ${description ?? ''}`.toLowerCase();
          return {
            match: { name, ...(aliasFor !== undefined ? { aliasFor } : {}), ...(description !== undefined ? { description } : {}) },
            score: matchers.filter(matches => matches(text)).length,
          };
        })
        .filter(({ score }) => matchers.length === 0 || score > 0)
        .sort((a, b) => b.score - a.score);
      return { matches: ranked.slice(0, limit).map(({ match }) => match), matchCount: ranked.length, totalCount: emoji.length };
    },
    describeNew,
    stop: () => { stopController.abort(); },
  };
};
