import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { serverPlugin as gitServerPlugin } from '../../../generated/server';

type MountedApi = Parameters<PoServerHostService['registerApi']>[0];

/** Each harness's own server scope, disposed after the test. */
const serverScopes: PoServerScope[] = [];

afterEach(async () => {
  for (const scope of serverScopes.splice(0)) await scope.dispose();
});

async function hostContext(scope: PoServerHostService['scope']) {
  const registered: MountedApi[] = [];
  const state = { disposed: 0 };
  const host: PoServerHostService = {
    scope,
    context: { locality: 'local' } as unknown as PoServerHostService['context'],
    registerMethod() {
      return { mounted: true, dispose: () => undefined };
    },
    registerApi(api) {
      registered.push(api);
      let live = true;
      return {
        mounted: true,
        // Idempotent like a real registration: the plugin and the scope's host both release it.
        dispose() {
          if (!live) return;
          live = false;
          state.disposed += 1;
        },
      };
    },
    registerChannel() {
      return { mounted: true, dispose: () => undefined };
    },
    mounted() {
      return registered.map((api) => api.basePath);
    },
    mountedChannels() {
      return [];
    },
  };
  return { host, registered, state };
}

describe('gitServerPlugin', () => {
  it('declares the workspace git engine and its level roots', () => {
    expect(gitServerPlugin.provides?.workspace?.map((tag) => tag.po.id)).toEqual(['po/git-engine']);
    expect(gitServerPlugin.host?.roots).toHaveLength(1);
    expect(gitServerPlugin.host?.roots[0]?.inject.map((tag) => tag.key)).toEqual([
      'po/fs',
      'po/host-process',
      'po/host-runtime',
    ]);
    expect(gitServerPlugin.workspace?.roots).toHaveLength(1);
    expect(gitServerPlugin.session?.roots).toHaveLength(1);
  });

  it('registers the package API on the hub scope', async () => {
    const harness = await hostContext('host');
    const scope = await PoServerScope.open('host');
    serverScopes.push(scope);
    await scope.serve({ host: harness.host, platform: createNodePlatform() });

    expect(await scope.install([gitServerPlugin])).toEqual([gitServerPlugin.name]);

    expect(harness.registered).toHaveLength(1);
    await scope.dispose();
  });

  it('mounts Git locally for New Session even when the host already serves Git', async () => {
    const parent = await PoServerScope.open('host');
    serverScopes.push(parent);
    const platform = createNodePlatform();
    await parent.serve({ host: (await hostContext('host')).host, platform });
    await parent.install([gitServerPlugin]);
    const workspace = await PoServerScope.open('workspace', parent);
    const harness = await hostContext('workspace');
    await workspace.serve({ host: harness.host, platform });
    await workspace.install([gitServerPlugin]);
    expect(harness.registered.map((api) => api.basePath)).toEqual(['git']);
  });

  it('unregisters the API when the host disposes the plugin', async () => {
    const harness = await hostContext('host');
    const scope = await PoServerScope.open('host');
    serverScopes.push(scope);
    await scope.serve({ host: harness.host, platform: createNodePlatform() });
    await scope.install([gitServerPlugin]);

    await scope.dispose();

    expect(harness.state.disposed).toBe(1);
  });

  it('requires the direct event bus in session scope', async () => {
    const harness = await hostContext('session');
    const scope = await PoServerScope.open('session');
    serverScopes.push(scope);
    await scope.serve({ host: harness.host, platform: createNodePlatform() });
    const registration = () => ({ dispose: () => undefined });
    const agent = {
      context: {},
      forOwner: () => agent,
      registerHook: registration,
      registerActivity: registration,
      registerResource: registration,
      registerTool: registration,
      registerToolRestriction: registration,
    } as unknown as PoHeadlessHostService;
    await scope.bind(PoHeadlessHost, agent);
    const notices: string[] = [];
    await scope.install([gitServerPlugin], { onNotice: (message) => notices.push(message) }).catch((error: unknown) => {
      notices.push(String(error));
    });
    expect(notices.join('\n')).toContain('requires the session direct event bus');
    expect(harness.registered).toEqual([]);
  });
});
