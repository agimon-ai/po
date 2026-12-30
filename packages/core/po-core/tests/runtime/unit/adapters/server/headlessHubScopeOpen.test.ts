import { afterEach, describe, expect, it, vi } from 'vitest';

import { PoServerScope } from '../../../../../src/exports/serverPlugin';
import { createHubCore } from '../../../../../src/server/headlessHubCore';
import type { HeadlessHubState } from '../../../../../src/server/headlessHubState';

afterEach(() => vi.restoreAllMocks());

function hubState() {
  return {
    globalScope: undefined,
    workspaceScopes: new Map<string, Promise<PoServerScope>>(),
    workspacePresence: new Map(),
  } as unknown as HeadlessHubState;
}

describe('hub scope opens', () => {
  it('evicts a rejected open so the next caller retries, and keeps a newer open that replaced it', async () => {
    const hub = hubState();
    const { openGlobalScope, openWorkspaceScope } = createHubCore(hub);
    const global = { own: vi.fn(), bind: vi.fn(async () => undefined), dispose: vi.fn() } as unknown as PoServerScope;
    const open = vi.spyOn(PoServerScope, 'open');

    open.mockRejectedValueOnce(new Error('host down'));
    await expect(openGlobalScope()).rejects.toThrow('host down');
    expect(hub.globalScope).toBeUndefined();
    open.mockResolvedValue(global);
    await expect(openGlobalScope()).resolves.toBe(global);

    // The workspace's first open fails after a second caller already holds a newer open for it.
    let failFirst!: (error: Error) => void;
    open.mockImplementationOnce(
      () =>
        new Promise<PoServerScope>((_, reject) => {
          failFirst = reject;
        }),
    );
    const first = openWorkspaceScope('w');
    expect(openWorkspaceScope('w')).toBe(first);
    await vi.waitFor(() => expect(failFirst).toBeDefined());
    const newer = Promise.resolve(global);
    failFirst(new Error('workspace down'));
    hub.workspaceScopes.set('w', newer);
    await expect(first).rejects.toThrow('workspace down');
    expect(hub.workspaceScopes.get('w')).toBe(newer);

    hub.workspaceScopes.delete('w');
    open.mockRejectedValueOnce(new Error('workspace down again'));
    await expect(openWorkspaceScope('w')).rejects.toThrow('workspace down again');
    expect(hub.workspaceScopes.has('w')).toBe(false);
    await expect(openWorkspaceScope('w')).resolves.toBe(global);
  });
});
