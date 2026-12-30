import { describe, expect, it } from 'vitest';

import { createWebNamespace } from '../../../src/services/webNamespace';

describe('namespace access declaration', () => {
  it('declares its caller contract', () => {
    const namespace = createWebNamespace({} as never);
    expect(namespace.portable).toBe(true);
    expect(namespace.access).toEqual({
      childScope: 'session-only',
      effect: 'read',
      members: {
        search: { effect: 'read', forkReadonly: true },
        open: { effect: 'read', forkReadonly: true },
      },
    });
  });
});
