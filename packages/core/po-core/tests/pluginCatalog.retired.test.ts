import { describe, expect, it } from 'vitest';

import curated from '../../../../scripts/po-plugin-catalog.json';
import { pluginCatalogSchema } from '../src/schemas/pluginCatalog';

describe('plugin catalog retired tiers', () => {
  it('rejects the retired minor tier', () => {
    const result = pluginCatalogSchema.safeParse({ ...curated, packageTiers: { '@agimon-ai/po-plan': 'minor' } });
    expect(result.success).toBe(false);
  });
});
