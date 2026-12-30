import { expect, it, vi } from 'vitest';

import nativeGroup from '../../src/extensions/workspaces/sessions/(frontend)/activity-group/computer-use.native';
import { COMPUTER_USE_STATUS_KEY } from '../../src/types/computerUseApi';

vi.mock('@agimon-ai/po-native-components', () => ({ MonitorIcon: () => null }));
it('offers native Activity without requiring a Desktop client or a navigation shortcut', () => {
  expect(nativeGroup).toMatchObject({
    name: 'computer-use',
    statusKey: COMPUTER_USE_STATUS_KEY,
    hideWhenEmpty: true,
    marksBackgroundWork: false,
  });
  expect(nativeGroup.desktopOnly).not.toBe(true);
  expect(nativeGroup).not.toHaveProperty('transientTab');
});
