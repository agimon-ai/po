import { describe, expect, it } from 'vitest';

import * as env from '../../src/exports/env';
import * as registry from '../../src/services/runtimeRegistry';

describe('native Team runtime registry', () => {
  it('accepts only the native default', () => {
    expect(registry.isPiRuntime(undefined)).toBe(true);
    expect(registry.isPiRuntime('pi')).toBe(true);
    for (const runtime of ['claude', 'codex', 'antigravity', 'custom']) {
      expect(registry.isPiRuntime(runtime)).toBe(false);
    }
  });
  it('does not export external runtime launch or binary override helpers', () => {
    expect(Object.keys(registry)).toEqual(['isPiRuntime']);
    expect(env).not.toHaveProperty('runtimeBinaryEnvVar');
  });
});
