import { describe, expect, it } from 'vitest';

import { findRetiredSessionEntries, PO_CONTEXT_ENTRY_TYPE } from '../../../src/services/contextProjection';

const context = (selection: Record<string, unknown>) => ({
  type: 'custom',
  customType: PO_CONTEXT_ENTRY_TYPE,
  data: { selection },
});

describe('findRetiredSessionEntries', () => {
  it('flags a newest selection saved with majorMode', () => {
    expect(findRetiredSessionEntries([context({ majorMode: 'copilot', domains: [] })])).toBe(true);
  });

  it('ignores an old entry once a current selection follows it', () => {
    expect(
      findRetiredSessionEntries([
        context({ majorMode: 'copilot', domains: [] }),
        context({ preset: 'copilot', domains: [] }),
      ]),
    ).toBe(false);
  });

  it('ignores sessions with no saved selection', () => {
    expect(findRetiredSessionEntries([{ type: 'message' }])).toBe(false);
  });
});
