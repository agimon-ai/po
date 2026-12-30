import type { TransientTab } from '@agimon-ai/po-core/web';
import { afterEach, expect, it } from 'vitest';

import { dropTransientTabs, openTransientTab, transientTabsStore } from '../../src/web/stores/transientTabsStore';

const panel = () => null;
const tab = (reveal?: TransientTab['reveal']): TransientTab => ({
  id: 'file-edit-preview-runtime',
  label: 'runtime.ts',
  panel,
  ...(reveal === undefined ? {} : { reveal }),
});

afterEach(() => dropTransientTabs('s1'));

it('opens a :line link in an open file tab at the new line, and keeps the tab for the same line or none', () => {
  const first = tab({ line: 10 });
  openTransientTab('s1', first);
  openTransientTab('s1', tab({ line: 10 }));
  openTransientTab('s1', tab());
  expect(transientTabsStore.state.s1).toEqual([first]);
  const moved = tab({ line: 130, column: 4 });
  openTransientTab('s1', moved);
  expect(transientTabsStore.state.s1).toEqual([moved]);
});
