import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import {
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PoServerScope,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { serverPlugin as computerUseServerPlugin } from '../../../generated/server';

type MountedApi = Parameters<PoServerHostService['registerApi']>[0];
type MountedChannel = Parameters<PoServerHostService['registerChannel']>[0];

const scopes: PoServerScope[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
});

async function hostContext(scope: PoServerHostService['scope']) {
  const registered: MountedApi[] = [];
  const registeredChannels: MountedChannel[] = [];
  const state = { disposed: 0, channelDisposed: 0 };
  const host: PoServerHostService = {
    scope,
    context: { locality: 'local' } as unknown as PoServerHostService['context'],
    registerApi(candidate) {
      registered.push(candidate);
      return { mounted: true, dispose: () => void (state.disposed += 1) };
    },
    registerChannel(channel) {
      registeredChannels.push(channel);
      let released = false;
      return {
        mounted: true,
        // Idempotent like a real registration: the scope's host and the plugin lifecycle both dispose it.
        dispose: () => {
          if (released) return;
          released = true;
          state.channelDisposed += 1;
        },
      };
    },
    registerMethod() {
      return { dispose: () => undefined };
    },
    mounted: () => registered.map((candidate) => candidate.basePath),
    mountedChannels: () => registeredChannels.map((channel) => channel.frameType),
  };
  // A scope root of the host's level: the plugin reads the server scope at every level.
  const serverScope = await PoServerScope.open(scope);
  scopes.push(serverScope);
  await serverScope.serve({ host, platform: createNodePlatform() });
  /** Installs the generated plugin into this scope; the returned disposer uninstalls it. */
  const apply = async () => {
    expect(await serverScope.install([computerUseServerPlugin])).toEqual([computerUseServerPlugin.name]);
    return () => serverScope.uninstall([computerUseServerPlugin.name]);
  };
  return { scope: serverScope, apply, host, registered, registeredChannels, state };
}

describe('computerUseServerPlugin', () => {
  it('waits for the session agent and reads the host and scope it mounts at', () => {
    expect(computerUseServerPlugin.injects).toEqual({
      session: [PoHeadlessHost, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT],
    });
  });

  it('does not register an API in a session without a Desktop agent binding', async () => {
    const harness = await hostContext('session');
    expect(typeof (await harness.apply())).toBe('function');
    // The permissions route mounts at host level only; a session without an agent mounts nothing.
    expect(harness.host.mounted()).toEqual([]);
  });

  it('disposes an unavailable session without inventing an API registration', async () => {
    const harness = await hostContext('session');
    await (
      await harness.apply()
    )();
    expect(harness.host.mounted()).not.toContain('computer-use');
    expect(harness.state.disposed).toBe(harness.registered.length);
  });

  it('mounts no session surface when the agent has no Desktop computer-use binding', async () => {
    const harness = await hostContext('session');
    const registered: string[] = [];
    const registration = (name: string) => {
      registered.push(name);
      return { dispose() {} };
    };
    const agent = {
      forOwner: () => agent,
      context: { sessionId: 'session', cwd: '/fixture', environment: {}, selection: { state: { mode: [] } } },
      registerActivity: (activity: { name: string }) => registration(activity.name),
      registerToolRestriction: () => registration('restriction'),
      registerResource: () => ({ dispose() {} }),
      registerCommand: (command: { name: string }) => registration(command.name),
      registerHook: (hook: { event: string }) => registration(hook.event),
      registerTool: (tool: { name: string }) => registration(tool.name),
    };
    await harness.scope.bind(PoHeadlessHost, agent as unknown as PoHeadlessHostService);
    const dispose = await harness.apply();
    // Only the scope-wide permissions route (an agent activity in session scope); no tool, hook, command or mode.
    expect(registered).toEqual(['api:desktop-permissions']);
    expect(harness.host.mounted()).not.toContain('computer-use');
    await dispose();
  });

  it('registers and disposes its live channel in hub scope', async () => {
    const harness = await hostContext('host');
    const scope = await PoServerScope.open('host');
    await scope.serve({ host: harness.host, platform: createNodePlatform() });
    expect(await scope.install([computerUseServerPlugin])).toEqual([computerUseServerPlugin.name]);
    expect(harness.host.mounted()).toEqual(['desktop-permissions']);
    expect(harness.registeredChannels).toHaveLength(1);
    await scope.dispose();
    expect(harness.state.channelDisposed).toBe(1);
  });
});
