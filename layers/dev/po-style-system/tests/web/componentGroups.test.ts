import { describe, expect, it } from 'vitest';

import { componentGroups } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/styleSystemBrowser';

const component = (title: string) => ({
  title,
  storyPath: `${title}.stories.tsx`,
  tags: [],
  exports: [],
  shared: false,
});

describe('component groups', () => {
  it('groups by the first title segment in name order, keeps catalog order inside, and drops the prefix', () => {
    const groups = componentGroups([
      component('Browser/Design/Browser (native)'),
      component('Approval/HomeApprovals'),
      component('Approval/ApprovalActivitySection'),
      component('Loose'),
    ]);
    expect(groups.map((entry) => entry.group)).toEqual(['Approval', 'Browser', 'Other']);
    expect(groups[0]!.items.map((entry) => entry.label)).toEqual(['HomeApprovals', 'ApprovalActivitySection']);
    expect(groups[1]!.items[0]!.label).toBe('Design/Browser (native)');
    expect(groups[2]!.items[0]!.label).toBe('Loose');
  });
});
