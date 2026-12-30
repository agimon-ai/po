import { describe, expect, it } from 'vitest';

import { defineOnboarding } from '../src/extensions/webPlugin';
import { parseOnboarding } from '../src/web/schemas/onboarding';

const file = defineOnboarding({
  component: () => null,
  status: async () => ({ state: 'needs-setup' }),
});
const contribution = { id: 'setup', ...file };

describe('onboarding', () => {
  it('accepts a routed declaration and defaults activation without running status', () => {
    expect(parseOnboarding(contribution)).toEqual({ ...contribution, activation: 'before-setup' });
    expect(parseOnboarding({ ...contribution, activation: 'after-setup' })?.activation).toBe('after-setup');
  });

  it.each([
    null,
    {},
    { ...contribution, id: '../setup' },
    { ...contribution, status: true },
    { ...contribution, component: 'div' },
    { ...contribution, activation: 'optional' },
  ])('drops malformed contributions without throwing', (value) => {
    expect(parseOnboarding(value)).toBeUndefined();
  });

  it('accepts memo and forwardRef components on either platform', () => {
    for (const kind of ['react.memo', 'react.forward_ref']) {
      expect(parseOnboarding({ ...contribution, component: { $$typeof: Symbol.for(kind) } })).toBeDefined();
    }
  });
});
