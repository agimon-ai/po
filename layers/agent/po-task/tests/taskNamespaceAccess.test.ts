import { describe, expect, it } from 'vitest';

import { createTaskNamespace } from '../src/services/taskNamespace';

describe('namespace access declaration', () => {
  it('declares its caller contract', () => {
    const namespace = createTaskNamespace({} as never);
    expect(namespace.access).toMatchObject({ caller: 'any', childScope: 'session-only', effect: 'read' });
    for (const member of [
      'upsert',
      'delete',
      'clear',
      'assign',
      'cancel',
      'recordReview',
      'verify',
      'reassign',
      'cancelObligation',
    ])
      expect(namespace.access?.members?.[member]).toEqual({ caller: 'main', effect: 'session' });
    for (const member of ['snapshot', 'get', 'active', 'search', 'reviewStanding', 'list'])
      expect(namespace.access?.members?.[member]).toEqual({ effect: 'read', forkReadonly: true });
  });
});
