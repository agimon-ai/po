import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PoServerScope } from '../../../../../src/exports/serverPlugin';
import type { LoadedServerPackage } from '../../../../../src/exports/serverPlugin';
import { createHeadlessHub } from '../../../../../src/server/headlessHub';
import { scopePlugin } from '../../../../support/effectPlugin';

afterEach(() => vi.restoreAllMocks());

const createHub = () =>
  createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
const mount = { scope: 'workspace', workspaceId: 'one' } as const;
const workspace = { ...mount, workspaceRoot: '/one', onNotice: vi.fn() };
const alreadyServed = "The 'workspace:one' scope is already served.";

/** A required package that cannot install, so the serve that carries it fails. */
const failing: LoadedServerPackage = {
  declaration: {
    packageName: 'required',
    entry: 'server',
    module: '/required.js',
    scopes: ['workspace'],
    owners: [{ preset: 'default', layer: 'default' }],
    required: true,
  },
  plugin: scopePlugin(
    'required',
    () => {
      throw new Error('required workspace package');
    },
    { level: 'workspace' },
  ),
};

describe('hub scope serving', () => {
  it('lets one of two concurrent serves win and leaves its scope usable', async () => {
    const hub = createHub();
    const events: string[] = [];
    const recording = scopePlugin(
      'recording',
      () => {
        events.push('apply');
        return () => {
          events.push('dispose');
        };
      },
      { level: 'workspace' },
    );

    const [winner, loser] = await Promise.allSettled([
      hub.serveScope(workspace, [recording]),
      hub.serveScope(workspace, [recording]),
    ]);

    expect(winner).toEqual({ status: 'fulfilled', value: undefined });
    expect(loser).toMatchObject({ status: 'rejected', reason: { message: alreadyServed } });
    expect(events).toEqual(['apply']);
    // The loser neither disposed nor evicted the scope the winner serves.
    await expect(hub.installPackages(mount, [])).resolves.toEqual(['recording']);
    await expect(hub.serveScope(workspace)).rejects.toThrow(alreadyServed);
    await hub.close();
    expect(events).toEqual(['apply', 'dispose']);
  });

  it('serves different workspaces concurrently', async () => {
    const hub = createHub();
    await Promise.all([
      hub.serveScope(workspace),
      hub.serveScope({ ...workspace, workspaceId: 'two', workspaceRoot: '/two' }),
    ]);
    const ids = hub.workspaces().map(({ id }) => id);
    expect(ids.sort()).toEqual(['one', 'two']);
    await hub.close();
  });

  it('holds the reservation until a failed serve is cleaned up, then lets a retry succeed', async () => {
    const hub = createHub();
    let finishCleanup!: () => void;
    const cleanup = new Promise<void>((resolve) => {
      finishCleanup = resolve;
    });
    const cleaning = vi.fn(() => cleanup);
    const slow = scopePlugin('slow', () => cleaning, { level: 'workspace' });

    const failed = expect(hub.serveScope(workspace, [slow, failing])).rejects.toThrow('required workspace package');
    await vi.waitFor(() => expect(cleaning).toHaveBeenCalled());
    await expect(hub.serveScope(workspace)).rejects.toThrow(alreadyServed);
    finishCleanup();
    await failed;

    await hub.serveScope(workspace);
    await expect(hub.installPackages(mount, [])).resolves.toEqual([]);
    await hub.close();
  });

  it('reserves before the scope opens and releases when the open throws synchronously', async () => {
    const hub = createHub();
    let reentrant: Promise<void> | undefined;
    vi.spyOn(PoServerScope, 'open').mockImplementationOnce(() => {
      reentrant = hub.serveScope();
      reentrant.catch(() => undefined);
      throw new Error('open threw');
    });

    await expect(hub.serveScope()).rejects.toThrow('open threw');
    await expect(reentrant).rejects.toThrow("The 'host' scope is already served.");
    await hub.serveScope();
    await expect(hub.installPackages({ scope: 'host' }, [])).resolves.toEqual([]);
    await hub.close();
  });
});
