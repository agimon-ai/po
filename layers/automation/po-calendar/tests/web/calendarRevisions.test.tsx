import { setHubRevisions } from '@agimon-ai/po-core/web';
import { act } from 'react';
import { expect, it } from 'vitest';

import { useCalendarRevisions } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/calendarRevision.native';
import { render } from './calendarDom';

it('raises one combined revision when only B changes, and ignores computers outside the calendar', () => {
  const seen: number[] = [];
  function Probe() {
    seen.push(useCalendarRevisions(['pair-a', 'pair-b']));
    return null;
  }
  render(<Probe />);
  const first = seen.at(-1)!;
  act(() => setHubRevisions('pair-c', { 'pair-c/host:calendar': 4 }));
  expect(seen.at(-1)).toBe(first);
  act(() => setHubRevisions('pair-b', { 'pair-b/host:calendar': 1 }));
  expect(seen.at(-1)).toBe(first + 1);
});
