import { beforeEach, describe, expect, it, vi } from 'vitest';

import { parsePoHarnessMetadata } from '../src/exports/harnessMetadata';

describe('parsePoHarnessMetadata', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('parses the display fields from a harness environment', () => {
    expect(
      parsePoHarnessMetadata({
        PO_ROOT: '/repo/atlas',
        PO_PRESET: 'dev',
        PO_DOMAINS: 'development, qa',
        PO_LAYERS: 'guardrails, vibe-lint',
        PO_PROFILE: 'product-agiflow',
      }),
    ).toEqual({
      root: '/repo/atlas',
      preset: 'dev',
      domains: ['development', 'qa'],
      layers: ['guardrails', 'vibe-lint'],
      profile: 'product-agiflow',
    });
  });

  it('does not adopt host metadata without an admitted environment', () => {
    vi.stubEnv('PO_PRESET', 'host');
    try {
      expect(parsePoHarnessMetadata()).toEqual(parsePoHarnessMetadata({}));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('uses safe display defaults for an unmanaged Pi session', () => {
    expect(parsePoHarnessMetadata({})).toEqual({
      root: undefined,
      preset: 'copilot',
      domains: [],
      layers: [],
      profile: undefined,
    });
  });
});
