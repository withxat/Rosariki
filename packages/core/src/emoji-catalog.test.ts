import type { MediaDescription, PlatformEmoji } from '@cahciua/contracts';
import { createLogg } from '@guiiai/logg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createEmojiCatalog } from './emoji-catalog';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

describe('createEmojiCatalog', () => {
  const looks: Record<string, string> = {
    '猫mao': ' Orange cat\nwaving; happy ',
    'pin': 'Map location marker',
    'nb': 'Panda with text 太强了, impressed and happy',
  };
  let stored: Map<string, MediaDescription>;
  let emoji: PlatformEmoji[];
  let call: ReturnType<typeof vi.fn<(params: { system: string }) => Promise<string>>>;

  const create = () => createEmojiCatalog({
    listEmoji: async () => emoji,
    vision: { model: 'v', call },
    lookupDescription: hash => stored.get(hash) ?? null,
    persistDescription: record => { stored.set(record.hash, record); },
    logger: createLogg('emoji-test'),
  });

  beforeEach(() => {
    stored = new Map();
    emoji = [
      { name: 'broken', imageUrl: 'https://e/broken.png' },
      { name: 'nb', imageUrl: 'https://e/nb.png' },
      { name: 'pin', imageUrl: 'https://e/pin.png' },
      { name: 'shipit', aliasFor: 'squirrel' },
      { name: '猫mao', imageUrl: 'https://e/cat-1.png' },
    ];
    call = vi.fn(async ({ system }) => looks[/:(\S+):`/.exec(system)![1]!]!);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('broken')
      ? new Response('', { status: 404 })
      : new Response(new Uint8Array(PNG), { headers: { 'content-type': 'image/png' } })));
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  it('finds emoji by name or by what the image shows, best match first', async () => {
    const catalog = create();
    await catalog.describeNew();
    const find = async (query: string, limit = 10) => (await catalog.search({ query, limit })).matches.map(match => match.name);
    expect(await find('cat')).toEqual(['猫mao']); // not `location`
    expect(await find('happy, cat')).toEqual(['猫mao', 'nb']);
    expect(await find('太强')).toEqual(['nb']);
    expect(await find('squirrel')).toEqual(['shipit']);
    expect(await find('broken')).toEqual(['broken']);
    expect(await catalog.search({ query: 'happy', limit: 1 })).toEqual({
      matches: [{ name: 'nb', description: looks.nb }],
      matchCount: 2,
      totalCount: 5,
    });
  });

  it('looks at each image once across restarts, and again after it is replaced', async () => {
    await create().describeNew();
    await create().describeNew();
    expect(call).toHaveBeenCalledTimes(3);
    emoji = emoji.map(entry => (entry.name === '猫mao' ? { ...entry, imageUrl: 'https://e/cat-2.png' } : entry));
    await create().describeNew();
    expect(call).toHaveBeenCalledTimes(4);
  });
});
