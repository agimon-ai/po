import { describe, expect, it } from 'vitest';

import { createLogsinkNamespace } from '../../src/services/logsinkNamespace';

describe('namespace access declaration', () => {
  it('declares its caller contract', () => {
    const namespace = createLogsinkNamespace({} as never);
    expect(namespace.access).toEqual({
      caller: 'any',
      childScope: 'session-only',
      effect: 'read',
      members: { linkedIssueSummary: { effect: 'read', forkReadonly: 'steering' } },
    });
  });
});
