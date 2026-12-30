import { tmpdir } from 'node:os';

import {
  PoHeadlessHost,
  type PoHeadlessActivity,
  type PoHeadlessCommand,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessResource,
} from '@agimon-ai/po-core/headless';
import { PO_SANDBOX_IDENTITY_CONTRACT, type PoSandboxIdentity } from '@agimon-ai/po-core/sandboxIdentity';
import { type PoServerHostService, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin as sandboxServerPlugin } from '../../../generated/server';
import { createSandboxSkillResource } from '../../../src/extensions/workspaces/sessions/(backend)/_lib/sandboxResources';

/** Each fixture's own server scope, disposed after the test. */
const serverScopes: PoServerScope[] = [];

afterEach(async () => {
  for (const scope of serverScopes.splice(0).reverse()) await scope.dispose();
});

/** A host scope carrying the server identity and a served session scope below it. */
async function sessionScope(identity?: PoSandboxIdentity): Promise<PoServerScope> {
  const hostScope = await PoServerScope.open('host');
  serverScopes.push(hostScope);
  // The server binds its identity on the host scope.
  if (identity !== undefined) await hostScope.bind(PO_SANDBOX_IDENTITY_CONTRACT, identity);
  const scope = await PoServerScope.open('session', hostScope);
  serverScopes.push(scope);
  await scope.serve({
    host: {
      scope: 'session',
      context: { scope: 'session', cwd: '/workspace', onNotice() {} },
      registerApi: () => ({ mounted: true, dispose() {} }),
      registerChannel: () => ({ dispose() {} }),
      registerMethod: () => ({ dispose() {} }),
      mounted: () => [],
      mountedChannels: () => [],
    } as unknown as PoServerHostService,
    platform: createNodePlatform({ homeDirectory: tmpdir() }),
  });
  return scope;
}

/** Installs the plugin; the result uninstalls it. */
async function install(scope: PoServerScope): Promise<() => Promise<void>> {
  await scope.install([sandboxServerPlugin]);
  return async () => {
    await scope.uninstall([sandboxServerPlugin.name]);
  };
}

async function fixture(identity?: PoSandboxIdentity, environment: Readonly<Record<string, string | undefined>> = {}) {
  const client = {
    notify: vi.fn(),
    request: vi.fn(),
    setStatus: vi.fn(),
  };
  const execution = {
    cwd: '/workspace',
    environment,
    sessionId: 'sandbox-headless-test',
    client,
    session: {
      entries: () => [],
      appendCustomEntry: vi.fn(),
      prompt: vi.fn(),
      abort: vi.fn(),
      compact: vi.fn(),
    },
    selection: { preset: 'test', activeLayers: ['sandbox'], domains: [], modes: [] },
    shutdown: vi.fn(),
  } as unknown as PoHeadlessExecutionContext;
  const resources: PoHeadlessResource[] = [];
  const activities: PoHeadlessActivity[] = [];
  const commands: PoHeadlessCommand[] = [];
  const disposers: Array<ReturnType<typeof vi.fn>> = [];
  const host = {
    context: execution,
    select: vi.fn(),
    registerResource(resource: PoHeadlessResource) {
      resources.push(resource);
      const dispose = vi.fn();
      disposers.push(dispose);
      return { dispose };
    },
    registerActivity(activity: PoHeadlessActivity) {
      activities.push(activity);
      const dispose = vi.fn();
      disposers.push(dispose);
      return { dispose };
    },
    registerCommand(command: PoHeadlessCommand) {
      commands.push(command);
      const dispose = vi.fn();
      disposers.push(dispose);
      return { dispose };
    },
    registerTool: vi.fn(),
    registerHook: vi.fn(),
  };
  const context = await sessionScope(identity);
  await context.bind(PoHeadlessHost, host as unknown as PoHeadlessHostService);
  return { activities, client, commands, context, disposers, execution, resources };
}

describe('sandbox server plugin', () => {
  it('mounts without optional agent services', async () => {
    const scope = await sessionScope();
    const dispose = await install(scope);

    expect(createSandboxSkillResource({})).toBeUndefined();

    await dispose();
  });

  it('registers the live status command and resources without a broker activity', async () => {
    const test = await fixture();
    const dispose = await install(test.context);

    // Help guidance stays loadable as a skill, not an injected package index.
    expect(test.resources.map((resource) => ({ name: resource.name, kind: resource.kind }))).toEqual([
      { name: 'help-how-to-sandbox', kind: 'skill' },
    ]);
    expect(test.resources[0]!.when).toEqual({
      state: { mode: 'help' },
      attribution: { kind: 'mode', name: 'help' },
    });
    // Without a description and the file's path the agent prompt cannot advertise the skill.
    expect(test.resources[0]!.description).toContain('workspace sandboxes');
    expect(test.resources[0]!.path).toMatch(/^\/.*src\/prompts\/help-how-to-sandbox\/SKILL\.md$/u);
    for (const resource of test.resources) await resource.read(test.execution);
    expect(test.activities).toHaveLength(0);
    expect(test.commands.map((command) => command.name)).toEqual(['po-sandbox']);
    await test.commands[0]!.execute('', test.execution);
    expect(test.client.notify).toHaveBeenCalledOnce();

    await dispose();
    expect(test.disposers.every((dispose) => dispose.mock.calls.length === 1)).toBe(true);
  });

  it('reads sandbox state from the server identity, not the session environment', async () => {
    const sandboxed = await fixture({ contained: true, workspaceId: 'w1' });
    // The old environment marker no longer makes a session sandboxed.
    const host = await fixture(undefined, { PO_SANDBOX: '1' });
    const sandboxedDispose = await install(sandboxed.context);
    const hostDispose = await install(host.context);

    await sandboxed.commands[0]!.execute('', sandboxed.execution);
    await host.commands[0]!.execute('', host.execution);

    expect(sandboxed.client.notify).toHaveBeenCalledWith({
      body: 'Sandboxed session: the agent, extensions, and tools run inside the workspace sandbox.',
      level: 'info',
    });
    expect(host.client.notify).toHaveBeenCalledWith({
      body: 'Host session: the agent, extensions, and tools run on the host. A session that was already running when its workspace switched to a sandbox stays on the host until it closes.',
      level: 'info',
    });

    await sandboxedDispose();
    await hostDispose();
  });
});

describe('native pre-model broker metadata', () => {
  it('uses only admitted session environment and does not retain another session override', () => {
    const overrides = sandboxServerPlugin.providerOverrides;
    expect(overrides).toBeTypeOf('function');
    expect(overrides?.({ environment: {} })).toEqual([]);
    expect(overrides?.({ environment: { PO_BROKER_PROVIDERS: 'openai' } })).toEqual([]);
    expect(overrides?.({ environment: { PO_BROKER_PROVIDERS: 'openai', PO_BROKER_ADDRESS: 'broker-a:123' } })).toEqual([
      { name: 'openai', baseUrl: 'http://broker-a:123/openai' },
    ]);
    expect(
      overrides?.({ environment: { PO_BROKER_PROVIDERS: 'anthropic', PO_BROKER_ADDRESS: 'broker-b:456' } }),
    ).toEqual([{ name: 'anthropic', baseUrl: 'http://broker-b:456/anthropic' }]);
    expect(overrides?.({ environment: {} })).toEqual([]);
  });
});
