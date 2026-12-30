import { describe, expect, it } from 'vitest';

import { createSkillNamespace } from '../../src/services/skillNamespace';

describe('namespace access declaration', () => {
  it('declares its caller contract', () => {
    const namespace = createSkillNamespace({} as never, {} as never, {} as never);
    expect(namespace.portable).toBe(true);
    expect(namespace.access).toEqual({
      childScope: 'session-only',
      effect: 'read',
      members: {
        search: { effect: 'read', forkReadonly: true },
        load: { effect: 'read', forkReadonly: true },
      },
    });
  });
});
