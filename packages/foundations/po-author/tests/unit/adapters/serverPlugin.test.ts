import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ARTIFACTS_CONTRACT } from '@agimon-ai/po-artifact';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { createPoPluginRegistry } from '@agimon-ai/po-core/pluginProtocol';
import {
  PO_PACKAGE_RESOURCE_CONTRACT,
  PoServerScope,
  createPoServerHost,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { nodePackageResource } from '@agimon-ai/po-host-node/packageResource';
import { Effect, Logger, References, Tracer } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import authorServerPluginDefault, { serverPlugin as authorServerPlugin } from '../../../generated/server';
import * as authorApi from '../../../src/extensions/workspaces/sessions/(backend)/api/author/_lib/authorApi';
import authorPromptResourceFile from '../../../src/extensions/workspaces/sessions/(backend)/resource/help-how-to-author.server';
import { PO_AUTHOR_CONTRACT } from '../../../src/services/authorService/type';
import { AUTHOR_DIRECT_TOOL_NAMES } from '../../../src/services/authorTools';

const authorPromptResource = Effect.runSync(
  Effect.provideService(authorPromptResourceFile.make, PO_PACKAGE_RESOURCE_CONTRACT, nodePackageResource),
);

type MountedApi = Parameters<PoServerHostService['registerApi']>[0];

const scopes: PoServerScope[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
});

async function hostContext(scope: PoServerHostService['scope'], parent?: PoServerScope, logs = vi.fn()) {
  const registered: MountedApi[] = [];
  const state = { disposed: 0 };
  const host: PoServerHostService = {
    scope,
    context: { scope, locality: 'local', environment: {}, onNotice: vi.fn() } as PoServerHostService['context'],
    registerApi(candidate) {
      registered.push(candidate);
      return { mounted: true, dispose: () => void (state.disposed += 1) };
    },
    registerChannel() {
      return { mounted: true, dispose: () => undefined };
    },
    registerMethod() {
      return { mounted: true, dispose: () => undefined };
    },
    mounted: () => registered.map((candidate) => candidate.basePath),
    mountedChannels: () => [],
  };
  // A scope root of the host's level: the plugin reads the server scope at every level.
  const serverScope = await PoServerScope.open(scope, parent);
  scopes.unshift(serverScope);
  await serverScope.serve({
    host,
    platform: {
      ...createNodePlatform(),
      telemetry: {
        logger: Logger.make(({ message, fiber }) => logs(message, fiber.getRef(References.CurrentLogAnnotations))),
        tracer: Tracer.nativeTracer,
        minimumLogLevel: 'debug',
        endpointSource: 'none' as const,
        flush: async () => undefined,
      },
    },
  });
  /** Installs the generated plugin into this scope; the returned disposer uninstalls it. */
  const apply = async () => {
    expect(
      await serverScope.install([authorServerPlugin], {
        onPackageFailed: (failure) => {
          throw new Error(`po-author did not install: ${failure.reason}`);
        },
      }),
    ).toEqual([authorServerPlugin.name]);
    return async () => {
      await serverScope.uninstall([authorServerPlugin.name]);
    };
  };
  return { scope: serverScope, apply, host, registered, state };
}

