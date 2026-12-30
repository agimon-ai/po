import type { PoPosition } from '@agimon-ai/po-core/hubChannel';
import { describe, expect, it } from 'vitest';

import { sessionIdentities } from '../../src/builders/server/sessionIdentities';

const position = (over: Partial<PoPosition>): PoPosition => ({
  id: 'p1',
  title: 'Director of Sales',
  workspaceId: 'w',
  role: 'lead',
  tenure: 1,
  tenureOpen: true,
  revision: 1,
  ...over,
});

describe('session identities', () => {
  it('joins a coordinator persona name and the position it fills', () => {
    const identities = sessionIdentities(
      [
        { sessionId: 'a', sessionProvenance: 'coordinator', coordinator: { profile: 'mira', name: ' Mira ' } },
        { sessionId: 'b', coordinator: { profile: 'ada', name: 'Ada' } },
      ],
      [position({ holderSessionId: 'a' }), position({ id: 'p2', title: 'Vacant role' })],
    );
    expect([...identities]).toEqual([
      ['a', { personaName: 'Mira', position: { id: 'p1', title: 'Director of Sales' } }],
    ]);
  });

  it('drops the position once its holder has no open tenure', () => {
    expect(sessionIdentities([], [position({ holderSessionId: 'a', tenureOpen: false })]).size).toBe(0);
  });
});
