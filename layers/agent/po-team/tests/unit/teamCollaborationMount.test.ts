import {
  PO_EXTENSION_RUNNER_SESSION_CONTRACT,
  type PoExtensionRunnerSessionService,
} from '@agimon-ai/po-core/extensionRunnerHost';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createTeamCollaborationMount,
  type TeamCollaborationPluginConfig,
  type TeamCollaborationScope,
} from '../../src/services/teamCollaboration';

const scopes: PoServerScope[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
});

async function fixture() {
  const releases: Array<ReturnType<typeof vi.fn>> = [];
  const mountIn = vi.fn(async (_scope: TeamCollaborationScope, _config: TeamCollaborationPluginConfig) => {
    const release = vi.fn(async () => undefined);
    releases.push(release);
    return release;
  });
  // The Pi session root `connectPoExtensionRunnerHost` hands Team.
  const root = await PoServerScope.open('session');
  scopes.push(root);
  const mount = createTeamCollaborationMount(mountIn);
  const stop = mount.attach(root);
  const session = async (sessionManager: object) =>
    root.bind(PO_EXTENSION_RUNNER_SESSION_CONTRACT, {
      context: { sessionManager },
    } as unknown as PoExtensionRunnerSessionService);
  return { mount, mountIn, releases, stop, session };
}
const config = {} as TeamCollaborationPluginConfig;

describe('Team collaboration mount ownership', () => {
  it('retires the previous standalone mount before mounting its replacement and owns final disposal', async () => {
    const host = await fixture();
    const manager = {};
    await host.mount.mount(config, manager);
    await host.mount.mount(config, manager);
    expect(host.releases[0]).toHaveBeenCalledOnce();
    expect(host.mountIn).toHaveBeenCalledTimes(2);
    await host.stop();
    expect(host.releases[1]).toHaveBeenCalledOnce();
    await expect(host.mount.mount(config, manager)).rejects.toThrow('not mounted');
  });

  it('ties a mount to the matching session and retires it when that session leaves', async () => {
    const host = await fixture();
    const manager = {};
    const leave = await host.session(manager);
    await host.mount.mount(config, manager);
    expect(host.mountIn).toHaveBeenCalledOnce();
    await leave();
    await vi.waitFor(() => expect(host.releases[0]).toHaveBeenCalledOnce());
  });

  it('keeps the standalone mount alive when an unrelated session leaves', async () => {
    const host = await fixture();
    const leave = await host.session({});
    await host.mount.mount(config, {});
    await leave();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(host.releases[0]).not.toHaveBeenCalled();
    await host.mount.dispose();
    expect(host.releases[0]).toHaveBeenCalledOnce();
  });

  it('rejects a superseded mount before mounting another', async () => {
    const host = await fixture();
    const first = host.mount.mount(config, {});
    const second = host.mount.mount(config, {});
    await expect(first).rejects.toThrow('superseded');
    await second;
    expect(host.mountIn).toHaveBeenCalledOnce();
  });

  it('awaits an in-flight session-unbind teardown before stop or remount completes', async () => {
    let finishRelease!: () => void;
    let releaseStarted = false;
    let releaseFinished = false;
    const mountIn = vi.fn(async () => async () => {
      releaseStarted = true;
      await new Promise<void>((resolve) => {
        finishRelease = resolve;
      });
      releaseFinished = true;
    });
    const root = await PoServerScope.open('session');
    scopes.push(root);
    const mount = createTeamCollaborationMount(mountIn);
    const stop = mount.attach(root);
    const manager = {};
    const leave = await root.bind(PO_EXTENSION_RUNNER_SESSION_CONTRACT, {
      context: { sessionManager: manager },
    } as unknown as PoExtensionRunnerSessionService);
    await mount.mount(config, manager);
    await leave();
    await vi.waitFor(() => expect(releaseStarted).toBe(true));

    let stopResolved = false;
    const stopping = stop().then(() => {
      stopResolved = true;
    });
    await Promise.resolve();
    expect(stopResolved).toBe(false);
    expect(releaseFinished).toBe(false);
    finishRelease();
    await stopping;
    expect(releaseFinished).toBe(true);
    expect(stopResolved).toBe(true);
  });

  it('uses followDeferredDestructive when available on the root', async () => {
    const followDeferredDestructive = vi.fn(() => () => undefined);
    const follow = vi.fn(() => () => undefined);
    const root = {
      resolve: () => undefined,
      on: () => () => undefined,
      emit: () => undefined,
      bind: async () => async () => undefined,
      follow,
      followDeferredDestructive,
    };
    const mount = createTeamCollaborationMount();
    const stop = mount.attach(root);
    expect(followDeferredDestructive).toHaveBeenCalledOnce();
    expect(follow).not.toHaveBeenCalled();
    await stop();
  });
});
