import { expect, it, vi } from 'vitest';

import {
  hubRevision,
  hostRevisionTopic,
  setHubRevisions,
  subscribeHubRevision,
  workspaceRevisionTopic,
} from '../../src/exports/web';

it('tells a view only when its own topic moves, and keeps each host apart', () => {
  const remote = hostRevisionTopic('remote', 'h1');
  const calendar = workspaceRevisionTopic('h1/w1', 'calendar');
  const listener = vi.fn();
  const stop = subscribeHubRevision(remote, listener);

  setHubRevisions('h1', { [remote]: 5, [calendar]: 1 });
  setHubRevisions('h2', { [hostRevisionTopic('remote', 'h2')]: 9 });
  setHubRevisions('h1', { [remote]: 5, [calendar]: 2 });
  expect(listener).toHaveBeenCalledTimes(1);
  expect(hubRevision(remote)).toBe(5);
  expect(hubRevision(calendar)).toBe(2);

  setHubRevisions('h1', { [remote]: 6 });
  expect(listener).toHaveBeenCalledTimes(2);
  // A host that never raised a topic, or cannot push at all, reads 0.
  expect(hubRevision(hostRevisionTopic('providers'))).toBe(0);
  stop();
});
