import { expect, it, vi } from 'vitest';

import { browserLaunch } from '../src/composition/browserLaunch';
import { cloudRoute } from '../src/composition/cloudRouting';
const attemptId = crypto.randomUUID();
const input = { action: 'launch', attemptId, hostId: 'node', name: 'Test', brief: 'Review' };
const target = { networkId: 'org', hostId: 'node' };
const execution = {
  probe: vi.fn(async () => [target]),
  admit: vi.fn(async () => ({ attemptId, state: 'pending' as const })),
  read: vi.fn(),
  control: vi.fn(),
  observe: vi.fn(),
};
it('pins placement and never admits again on status checks', async () => {
  expect(await browserLaunch(execution, 'org', 'w', { ...input, grant: {} })).toBeUndefined();
  expect(await browserLaunch(execution, 'org', 'w', input)).toEqual({ attemptId, state: 'pending' });
  expect(execution.admit).toHaveBeenCalledWith({
    kind: 'session',
    placement: { mode: 'host', target },
    workspaceId: 'w',
    name: 'Test',
    brief: 'Review',
    attemptId,
  });
  await browserLaunch(execution, 'org', 'w', { action: 'read', attemptId });
  expect(execution.read).toHaveBeenCalledWith(attemptId);
  expect(execution.admit).toHaveBeenCalledTimes(1);
});
it('requires session and CSRF, not cookie access to delegated dispatch', () => {
  const route = (path: string, headers: Record<string, string>) =>
    cloudRoute(
      new Request('https://issuer/api/' + path, { method: 'POST', headers: { 'x-po-org': 'org', ...headers } }),
    );
  const path = 'workspaces/w/local-launch';
  const headers = { cookie: 'session', 'x-po-csrf': '1' };
  expect(route(path, headers)?.auth).toBe('session');
  expect(route(path, { cookie: 'session' })).toBeUndefined();
  expect(route('network/workspaces/w/execution/admit', headers)).toBeUndefined();
});
