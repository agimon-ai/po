import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { describe, expect, it } from 'vitest';

import {
  imageFeedbackPanel,
  imageFeedbackSlot,
  inlineImageData,
} from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/imageFeedback';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6cZkAAAAASUVORK5CYII=';

describe('image viewer trust boundary', () => {
  it('accepts bounded inline PNGs but never URLs, invalid bytes, or oversized data', () => {
    expect(inlineImageData(`data:image/png;base64,${png}`)).toBe(png);
    for (const src of [
      undefined,
      'https://example.com/image.png',
      'data:image/svg+xml;base64,PHN2Zz4=',
      'data:image/png;base64,cG5n',
      'data:image/png;base64,%%%',
    ]) {
      expect(inlineImageData(src)).toBeUndefined();
    }
    expect(inlineImageData(`data:image/png;base64,${'A'.repeat(28_000_000)}`)).toBeUndefined();
  });
  it('discovers only the supported optional author panel contract', () => {
    const panel = () => null;
    expect(imageFeedbackSlot.parse({ version: 1, panel })).toEqual({ version: 1, panel });
    expect(imageFeedbackSlot.parse({ version: 2, panel })).toBeNull();
    expect(imageFeedbackSlot.parse({ version: 1, panel: 'wrong' })).toBeNull();
    expect(imageFeedbackSlot.parse(null)).toBeNull();
  });

  it('uses the contributed author panel regardless of active modes', () => {
    const panel = () => null;
    const props = {
      activeModes: [],
      slotData: () => [{ pluginId: 'author', id: 'author', order: 0, data: { version: 1, panel } }],
    } as unknown as WebPluginSlotProps;
    expect(imageFeedbackPanel(props)).toBe(panel);
  });
});
