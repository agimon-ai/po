import { describe, expect, it } from 'vitest';

import { approvalWithdrawView } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/approvalWithdrawView';

const result = (text: string, details: unknown) => ({ content: [{ type: 'text', text }], details });

describe('approvalWithdrawView', () => {
  it('names the outcome from the withdrawn detail, and none before a result', () => {
    expect(approvalWithdrawView({ id: 'a1' }, result('Withdrew a1.', { withdrawn: true }), '')).toEqual({
      approvalId: 'a1',
      outcome: 'withdrawn',
      message: 'Withdrew a1.',
    });
    expect(approvalWithdrawView({ id: 'a1' }, result('Not pending.', { withdrawn: false }), '').outcome).toBe(
      'not pending',
    );
    expect(approvalWithdrawView({ id: 'a1' }, null, 'partial')).toEqual({
      approvalId: 'a1',
      outcome: undefined,
      message: 'partial',
    });
  });
});
