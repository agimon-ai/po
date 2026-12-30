import {
  PoHeadlessHost,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessResource,
} from '@agimon-ai/po-core/headless';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
// @scaffold-generated
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

import { serverPlugin } from '../../../generated/server';

/** A session scope root, a tree of one as hub-less hosts open it, with fake hosts that record every registration. */
async function fixture() {
  const scope = await PoServerScope.open('session');
  const resources: PoHeadlessResource[] = [];
  const dispose = vi.fn();
  const count = { registered: 0 };
  // API, channel and method features register through the server host; tools, hooks and the rest through the agent host.
  const registration = () => (count.registered++, { mounted: true, dispose });
  const host = {
    scope: 'session',
    context: { scope: 'session', cwd: '/repo', onNotice: vi.fn() },
    registerApi: registration,
    registerChannel: registration,
    registerMethod: registration,
    mounted: () => [],
    mountedChannels: () => [],
  } as unknown as PoServerHostService;
  await scope.serve({ host, platform: createNodePlatform() });
  await scope.bind(PoHeadlessHost, {
    context: { sessionId: 'session', environment: {} },
    registerCommand: registration,
    registerResource: (resource: PoHeadlessResource) => (resources.push(resource), registration()),
    registerTool: registration,
    registerToolRestriction: registration,
    registerHook: registration,
    registerActivity: registration,
  } as unknown as PoHeadlessHostService);
  return { scope, resources, dispose, count };
}

it('registers the Help guide and releases every registration once', async () => {
  const { scope, resources, dispose, count } = await fixture();
  try {
    await scope.install([serverPlugin]);
    const stop = () => scope.uninstall([serverPlugin.name]);
    const execution = { cwd: '/repo', client: { notify: vi.fn() } } as unknown as PoHeadlessExecutionContext;
    const guide = resources.find((resource) => resource.name === 'help-how-to-remote');
    expect(guide).toMatchObject({
      kind: 'skill',
      path: expect.stringContaining('src/prompts/help-how-to-remote/SKILL.md'),
    });
    expect(await guide!.read!(execution)).toContain('@agimon-ai/po-remote');
    expect(await stop()).toEqual([]);
    expect(await stop()).toEqual([]);
    expect(dispose).toHaveBeenCalledTimes(count.registered);
  } finally {
    await scope.dispose();
  }
});
