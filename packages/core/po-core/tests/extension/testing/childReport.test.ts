import { describe, expect, it } from 'vitest';

import { CALENDAR_OCCURRENCE_SESSION_PROVENANCE, reportsToParent } from '../../../src/schemas/childReport';

describe('reportsToParent', () => {
  it('covers parent-linked children except engine-driven ones', () => {
    for (const provenance of [undefined, 'calendar', 'workflow-session', 'worktree'])
      expect(reportsToParent({ parentSessionId: 'p', provenance })).toBe(true);
    for (const provenance of [CALENDAR_OCCURRENCE_SESSION_PROVENANCE, 'workflow', 'remote-conversation', 'subagent'])
      expect(reportsToParent({ parentSessionId: 'p', provenance })).toBe(false);
    expect(reportsToParent({ provenance: 'calendar' })).toBe(false);
    expect(reportsToParent(undefined)).toBe(false);
  });
});