describe('authorServerPlugin', () => {
  it('exports the server plugin as the host-loaded default', () => {
    expect(authorServerPluginDefault).toBe(authorServerPlugin);
  });
  it('waits for no contract, so it mounts in every session with or without an agent', () => {
    expect(Object.values(authorServerPlugin.injects).flat()).toEqual([]);
  });

  it('publishes live type changes but not withdrawals during scope shutdown', async () => {
    const { host, scope, apply } = await hostContext('session');
    const publish = vi.fn();
    Object.assign(host.context, { sessionId: 'test', cwd: '/repo', directEvents: { publish } });
    await apply();
    const author = scope.resolve(PO_AUTHOR_CONTRACT)!;
    publish.mockClear();
    const registration = author.registerCanvasType({ type: 'example', match: () => false });
    expect(publish).toHaveBeenCalledOnce();
    const closing = scope.dispose();
    registration.dispose();
    await closing;
    expect(publish).toHaveBeenCalledOnce();
  });

  it('registers the Author API in session scope', async () => {
    const harness = await hostContext('session');
    expect(typeof (await harness.apply())).toBe('function');
    expect(harness.registered.map((registered) => registered.basePath)).toEqual([
      authorApi.createAuthorPackageApi(path).basePath,
    ]);
  });

  it('provides po/author in session scope and withdraws it on disposal', async () => {
    const harness = await hostContext('session');
    const dispose = await harness.apply();
    const service = harness.scope.resolve(PO_AUTHOR_CONTRACT);
    expect(service?.typeForPath('notes.md')).toBe('markdown');
    await dispose();
    expect(harness.scope.resolve(PO_AUTHOR_CONTRACT)).toBeUndefined();
  });

  it('unregisters the API on disposal', async () => {
    const harness = await hostContext('session');
    const dispose = await harness.apply();
    await dispose();
    expect(harness.state.disposed).toBe(1);
  });

  it('mounts its channel without the session document API globally', async () => {
    const harness = await hostContext('host');
    const scope = await PoServerScope.open('host');
    await scope.serve({ host: harness.host, platform: createNodePlatform() });
    expect(await scope.install([authorServerPlugin])).toEqual([authorServerPlugin.name]);
    expect(harness.registered).toEqual([]);
    await scope.dispose();
  });

  it('normalizes shared tool errors through the server host', async () => {
    const harness = await hostContext('session');
    const tools: Parameters<PoHeadlessHostService['registerTool']>[0][] = [];
    const registration = () => ({ dispose() {} });
    const agent = {
      forOwner: () => agent,
      registerActivity: (activity: { start(): (() => void) | void }) => {
        const stop = activity.start();
        return { dispose: () => stop?.() };
      },
      context: { selection: { modes: [], state: { mode: [] as string[] } } },
      registerMode: () => ({ ...registration(), publish() {} }),
      registerToolRestriction: vi.fn(registration),
      registerResource: registration,
      registerCommand: registration,
      registerHook: registration,
      registerTool(tool: Parameters<PoHeadlessHostService['registerTool']>[0]) {
        tools.push(tool);
        return registration();
      },
    };
    await harness.scope.bind(PoHeadlessHost, agent as unknown as PoHeadlessHostService);
    const dispose = await harness.apply();
    const tool = tools.find((tool) => tool.name === 'open_authoring_file')!;
    const call = () =>
      tool.execute('call', {}, new AbortController().signal, undefined, {
        cwd: '/repo',
        client: { notify() {} },
      } as never);
    const result = await call();
    expect(result).toMatchObject({ isError: true });
    expect(JSON.stringify(result.content)).not.toContain('Author mode');
    expect(agent.registerToolRestriction).not.toHaveBeenCalled();
    await dispose?.();
  });

  it('registers late code-mode services per session and removes them on unmount', async () => {
    const mount = async (sessionId: string) => {
      const harness = await hostContext('session');
      const tools: { name: string; when?: unknown }[] = [];
      const registration = () => ({ dispose() {} });
      const withdrawn = vi.fn();
      const restrictions: unknown[] = [];
      const agent = {
        assertActive: vi.fn(),
        forOwner: () => agent,
        registerActivity: (activity: { start(): (() => void) | void }) => {
          const stop = activity.start();
          return { dispose: () => stop?.() };
        },
        context: { cwd: '/repo', sessionId, selection: { modes: [], state: { mode: [] } } },
        registerMode: () => ({ ...registration(), publish() {} }),
        registerToolRestriction: (restriction: unknown) => {
          restrictions.push(restriction);
          return { dispose: withdrawn };
        },
        registerResource: registration,
        registerCommand: registration,
        registerHook: registration,
        registerTool: (tool: { name: string; when?: unknown }) => {
          tools.push(tool);
          return registration();
        },
      };
      await harness.scope.bind(PoHeadlessHost, agent as unknown as PoHeadlessHostService);
      const dispose = await harness.apply();
      return { ...harness, dispose, tools, restrictions, withdrawn };
    };
    const first = await mount('first');
    const second = await mount('second');
    const entries: { source: string; namespace: PoCodemodeNamespace }[] = [];
    const removed = vi.fn();
    const registry: PoCodemodeService = {
      register(source, namespace) {
        entries.push({ source, namespace });
        return { dispose: removed };
      },
      list: () => entries.map((entry) => entry.namespace),
      registerScripts: () => ({ dispose() {} }),
      listScripts: () => [],
      subscribe: () => () => undefined,
    };
    await first.scope.bind(PO_CODEMODE_CONTRACT, registry);
    await second.scope.bind(PO_CODEMODE_CONTRACT, registry);
    await vi.waitFor(() => expect(entries).toHaveLength(2));
    expect(entries.map((entry) => entry.source)).toEqual(['@agimon-ai/po-author', '@agimon-ai/po-author']);
    expect(entries.map((entry) => entry.namespace.name)).toEqual(['webmcp', 'webmcp']);
    const run = { sessionId: 'first', signal: new AbortController().signal, onDispose() {} };
    const members = entries[0]!.namespace.bind(run) as { describe(): Promise<unknown> };
    expect(() => entries[1]!.namespace.bind(run)).toThrow('another session');
    await expect(members.describe()).resolves.toBeDefined();
    for (const root of [first, second]) {
      // Always registered, without a mode gate; code mode withdraws them instead.
      const authorTools = root.tools.filter((tool) => AUTHOR_DIRECT_TOOL_NAMES.includes(tool.name));
      expect(authorTools.map((tool) => tool.name).sort()).toEqual(
        ['describe_author_tools', 'open_authoring_file', 'use_author_tools'].sort(),
      );
      for (const tool of authorTools) expect(tool.when).toBeUndefined();
      expect(root.restrictions).toEqual([
        { excludedTools: ['open_authoring_file', 'describe_author_tools', 'use_author_tools'] },
      ]);
    }
    await first.dispose?.();
    await vi.waitFor(() => expect(removed).toHaveBeenCalledTimes(1));
    expect(first.withdrawn).toHaveBeenCalledTimes(1);
    expect(second.withdrawn).not.toHaveBeenCalled();
    await expect(members.describe()).rejects.toThrow();
    await second.dispose?.();
    await vi.waitFor(() => expect(removed).toHaveBeenCalledTimes(2));
    expect(second.withdrawn).toHaveBeenCalledTimes(1);
  });

  it('routes a validated workspace call with its authenticated connection ID', async () => {
    const received = vi.fn(() => true);
    const registry = createPoPluginRegistry();
    const host = createPoServerHost({
      scope: 'workspace',
      context: {
        scope: 'workspace',
        workspaceId: 'work-1',
        workspaceRoot: '/repo',
        receiveChannel: received,
        onNotice: vi.fn(),
      },
      pluginRegistry: registry,
      channelHost: {
        sessions: () => [],
        directEvents: { publish: vi.fn(), subscribe: () => () => undefined, close: vi.fn() },
        publish: vi.fn(),
        requestSessionApi: async () => new Response(null, { status: 204 }),
        onNotice: vi.fn(),
      },
    });
    const scope = await PoServerScope.open('workspace');
    await scope.serve({ host, platform: createNodePlatform() });
    expect(await scope.install([authorServerPlugin])).toEqual([authorServerPlugin.name]);
    const call = {
      mount: { scope: 'workspace', workspaceId: 'work-1' },
      service: 'author.bridge',
      method: 'send',
      input: { sessionId: 'session-1', message: { alias: 'review', kind: 'register', generation: 1 } },
    };
    await expect(registry.invoke(call, 'client-to-server', { connectionId: 'client-1' })).resolves.toEqual({});
    expect(received).toHaveBeenCalledWith('session-1', 'author_webmcp', call.input.message, 'client-1');
    await expect(registry.invoke(call, 'client-to-server')).rejects.toThrow('authenticated browser connection');
    await expect(
      registry.invoke(
        { ...call, input: { sessionId: 'session-1', message: { kind: 'register' } } },
        'client-to-server',
        { connectionId: 'client-1' },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await scope.dispose();
    host.dispose();
    registry.dispose();
  });
  it('uses the live scoped workflow policy for previews without a running agent', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'author-workflow-scope-'));
    // Artifact storage is a host contract, so it binds on a host scope above this session.
    const hostScope = await PoServerScope.open('host');
    scopes.push(hostScope);
    const logs = vi.fn();
    const harness = await hostContext('session', hostScope, logs);
    const environment = { HOME: home, PI_CODING_AGENT_DIR: path.join(home, 'agent') };
    const relative = 'workflow/workspaces/repo/error/run/report.md';
    const artifact = path.join(environment.PI_CODING_AGENT_DIR, 'po-artifacts', 'owner', relative);
    await fs.mkdir(path.dirname(artifact), { recursive: true });
    await fs.writeFile(artifact, '# Workflow output');
    Object.assign(harness.host.context, { cwd: home, sessionId: 'owner', environment });
    using session = vi.spyOn(authorApi, 'createAuthorSessionApi');
    const dispose = await harness.apply();
    using start = vi.spyOn(session.mock.results[0]!.value.api, 'start');
    const handler = harness.registered[0]!.start({
      scope: 'session',
      cwd: home,
      sessionId: 'owner',
      environment,
      onNotice: () => {},
    });
    const read = (target = handler) =>
      target.fetch(new Request(`http://po/file?path=${encodeURIComponent(`artifact:${relative}`)}`));
    try {
      const denied = await read();
      expect(denied.status).toBe(403);
      await denied.body?.cancel();
      const release = await hostScope.bind(ARTIFACTS_CONTRACT, {
        workflowVisible: (relativePath: string) => relativePath === relative,
      } as never);
      const allowed = await read();
      expect(allowed.status).toBe(200);
      expect(await allowed.text()).toBe('# Workflow output');
      await release();
      const revoked = await read();
      expect(revoked.status).toBe(403);
      await revoked.body?.cancel();
      await dispose?.();
      // The host rejects retired routes with 503 before Author runs. Check the retained Author handler directly.
      expect((await read()).status).toBe(503);
      expect((await read(start.mock.results[0]!.value)).status).toBe(403);
      expect(logs.mock.calls).toEqual(Array.from({ length: 3 }, () => [['po_author.request_finished'], {}]));
    } finally {
      handler.close();
      await dispose?.();
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});

describe('Author prompt resource', () => {
  // Source and compiled resolution is the shared reader's contract, covered by
  // po-core's packageResource test. What is local is that this package ships
  // the file the resource names.
  it('reads the published prompt', async () => {
    await expect(authorPromptResource.read()).resolves.toContain('name: help-how-to-author');
  });
});
