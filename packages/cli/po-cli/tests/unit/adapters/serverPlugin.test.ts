import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  PoHeadlessHost,
  type PoHeadlessCommand,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
} from '@agimon-ai/po-core/headless';
import { PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT, translateMessage } from '@agimon-ai/po-core/locale';
import { PO_MODEL_SETTINGS_CONTRACT } from '@agimon-ai/po-core/modelGateway';
import { PO_PI_EXTENSION_SUPPORT_CONTRACT } from '@agimon-ai/po-core/piExtensionSupport';
import { createContextPackageApi } from '@agimon-ai/po-core/runtimeContextApi';
import {
  PO_FS_CONTRACT,
  PO_REMOTE_GATEWAY_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PoServerScope,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { headlessModeCommand } from '@agimon-ai/po-mode';
import { type ModeActionRequest, type ModeCatalogService, type ModeRecord } from '@agimon-ai/po-mode';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { poServerPlugin } from '../../../src/extensions/server';
import { createTestPiExtensionSupport } from '../../support/piExtensionSupport';
type MountedApi = Parameters<PoServerHostService['registerApi']>[0];

const contextBasePath = createContextPackageApi(() => undefined).basePath;

/** Each test's own server scopes, disposed after it. */
const serverScopes: PoServerScope[] = [];

const modelSettings = {
  read: async () => ({}),
  writeDefault: async () => undefined,
  writePinned: async () => undefined,
  writeThinking: async () => undefined,
};

/** A session scope below a host scope that holds the model settings every level of the plugin waits for. */
async function openSession(bindHost?: (host: PoServerScope) => Promise<void>): Promise<PoServerScope> {
  const host = await PoServerScope.open('host');
  serverScopes.push(host);
  await host.bind(PO_MODEL_SETTINGS_CONTRACT, modelSettings);
  await host.bind(PO_PI_EXTENSION_SUPPORT_CONTRACT, createTestPiExtensionSupport());
  await bindHost?.(host);
  // The host level runs in its own scope, as in the hub, so its API does not cascade into the session.
  await host.serve({ host: hostServer('host').host, platform: createNodePlatform() });
  await host.install([poServerPlugin]);
  return PoServerScope.open('session', host);
}

afterEach(async () => {
  for (const scope of serverScopes.splice(0)) await scope.dispose();
});

function hostServer(scope: PoServerHostService['scope'], homeDirectory?: string) {
  const registered: MountedApi[] = [];
  const state = { disposed: 0 };
  const host: PoServerHostService = {
    scope,
    context: { locality: 'local' } as unknown as PoServerHostService['context'],
    registerApi(candidate) {
      registered.push(candidate);
      const handler = homeDirectory
        ? candidate.start({
            scope,
            cwd: homeDirectory,
            homeDirectory,
            environment: { PO_HOME: homeDirectory },
            onNotice: vi.fn(),
          })
        : undefined;
      // Released once, like the real host's registrations, though a scope disposes them twice.
      let released = false;
      return {
        mounted: true,
        dispose: () => {
          if (released) return;
          released = true;
          handler?.close();
          state.disposed += 1;
        },
      };
    },
    registerChannel: () => ({ dispose: () => undefined }),
    registerMethod: () => ({ dispose: () => undefined }),
    mounted: () => registered.map((candidate) => candidate.basePath),
    mountedChannels: () => [],
  };
  return { host, registered, state };
}

/** A headless host whose activities start at once, as an active session's do. */
function headlessHost(overrides: Partial<PoHeadlessHostService> = {}): PoHeadlessHostService {
  const headless: PoHeadlessHostService = {
    context: {} as PoHeadlessHostService['context'],
    readSkill: vi.fn(() => undefined),
    listSkills: vi.fn(() => []),
    changeSelection: vi.fn(async () => undefined),
    assertActive: vi.fn(),
    allowsToolCapability: () => true,
    isSourceActive: vi.fn(() => true),
    registerInitialSelectionResolver: vi.fn(() => vi.fn()),
    subscribeSelection: vi.fn(() => vi.fn()),
    inspectCapabilities: () => ({ revision: 1, ready: true, capabilities: [] }),
    registerToolRestriction: vi.fn(() => ({ dispose() {} })),
    registerTool: vi.fn(() => ({ dispose() {} })),
    registerResource: vi.fn(() => ({ dispose() {} })),
    registerCommand: vi.fn(() => ({ dispose() {} })),
    registerHook: vi.fn(() => ({ dispose() {} })),
    registerActivity: vi.fn((activity) => {
      const stop = activity.start?.();
      return {
        dispose: () => {
          if (typeof stop === 'function') stop();
        },
      };
    }),
    forOwner: () => headless,
    ...overrides,
  };
  return headless;
}

/** A served session scope with a headless host, the plugin installed. */
async function sessionHarness(headless: PoHeadlessHostService = headlessHost()) {
  const harness = hostServer('session');
  const scope = await openSession();
  await scope.serve({ host: harness.host, platform: createNodePlatform() });
  await scope.bind(PoHeadlessHost, headless);
  expect(await scope.install([poServerPlugin])).toEqual([poServerPlugin.name]);
  return { ...harness, scope };
}

describe('poServerPlugin', () => {
  it('declares its host and session dependencies', () => {
    expect(poServerPlugin.injects.host).toEqual([
      PO_MODEL_SETTINGS_CONTRACT,
      PO_SERVER_SCOPE_CONTRACT,
      PO_FS_CONTRACT,
      PO_PI_EXTENSION_SUPPORT_CONTRACT,
    ]);
    expect(poServerPlugin.injects.session).toEqual(
      expect.arrayContaining([PoHeadlessHost, PO_SERVER_SCOPE_CONTRACT, PO_FS_CONTRACT]),
    );
  });

  it('registers the exact context API in session scope', async () => {
    const harness = await sessionHarness();
    expect(harness.registered.map((candidate) => candidate.basePath).sort()).toEqual([contextBasePath, 'files'].sort());
  });

  it('reads context detail under the admitted session home without a host runtime grant', async () => {
    const homeDirectory = join(tmpdir(), 'admitted-home');
    const { host, registered } = hostServer('session');
    const context = { ...host.context, homeDirectory, sessionId: 'sample', environment: {} };
    const platform = createNodePlatform();
    const readAsync = vi.fn(async () => JSON.stringify({ version: 1, items: [], projection: { revision: 2 } }));
    const scope = await openSession();
    await scope.serve({
      host: { ...host, context },
      platform: { ...platform, privateDocuments: { ...platform.privateDocuments, readAsync } },
    });
    await scope.bind(PoHeadlessHost, headlessHost());
    expect(await scope.install([poServerPlugin])).toEqual([poServerPlugin.name]);
    const handler = registered.find((api) => api.basePath === contextBasePath)!.start(context);
    try {
      const response = await handler.fetch(new Request('http://po.local/current'));
      expect(await response.json()).toEqual({ revision: 2 });
      expect(readAsync).toHaveBeenCalledWith(join(homeDirectory, '.po', 'agent', 'po-context', 'sample.json'));
    } finally {
      handler.close();
    }
  });

  it('unregisters the API on disposal', async () => {
    const harness = await sessionHarness();
    await harness.scope.dispose();
    expect(harness.state.disposed).toBe(2);
  });

  it.each([false, true])('preserves remote API selection in host scope (%s)', async (remoteControl) => {
    const harness = hostServer('host');
    const scope = await PoServerScope.open('host');
    // The runtime binds the gateway on the scope that installs host plugins.
    if (remoteControl) await scope.bind(PO_REMOTE_GATEWAY_CONTRACT, { fetch: async () => new Response() });
    await scope.bind(PO_MODEL_SETTINGS_CONTRACT, modelSettings);
    await scope.bind(PO_PI_EXTENSION_SUPPORT_CONTRACT, createTestPiExtensionSupport());
    await scope.serve({ host: harness.host, platform: createNodePlatform() });
    expect(await scope.install([poServerPlugin])).toEqual([poServerPlugin.name]);
    // Mount order within a level is not part of the contract.
    expect(harness.registered.map((candidate) => candidate.basePath).sort()).toEqual(
      remoteControl ? ['po', 'remote'] : ['po'],
    );
    await scope.dispose();
    expect(harness.state.disposed).toBe(remoteControl ? 2 : 1);
  });

  it('resolves PO_REMOTE_GATEWAY_CONTRACT per request after rebind or withdrawal', async () => {
    const harness = hostServer('host');
    const scope = await PoServerScope.open('host');
    const releaseFirst = await scope.bind(PO_REMOTE_GATEWAY_CONTRACT, {
      fetch: async () => new Response('first'),
    });
    await scope.bind(PO_MODEL_SETTINGS_CONTRACT, modelSettings);
    await scope.bind(PO_PI_EXTENSION_SUPPORT_CONTRACT, createTestPiExtensionSupport());
    await scope.serve({ host: harness.host, platform: createNodePlatform() });
    expect(await scope.install([poServerPlugin])).toEqual([poServerPlugin.name]);
    const remote = harness.registered.find((candidate) => candidate.basePath === 'remote');
    expect(remote).toBeDefined();
    const handle = remote!.start({ scope: 'host' } as never);
    try {
      expect(await (await handle.fetch(new Request('http://po.local/'))).text()).toBe('first');
      await releaseFirst();
      const unavailable = await handle.fetch(new Request('http://po.local/'));
      expect(unavailable.status).toBe(503);
      await scope.bind(PO_REMOTE_GATEWAY_CONTRACT, {
        fetch: async () => new Response('second'),
      });
      expect(await (await handle.fetch(new Request('http://po.local/'))).text()).toBe('second');
    } finally {
      handle.close();
      await scope.dispose();
    }
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])('keeps host APIs out of sessions (remote: %s, host first: %s)', async (remote, hostFirst) => {
    const home = mkdtempSync(join(tmpdir(), 'po-mount-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const host = await PoServerScope.open('host');
    serverScopes.push(host);
    const parent = hostServer('host', home);
    await host.bind(PO_MODEL_SETTINGS_CONTRACT, modelSettings);
    await host.bind(PO_PI_EXTENSION_SUPPORT_CONTRACT, createTestPiExtensionSupport());
    if (remote) await host.bind(PO_REMOTE_GATEWAY_CONTRACT, { fetch: async () => new Response() });
    await host.serve({ host: parent.host, platform: createNodePlatform() });
    const session = await PoServerScope.open('session', host);
    const child = hostServer('session', home);
    await session.serve({ host: child.host, platform: createNodePlatform() });
    await session.bind(PoHeadlessHost, headlessHost());

    if (hostFirst) expect(await host.install([poServerPlugin])).toEqual([poServerPlugin.name]);
    expect(await session.install([poServerPlugin])).toEqual([poServerPlugin.name]);
    expect(child.host.mounted().slice().sort()).toEqual([contextBasePath, 'files'].sort());
    if (!hostFirst) expect(await host.install([poServerPlugin])).toEqual([poServerPlugin.name]);
    // A new build that needs the host's roots is refused while the host runs another; the working one stays.
    expect(await session.install([{ ...poServerPlugin }])).toEqual([poServerPlugin.name]);
    expect(parent.host.mounted().slice().sort()).toEqual(remote ? ['po', 'remote'] : ['po']);
    expect(child.state.disposed).toBe(0);
    expect(child.host.mounted().slice().sort()).toEqual([contextBasePath, 'files'].sort());
    await session.dispose();
    expect(child.state.disposed).toBe(2);
    expect(parent.state.disposed).toBe(0);
    await host.dispose();
    expect(parent.state.disposed).toBe(remote ? 2 : 1);
  });

  it('does nothing in workspace scope', async () => {
    const harness = hostServer('workspace');
    const host = await PoServerScope.open('host');
    serverScopes.push(host);
    await host.bind(PO_MODEL_SETTINGS_CONTRACT, modelSettings);
    await host.bind(PO_PI_EXTENSION_SUPPORT_CONTRACT, createTestPiExtensionSupport());
    await host.bind(PO_REMOTE_GATEWAY_CONTRACT, { fetch: async () => new Response() });
    await host.serve({ host: hostServer('host').host, platform: createNodePlatform() });
    expect(await host.install([poServerPlugin])).toEqual([poServerPlugin.name]);
    const scope = await PoServerScope.open('workspace', host);
    await scope.serve({ host: harness.host, platform: createNodePlatform() });
    expect(await scope.install([poServerPlugin])).toEqual([poServerPlugin.name]);
    expect(harness.registered).toEqual([]);
  });
});

function modeRecord(): ModeRecord {
  return {
    descriptor: {
      source: '@agimon-ai/test',
      id: 'plan',
      label: 'Plan',
      description: 'Planning mode.',
      order: 1,
      actions: [
        {
          id: 'start',
          label: 'Start',
          description: 'Start planning.',
          contexts: ['headless'],
          parameters: [{ name: 'note', label: 'Note', kind: 'string', required: true }],
        },
      ],
    },
    state: { activation: 'inactive', condition: 'ready', actions: [] },
    ownerGeneration: 'generation-1',
    registrationId: 'registration-1',
    stateRevision: 1,
  };
}

describe('poServerPlugin headless mode command', () => {
  it('registers a typed headless adapter and invokes shared catalog behavior', async () => {
    const registered: Array<Parameters<PoServerHostService['registerApi']>[0]> = [];
    const apiDispose = vi.fn();
    const commandDispose = vi.fn();
    const record = modeRecord();
    const invoke = vi.fn(async (request: ModeActionRequest) => ({
      operationId: request.operationId,
      catalogRevision: 1,
      mode: record,
    }));
    const catalog = {
      list: () => [record],
      invoke,
    } as unknown as ModeCatalogService;
    const request = vi.fn(async () => 'typed');
    const notify = vi.fn(async () => undefined);
    let command: PoHeadlessCommand | undefined;
    const headless = headlessHost({
      registerCommand: vi.fn((candidate: PoHeadlessCommand) => {
        command = candidate;
        return { dispose: commandDispose };
      }),
    });
    const server: PoServerHostService = {
      scope: 'session',
      context: { locality: 'local' } as unknown as PoServerHostService['context'],
      registerApi(candidate) {
        registered.push(candidate);
        return { mounted: true, dispose: apiDispose };
      },
      registerChannel: () => ({ dispose: () => undefined }),
      registerMethod: () => ({ dispose: () => undefined }),
      mounted: () => registered.map((candidate) => candidate.basePath),
      mountedChannels: () => [],
    };
    let locale: string | undefined;
    // po/lang is host-scoped: the hub binds it above every session.
    const scope = await openSession(async (host) => {
      await host.bind(PO_LANG_CONTRACT, {
        locales: () => ['zh-CN'],
        register: () => () => undefined,
        t: (language, key, fallback, vars) =>
          translateMessage(
            {
              'zh-CN': {
                'cli.fast.description': '为此会话启用 Codex 优先服务（可能增加费用）',
                'cli.fast.usage': '用法：/fast on|off',
              },
            },
            language,
            key,
            fallback,
            vars,
          ),
      });
    });
    await scope.serve({ host: server, platform: createNodePlatform() });
    await scope.bind(PoHeadlessHost, headless);

    await scope.install([poServerPlugin]);
    expect(command?.name).toBe('fast');
    await scope.bind(PO_PERSON_LOCALE_CONTRACT, { read: () => locale });
    expect(command?.description).toBe('Opt this session into Codex priority service (may increase cost)');
    locale = 'zh-CN';
    expect(command?.description).toBe('为此会话启用 Codex 优先服务（可能增加费用）');
    await expect(command!.execute('invalid', {} as PoHeadlessExecutionContext)).rejects.toThrow('用法：/fast on|off');
    locale = 'en';

    const setFastMode = vi.fn(async () => undefined);
    const fastContext = { session: { setFastMode } } as unknown as PoHeadlessExecutionContext;
    await expect(command!.execute('on extra', fastContext)).rejects.toThrow('Usage: /fast');
    expect(setFastMode).not.toHaveBeenCalled();
    await command!.execute('on', fastContext);
    await command!.execute('off', fastContext);
    expect(setFastMode.mock.calls).toEqual([[true], [false]]);
    setFastMode.mockRejectedValueOnce(new Error('Account cannot use priority'));
    await expect(command!.execute('on', fastContext)).rejects.toThrow('Account cannot use priority');
    const commandHandle = headless.registerCommand(headlessModeCommand(catalog));
    expect(command?.name).toBe('mode');
    expect(registered.map((candidate) => candidate.basePath).sort()).toEqual([contextBasePath, 'files'].sort());

    const execution = {
      client: { request, notify, setStatus: vi.fn() },
    } as unknown as PoHeadlessExecutionContext;
    await command!.execute('plan start', execution);

    expect(request).toHaveBeenCalledWith({ kind: 'input', title: 'Start: Note', message: '' });
    expect(invoke.mock.calls[0]?.[0]).toMatchObject({
      actionId: 'start',
      mode: { id: 'plan', ownerGeneration: 'generation-1', registrationId: 'registration-1' },
      arguments: { note: 'typed' },
    });
    expect(notify).toHaveBeenCalledWith({ body: 'Plan is inactive.', level: 'info' });

    await scope.dispose();
    commandHandle.dispose();
    expect(commandDispose).toHaveBeenCalledTimes(2);
    expect(apiDispose).toHaveBeenCalledTimes(2);
  });
});
