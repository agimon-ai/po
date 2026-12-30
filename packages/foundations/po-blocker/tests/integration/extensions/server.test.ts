import {
  PoHeadlessHost,
  type PoHeadlessCommand,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessResource,
} from '@agimon-ai/po-core/headless';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

import { serverPlugin } from '../../../generated/server';
import { COMMAND_DESCRIPTION, COMMAND_NAME } from '../../../src/constants/poBlocker';

/** A session scope root, a tree of one as hub-less hosts open it, with fake hosts that record every registration. */
async function fixture() {
  const scope = await PoServerScope.open('session');
  const commands: PoHeadlessCommand[] = [];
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
    registerCommand: (command: PoHeadlessCommand) => (commands.push(command), registration()),
    registerResource: (resource: PoHeadlessResource) => (resources.push(resource), registration()),
    registerTool: registration,
    registerToolRestriction: registration,
    registerHook: registration,
    registerActivity: registration,
  } as unknown as PoHeadlessHostService);
  return { scope, commands, resources, dispose, count };
}

it('composes the routed contributions and releases every registration once', async () => {
  const { scope, commands, resources, dispose, count } = await fixture();
  try {
    await scope.install([serverPlugin]);
    // Feature commands register beside the boilerplate one.
    const command = commands.find((candidate) => candidate.name === COMMAND_NAME);
    expect(command).toBeDefined();
    const notify = vi.fn();
    const execution = { cwd: '/repo', notify, client: { notify } } as unknown as PoHeadlessExecutionContext;
    await command!.execute('', execution);
    expect(execution.client.notify).toHaveBeenCalledExactlyOnceWith({ body: COMMAND_DESCRIPTION, level: 'info' });
    const guide = resources.find((resource) => resource.name === 'help-how-to-blocker');
    expect(guide).toMatchObject({
      kind: 'skill',
      path: expect.stringContaining('src/prompts/help-how-to-blocker/SKILL.md'),
    });
    expect(await guide!.read!(execution)).toContain('@agimon-ai/po-blocker');
  } finally {
    await scope.dispose();
  }
  await scope.dispose();
  expect(dispose).toHaveBeenCalledTimes(count.registered);
});
