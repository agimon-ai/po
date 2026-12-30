import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { defineEffectServerPlugin, defineRoot } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_SESSION_STORAGE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PoServerScope,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import { serverPlugin as teamServerPlugin } from '../../../generated/server';
import catalogContract from '../../../src/extensions/workspaces/(backend)/contract/team-catalog-engine.server';
import workspaceRoot from '../../../src/extensions/workspaces/(backend)/root.server';
import { TeamCatalog } from '../../../src/services/workspaceEngine';

type MountedApi = Parameters<PoServerHostService['registerApi']>[0];
type MountedChannel = Parameters<PoServerHostService['registerChannel']>[0];

function hostContext(scope: PoServerHostService['scope']) {
  const registered: MountedApi[] = [];
  const channels: MountedChannel[] = [];
  const state = { disposed: 0 };
  // Idempotent like a real registration: the plugin and the scope's host both release it.
  const registration = () => {
    let live = true;
    return {
      mounted: true,
      dispose: () => {
        if (!live) return;
        live = false;
        state.disposed += 1;
      },
    };
  };
  const host: PoServerHostService = {
    scope,
    context: {
      locality: 'local',
      directEvents: { publish() {}, subscribe: () => () => undefined, close() {} },
    } as unknown as PoServerHostService['context'],
    registerMethod() {
      return { mounted: true, dispose: () => undefined };
    },
    registerApi(candidate) {
      registered.push(candidate);
      return registration();
    },
    registerChannel(candidate) {
      channels.push(candidate);
      return registration();
    },
    mounted: () => registered.map((candidate) => candidate.basePath),
    mountedChannels: () => channels.map((candidate) => candidate.frameType),
  };
  return { channels, host, registered, state };
}

describe('teamServerPlugin', () => {
  it('declares its host and scope dependencies', () => {
    // Hub levels need nothing beyond the implicit scope and host; the session root waits for its headless host.
    expect(teamServerPlugin.injects.host ?? []).toEqual([]);
    expect(teamServerPlugin.injects.session).toEqual([
      PoHeadlessHost,
      PO_SERVER_HOST_CONTRACT,
      PO_SERVER_SCOPE_CONTRACT,
      PO_FS_CONTRACT,
      PO_SESSION_STORAGE_CONTRACT,
      TeamCatalog,
    ]);
  });

  it('registers and disposes Team channels and the settings API in hub scope', async () => {
    const harness = hostContext('host');
    const scope = await PoServerScope.open('host');
    await scope.serve({ host: harness.host, platform: createNodePlatform() });
    expect(await scope.install([teamServerPlugin])).toEqual([teamServerPlugin.name]);
    await scope.dispose();
    expect(harness.channels.map((channel) => channel.frameType).sort()).toEqual(['subagent_catalog', 'subagent_runs']);
    expect(harness.registered.map((api) => api.basePath)).toEqual(['team-settings']);
    expect(harness.state.disposed).toBe(3);
  });
});

it('leases one workspace catalog across siblings and builds a standalone fallback', async () => {
  const seen: Array<typeof TeamCatalog.Service> = [];
  const plugin = defineEffectServerPlugin({
    name: 'team-catalog-probe',
    provides: { workspace: [catalogContract] },
    workspace: { contributions: {}, roots: [workspaceRoot] },
    session: {
      contributions: {},
      roots: [
        defineRoot(
          Effect.map(TeamCatalog, (catalog) => {
            seen.push(catalog);
          }),
          { inject: [TeamCatalog] },
        ),
      ],
    },
  });
  const workspace = await PoServerScope.open('workspace');
  const left = await PoServerScope.open('session', workspace);
  const right = await PoServerScope.open('session', workspace);
  const standalone = await PoServerScope.open('session');
  try {
    for (const scope of [workspace, left, right, standalone]) {
      await scope.serve({
        host: hostContext(scope === workspace ? 'workspace' : 'session').host,
        platform: createNodePlatform(),
      });
      expect(await scope.install([plugin])).toEqual([plugin.name]);
    }
    expect(seen).toHaveLength(3);
    expect(seen[0]).toBe(seen[1]);
    expect(seen[2]).not.toBe(seen[0]);
    await left.dispose();
    expect(seen[1]!.previewChildRuns([{ runId: 'right' }])).toEqual([{ runId: 'right' }]);
  } finally {
    await left.dispose();
    await right.dispose();
    await standalone.dispose();
    await workspace.dispose();
  }
});
