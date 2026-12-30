import { describe, expect, it } from 'vitest';

import { createHistoryNamespace } from '../../../src/services/historyNamespace';

describe('namespace access declaration', () => {
  it('declares its caller contract', () => {
    const namespace = createHistoryNamespace({} as never);
    expect(namespace.access).toEqual({
      caller: 'any',
      childScope: 'session-only',
      effect: 'read',
      members: {
        tags: { effect: 'read', forkReadonly: true },
        subagents: { effect: 'read', forkReadonly: true },
        search: { effect: 'read', forkReadonly: true },
        read: { effect: 'read', forkReadonly: true },
        around: { effect: 'read', forkReadonly: true },
      },
    });
  });
});
