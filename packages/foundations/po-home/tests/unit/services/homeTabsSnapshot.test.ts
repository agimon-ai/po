import { expect, it } from 'vitest';

import { homeTabsSnapshot } from '../../../src/services/homeTabsSnapshot';

const widget = { title: 'A', column: 'main', content: { type: 'text', text: 'ok' }, updatedAt: 1 } as const;
const service = {
  list: async () => [
    {
      id: 'launch',
      title: 'Launch',
      requestedBy: 'person' as const,
      createdAt: 1,
      widgets: [
        { ...widget, id: 'a', sessionId: 's1' },
        { ...widget, id: 'b', sessionId: 'gone' },
      ],
    },
  ],
};
const sessions = () => [{ sessionId: 's1', name: 'release', assistantLabel: 'Polo', cwd: '/repo' }];
const owner = { hostOwner: true, interactiveChannel: 'phone' } as const;

it('names who filled each widget without exposing session ids', async () => {
  const result = await homeTabsSnapshot(service, sessions, owner);
  expect(result.coverage).toBe('ready');
  expect(result.tabs[0]!.widgets).toEqual([
    { ...widget, id: 'a', updatedBy: 'Polo' },
    { ...widget, id: 'b' },
  ]);
});

it('serves the owner in a plain browser tab, which has no interactive channel', async () => {
  const result = await homeTabsSnapshot(service, sessions, { hostOwner: true });
  expect(result.coverage).toBe('ready');
  expect(result.tabs.map(({ id }) => id)).toEqual(['launch']);
});

it.each([
  ['a teammate', service, { ...owner, hostOwner: false }],
  ['a closed connection', service, { ...owner, signal: AbortSignal.abort() }],
  ['no database', undefined, owner],
])('is unavailable for %s', async (_, current, caller) => {
  expect(await homeTabsSnapshot(current, sessions, caller)).toEqual({ coverage: 'unavailable', tabs: [] });
});
