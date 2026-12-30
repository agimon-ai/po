import { expect, it, vi } from 'vitest';

import { sessionRegistryDispatch } from '../../src/builders/server/sessionRegistryDispatch';

function fixture() {
  const rows = Array.from({ length: 101 }, (_, i) => ({
    sessionId: 'session-' + i,
    workspaceId: 'workspace',
    generation: 2,
    name: 'sample',
    cwd: '/private',
  }));
  const close = vi.fn(async () => true);
  const dispatch = sessionRegistryDispatch(
    () => ({
      list: () => rows,
      get: (id) => rows.find((row) => row.sessionId === id),
    }),
    close,
  );
  return { dispatch, close };
}

it('pages identities without exposing recovery fields or accepting invalid cursors', async () => {
  const { dispatch } = fixture();
  const first = await dispatch('session/list', {});
  expect(first.sessions).toHaveLength(100);
  expect(first.sessions[0]).not.toHaveProperty('cwd');
  const last = await dispatch('session/list', { cursor: first.cursor! });
  expect(last.sessions).toHaveLength(1);
  expect(last.cursor).toBeUndefined();
  expect(await dispatch('session/get', { sessionId: 'session-100' })).toEqual({ session: last.sessions[0] });
  await expect(dispatch('session/list', { cursor: 'unknown' })).rejects.toMatchObject({ code: 'PO_REGISTRY_CONFLICT' });
});

it('fences closes by session generation and joins duplicate requests', async () => {
  const { dispatch, close } = fixture();
  const request = { sessionId: 'session-1', generation: 2, idempotencyKey: 'request' };
  await expect(dispatch('session/close', { ...request, generation: 1 })).rejects.toMatchObject({
    code: 'PO_REGISTRY_CONFLICT',
  });
  expect(close).not.toHaveBeenCalled();
  expect(await Promise.all([dispatch('session/close', request), dispatch('session/close', request)])).toEqual([
    { closed: true },
    { closed: true },
  ]);
  expect(close).toHaveBeenCalledTimes(1);
});
