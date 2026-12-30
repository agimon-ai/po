import { expect, it, vi } from 'vitest';

import { reviewSettingsSessions } from '../../src/app/reviewSettingsSessions';

it('never lists unscoped sessions and reads one session per active workspace on the selected computer', () => {
  const list = vi.fn((host: string) => [
    { host, id: 1, workspaceId: 'repo' },
    { host, id: 2, workspaceId: 'repo' },
    { host, id: 3, workspaceId: ' ' },
    { host, id: 4 },
    { host, id: 5, workspaceId: 'other' },
  ]);
  expect(reviewSettingsSessions(undefined, list)).toEqual([]);
  expect(reviewSettingsSessions('', list)).toEqual([]);
  expect(list).not.toHaveBeenCalled();
  for (const host of ['studio', 'travel']) {
    expect(reviewSettingsSessions(host, list)).toEqual([
      { host, id: 1, workspaceId: 'repo' },
      { host, id: 5, workspaceId: 'other' },
    ]);
  }
  expect(list.mock.calls).toEqual([['studio'], ['travel']]);
});
