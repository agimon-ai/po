import { describe, expect, it } from 'vitest';

import { teamAskRequestId } from '../../src/services/nativeTeamChannel';

describe('teamAskRequestId', () => {
  it('prefixes an ask id with team-ask', () => {
    expect(teamAskRequestId('m1:op1')).toBe('team-ask:m1:op1');
  });
  it('is stable when applied twice', () => {
    expect(teamAskRequestId(teamAskRequestId('x'))).toBe('team-ask:x');
  });
});
