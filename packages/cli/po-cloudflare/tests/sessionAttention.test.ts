import { describe, expect, it } from 'vitest';

import { mergeChildApprovalCount } from '../src/composition/sessionAttention';

describe('mergeChildApprovalCount', () => {
  it('leaves non-owner sessions unchanged', () => {
    const state = { isIdle: true, hasPendingMessages: false, awaitingInput: false, pendingApprovalCount: 1 };
    expect(mergeChildApprovalCount(state, false, 4)).toBe(state);
    expect(mergeChildApprovalCount(state, false, undefined)).toBe(state);
  });

  it('adds own and child approvals when both are known', () => {
    expect(
      mergeChildApprovalCount(
        { isIdle: true, hasPendingMessages: false, awaitingInput: false, pendingApprovalCount: 0 },
        true,
        0,
      ),
    ).toEqual({ isIdle: true, hasPendingMessages: false, awaitingInput: false, pendingApprovalCount: 0 });
    expect(
      mergeChildApprovalCount(
        { isIdle: true, hasPendingMessages: false, awaitingInput: true, pendingApprovalCount: 2 },
        true,
        3,
      ),
    ).toEqual({ isIdle: true, hasPendingMessages: false, awaitingInput: true, pendingApprovalCount: 5 });
  });

  it('preserves known positive approvals even when the other side is unknown', () => {
    expect(
      mergeChildApprovalCount(
        { isIdle: true, hasPendingMessages: false, awaitingInput: false, pendingApprovalCount: 2 },
        true,
        undefined,
      ),
    ).toEqual({ isIdle: true, hasPendingMessages: false, awaitingInput: false, pendingApprovalCount: 2 });
    expect(mergeChildApprovalCount({ isIdle: true, hasPendingMessages: false, awaitingInput: false }, true, 3)).toEqual(
      { isIdle: true, hasPendingMessages: false, awaitingInput: false, pendingApprovalCount: 3 },
    );
  });

  it('omits pendingApprovalCount instead of implying safe when either side is unknown and none are positive', () => {
    expect(
      mergeChildApprovalCount(
        { isIdle: true, hasPendingMessages: false, awaitingInput: false, pendingApprovalCount: 0 },
        true,
        undefined,
      ),
    ).toEqual({ isIdle: true, hasPendingMessages: false, awaitingInput: false });
    expect(mergeChildApprovalCount({ isIdle: true, hasPendingMessages: false, awaitingInput: false }, true, 0)).toEqual(
      { isIdle: true, hasPendingMessages: false, awaitingInput: false },
    );
    expect(
      mergeChildApprovalCount({ isIdle: true, hasPendingMessages: false, awaitingInput: false }, true, undefined),
    ).toEqual({ isIdle: true, hasPendingMessages: false, awaitingInput: false });
  });

  it('treats negative or non-integer counts as unknown', () => {
    expect(
      mergeChildApprovalCount(
        { isIdle: true, hasPendingMessages: false, awaitingInput: false, pendingApprovalCount: -1 },
        true,
        0,
      ),
    ).toEqual({ isIdle: true, hasPendingMessages: false, awaitingInput: false });
    expect(
      mergeChildApprovalCount(
        { isIdle: true, hasPendingMessages: false, awaitingInput: false, pendingApprovalCount: 0 },
        true,
        1.5,
      ),
    ).toEqual({ isIdle: true, hasPendingMessages: false, awaitingInput: false });
  });
});
