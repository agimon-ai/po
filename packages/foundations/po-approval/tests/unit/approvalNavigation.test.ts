import { describe, expect, it, vi } from 'vitest';

import { approvalSessionOpener } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalNavigation';

describe('approvalSessionOpener', () => {
  it("opens Home's approval session straight into its Approval group when the host routes destinations", () => {
    const openSession = vi.fn();
    approvalSessionOpener(openSession, true)!('host/s1');
    expect(openSession).toHaveBeenCalledWith('host/s1', { destination: 'approval' });
  });

  it('opens the session plainly on a host without session destinations', () => {
    const openSession = vi.fn();
    approvalSessionOpener(openSession, undefined)!('host/s1');
    expect(openSession).toHaveBeenCalledWith('host/s1', undefined);
  });

  it('offers no opener without host navigation', () => {
    expect(approvalSessionOpener(undefined, true)).toBeUndefined();
  });
});
