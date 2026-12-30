import { describe, expect, it, vi } from 'vitest';

import runnersLeaderBinding from '../../src/extensions/workspaces/sessions/(frontend)/leader/runners.web';

describe('runners SPC r l leader binding', () => {
  it('opens the Runners transient tab on SPC r l', () => {
    expect(runnersLeaderBinding.path.map((segment) => segment.key)).toEqual(['r', 'l']);
    const openTransientTab = vi.fn();
    expect('run' in runnersLeaderBinding).toBe(true);
    if ('run' in runnersLeaderBinding) runnersLeaderBinding.run({ openTransientTab } as never);
    expect(openTransientTab).toHaveBeenCalledWith(expect.objectContaining({ id: 'runner-runs', label: 'runners' }));
  });
});
