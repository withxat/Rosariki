import sharp from 'sharp';
import { describe, expect, it } from 'vitest';

import { stitchFrameStrip } from './thumbnail';

describe('stitchFrameStrip', () => {
  it('puts a single transparent frame on white so black artwork stays visible', async () => {
    const dot = await sharp({ create: { width: 16, height: 16, channels: 4, background: '#000000' } }).png().toBuffer();
    const frame = await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: dot, left: 24, top: 24 }])
      .png()
      .toBuffer();

    const { data } = await stitchFrameStrip([frame]);
    const { data: pixels, info } = await sharp(data).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const redAt = (x: number, y: number) => pixels[(y * info.width + x) * info.channels]!;
    expect(redAt(4, 4)).toBeGreaterThan(240);
    expect(redAt(32, 32)).toBeLessThan(15);
  });
});
