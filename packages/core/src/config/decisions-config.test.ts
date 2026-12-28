import { describe, expect, it } from 'vitest';

import { parseConfig } from './config';

const baseConfig = () => ({
  models: {
    primary: {
      apiBaseUrl: 'https://example.test/v1',
      apiKey: 'k',
      model: 'gpt-main',
      apiFormat: 'responses',
    },
    dec: {
      apiBaseUrl: 'https://example.test/v1',
      apiKey: 'k',
      model: 'gpt-6-luna-decisions',
      apiFormat: 'decisions',
      enablePromptCacheKey: true,
    },
    sysone: {
      apiBaseUrl: 'https://example.test/v1',
      apiKey: 'k',
      model: 'microsoft-decision-1-1',
      apiFormat: 'systemone',
      enableLongContext: true,
    },
  },
  telegram: { botToken: 't', apiId: 1, apiHash: 'h' },
  runtime: { writeFile: ['cat'], readFile: ['cat'] },
  chats: {
    '-1001': {
      probe: { model: 'dec' },
      sendGuard: { model: 'sysone', maxRejectionsPerTurn: 2 },
    },
  },
});

describe('decisions / systemone and sendGuard config validation', () => {
  it('parses decisions and systemone endpoints for probe and sendGuard with defaults', () => {
    const cfg = parseConfig(baseConfig());
    const chat = cfg.chats.get('-1001')!;
    expect(chat.probe.model).toMatchObject({
      apiFormat: 'decisions',
      model: 'gpt-6-luna-decisions',
      enablePromptCacheKey: true,
    });
    expect(chat.sendGuard).toMatchObject({
      maxRejectionsPerTurn: 2,
      model: {
        apiFormat: 'systemone',
        model: 'microsoft-decision-1-1',
        enableLongContext: true,
      },
    });

    const withDefaultCap = baseConfig();
    withDefaultCap.chats['-1001'].sendGuard = { model: 'dec' } as never;
    const cfg2 = parseConfig(withDefaultCap);
    expect(cfg2.chats.get('-1001')!.sendGuard?.maxRejectionsPerTurn).toBe(1);
  });

  it('rejects decision-only endpoints on generative roles and enforces imageToText when sendGuard caps images', () => {
    const badPrimary = baseConfig();
    (badPrimary.chats['-1001'] as Record<string, unknown>).primary = { model: 'dec' };
    expect(() => parseConfig(badPrimary)).toThrow(/only supports decision roles/);

    const badImg = baseConfig();
    (badImg.chats['-1001'] as Record<string, unknown>).imageToText = { model: 'sysone' };
    expect(() => parseConfig(badImg)).toThrow(/only supports decision roles/);

    const badSummary = { ...baseConfig(), stickerPacks: { summaryModel: 'dec' } };
    expect(() => parseConfig(badSummary)).toThrow(/only supports decision roles/);

    const cappedGuard = baseConfig();
    (cappedGuard.models.sysone as Record<string, unknown>).images = { maxCount: 4, format: 'jpeg', quality: 85 };
    expect(() => parseConfig(cappedGuard)).toThrow(/imageToText must be configured.*sendGuard/);

    const badWebpDec = baseConfig();
    (badWebpDec.models.dec as Record<string, unknown>).images = { format: 'webp', quality: 80 };
    expect(() => parseConfig(badWebpDec)).toThrow();

    const badWebpSysOne = baseConfig();
    (badWebpSysOne.models.sysone as Record<string, unknown>).images = { format: 'webp' };
    expect(() => parseConfig(badWebpSysOne)).toThrow();
  });

  it('validates openai-images endpoints, site-level imageGen descriptions, and role restrictions', () => {
    const raw = {
      ...baseConfig(),
      models: {
        ...baseConfig().models,
        nano: {
          apiBaseUrl: 'https://generativelanguage.googleapis.com',
          apiKey: 'gk',
          model: 'gemini-3.1-flash-image-preview',
          apiFormat: 'gemini-generate-content',
        },
        gptImg: {
          apiBaseUrl: 'https://example.test/v1',
          apiKey: 'ok',
          model: 'gpt-image-2.6',
          apiFormat: 'openai-images',
        },
      },
      chats: {
        '-1001': {
          probe: { model: 'dec' },
          tools: {
            imageGen: [
              { model: 'nano', description: 'Fast multi-turn image editor' },
              { model: 'gptImg', description: 'Strong typography & transparent cutouts' },
            ],
          },
        },
      },
    };

    const parsed = parseConfig(raw);
    const chat = parsed.chats.get('-1001')!;
    expect(chat.imageGen?.map(m => [m.key, m.endpoint.apiFormat, m.description])).toEqual([
      ['nano', 'gemini-generate-content', 'Fast multi-turn image editor'],
      ['gptImg', 'openai-images', 'Strong typography & transparent cutouts'],
    ]);

    // Rejects model-level description on models.entries.* (descriptions belong at site config).
    const badModelDesc = structuredClone(raw);
    (badModelDesc.models.nano as Record<string, unknown>).description = 'Should not live on model entry';
    expect(() => parseConfig(badModelDesc)).toThrow();

    // Rejects duplicate tools.imageGen model entries.
    const dupImageGen = structuredClone(raw);
    dupImageGen.chats['-1001'].tools.imageGen.push({ model: 'nano', description: 'Duplicate' });
    expect(() => parseConfig(dupImageGen)).toThrow(/duplicate tools\.imageGen model/);

    // Rejects openai-images on primary, probe, sendGuard, imageToText, and stickerPacks.summaryModel.
    const badPrimary = structuredClone(raw);
    (badPrimary.chats['-1001'] as Record<string, unknown>).primary = { model: 'gptImg' };
    expect(() => parseConfig(badPrimary)).toThrow(/only supports tools\.imageGen/);

    const badProbe = structuredClone(raw);
    badProbe.chats['-1001'].probe = { model: 'gptImg' };
    expect(() => parseConfig(badProbe)).toThrow(/only supports tools\.imageGen/);

    const badGuard = structuredClone(raw);
    (badGuard.chats['-1001'] as Record<string, unknown>).sendGuard = { model: 'gptImg' };
    expect(() => parseConfig(badGuard)).toThrow(/only supports tools\.imageGen/);

    const badImgToText = structuredClone(raw);
    (badImgToText.chats['-1001'] as Record<string, unknown>).imageToText = { model: 'gptImg' };
    expect(() => parseConfig(badImgToText)).toThrow(/only supports tools\.imageGen/);

    const badSummary = { ...structuredClone(raw), stickerPacks: { summaryModel: 'gptImg' } };
    expect(() => parseConfig(badSummary)).toThrow(/only supports tools\.imageGen/);

    // Rejects non-image-gen protocols inside tools.imageGen.
    const badImageGen = structuredClone(raw);
    badImageGen.chats['-1001'].tools.imageGen = [{ model: 'primary', description: 'Wrong format' }];
    expect(() => parseConfig(badImageGen)).toThrow(/not an image generation protocol/);
  });
});
