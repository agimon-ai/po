import { describe, expect, it } from 'vitest';

import { packageConfigSchema } from '../../src/schemas/packageConfig';

describe('the vibe-lint package config', () => {
  it('still accepts a config written for the earlier release, whose maxTokens is now ignored', () => {
    // A rejected config throws in the session root and turns vibe-lint off for the whole session.
    expect(packageConfigSchema.parse({ reviewConcurrency: 3, reviewTimeoutMs: 120000, maxTokens: 4096 })).toMatchObject(
      {
        reviewConcurrency: 3,
        reviewTimeoutMs: 120000,
      },
    );
  });

  it('still rejects keys it never knew', () => {
    expect(() => packageConfigSchema.parse({ reviewConcurency: 3 })).toThrow();
  });
});
