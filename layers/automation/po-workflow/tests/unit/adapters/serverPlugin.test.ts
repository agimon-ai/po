import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoHostTelemetryService } from '@agimon-ai/po-contract';
import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PO_SESSION_TEMP_DIR } from '@agimon-ai/po-core/platform';
import { defineContribution, defineEffectServerPlugin } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_ASYNC_CONTEXT_CONTRACT,
  PO_FS_CONTRACT,
  PO_HOST_NETWORK_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_HOST_TERMINAL_CONTRACT,
  PO_MODULE_LOADER_CONTRACT,
  PO_SESSION_FILES_CONTRACT,
  PoServerScope,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';
import {
  PO_WORKFLOW_DEFINITION_SOURCES_CONTRACT,
  type PoWorkflowDefinitionSourcesService,
} from '@agimon-ai/po-core/workflow';
import { createPoDb } from '@agimon-ai/po-db';
import { createNodePlatform, openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import { createScaffoldRegistry } from '@agimon-ai/po-scaffold';
import { Effect, Logger, Tracer } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import migrations from '../../../generated/migrations';
import { serverPlugin as workflowServerPlugin } from '../../../generated/server';
import hostRoot from '../../../src/extensions/(backend)/root.server';
import { PO_WORKFLOW_STORE_CONTRACT, SCAFFOLD_REGISTRY_CONTRACT } from '../../../src/schemas/workflowContracts';
import { WORKFLOW_ARTIFACT_CONTRACT } from '../../../src/services/workflowArtifacts';
import { PO_WORKFLOW_HOST_CONTRACT, PO_WORKFLOW_SESSION_HOST_CONTRACT } from '../../../src/services/workflowHost';
import { createWorkflowHost as createEdgeWorkflowHost } from '../../../src/services/workflowHost/index.edge';
import { WORKFLOW_RECOVERY_SETTINGS_CONTRACT } from '../../../src/services/workflowRecoverySettings';
import type { WorkflowStorePort } from '../../../src/services/workflowStore/type';
import { WorkflowDefinitions } from '../../../src/services/workspaceEngine';
import { WORKFLOW_API_BASE_PATH } from '../../../src/types/webWorkflowTerminal';
import { bindWorkflowDatabase, storagePackages } from '../../helpers/workflowDatabase';

type MountedApi = Parameters<PoServerHostService['registerApi']>[0];

const scopes: PoServerScope[] = [];
const directories: string[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

async function hostContext(
  scope: PoServerHostService['scope'],
  parent?: PoServerScope,
  telemetry?: PoHostTelemetryService,
) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-workflow-plugin-'));
  directories.push(directory);
  const registered: MountedApi[] = [];
  const state = { disposed: 0 };
  const host: PoServerHostService = {
    scope,
    context: {
      scope,
      cwd: directory,
      homeDirectory: directory,
      environment: { HOME: directory, [PO_SESSION_TEMP_DIR]: directory },
      onNotice: () => undefined,
      directEvents: { publish: () => undefined, subscribe: () => () => undefined, close: () => undefined },
    },
    registerApi(candidate) {
      registered.push(candidate);
      // Idempotent like a real registration: both owners can release it during teardown.
      let live = true;
      return {
        mounted: true,
        dispose: () => {
          if (!live) return;
          live = false;
          state.disposed += 1;
        },
      };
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
  const serverScope = await PoServerScope.open(scope, parent);
  scopes.push(serverScope);
  await serverScope.serve({
    host,
    platform: { ...createNodePlatform({ homeDirectory: directory, temporaryDirectory: directory }), telemetry },
  });
  // The session root mounts beside the agent's headless host, as a real session does.
  if (scope === 'session') {
    const registration = () => ({ dispose: () => undefined });
    await serverScope.bind(PoHeadlessHost, {
      context: {
        sessionId: `session-${directories.length}`,
        session: {},
        cwd: directory,
        environment: {},
        client: { notify: async () => undefined, request: async () => undefined, setStatus: () => undefined },
      },
      registerResource: registration,
      registerTool: registration,
      registerCommand: registration,
      registerHook: registration,
      registerToolRestriction: registration,
      // A session API mounts as an activity; start only those, as an active session would.
      registerActivity: (activity: { name: string; start: () => unknown }) => {
        if (!activity.name.startsWith('api:')) return { dispose: () => undefined };
        const stop = activity.start();
        return { dispose: () => (typeof stop === 'function' ? stop() : undefined) };
      },
    } as unknown as PoHeadlessHostService);
  }
  return { serverScope, host, registered, state };
}

describe('workflowServerPlugin', () => {
  it('declares its host and scope dependencies', () => {
    expect(workflowServerPlugin.injects.host).toEqual([
      PO_FS_CONTRACT,
      PO_HOST_RUNTIME_CONTRACT,
      PO_HOST_PROCESS_CONTRACT,
    ]);
    expect(workflowServerPlugin.injects.session).toEqual([
      PO_FS_CONTRACT,
      PO_HOST_RUNTIME_CONTRACT,
      PO_HOST_PROCESS_CONTRACT,
      PoHeadlessHost,
      PO_SESSION_FILES_CONTRACT,
      PO_ASYNC_CONTEXT_CONTRACT,
      WorkflowDefinitions,
    ]);
    expect(workflowServerPlugin.optionalHostCapabilities?.host).toEqual([
      PO_HOST_NETWORK_CONTRACT,
      PO_HOST_TERMINAL_CONTRACT,
      PO_MODULE_LOADER_CONTRACT,
    ]);
    expect(workflowServerPlugin.optionalHostCapabilities?.session).toEqual([
      PO_HOST_NETWORK_CONTRACT,
      PO_HOST_TERMINAL_CONTRACT,
      PO_MODULE_LOADER_CONTRACT,
    ]);
  });

  it('mounts host and session roots on Workers-like platforms without optional node-only host capabilities', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-workflow-workers-'));
    directories.push(directory);
    const basePlatform = createNodePlatform({ homeDirectory: directory, temporaryDirectory: directory });
    const workersPlatform = {
      ...basePlatform,
      hostNetwork: undefined,
      hostTerminal: undefined,
      moduleLoader: undefined,
    };
    const makeHost = (scope: PoServerHostService['scope']): PoServerHostService => ({
      scope,
      context: {
        scope,
        cwd: directory,
        homeDirectory: directory,
        environment: { HOME: directory, [PO_SESSION_TEMP_DIR]: directory },
        onNotice: () => undefined,
        directEvents: { publish: () => undefined, subscribe: () => () => undefined, close: () => undefined },
      },
      registerApi: () => ({ mounted: true, dispose: () => undefined }),
      registerChannel: () => ({ mounted: true, dispose: () => undefined }),
      registerMethod: () => ({ mounted: true, dispose: () => undefined }),
      mounted: () => [],
      mountedChannels: () => [],
    });
    const hostScope = await PoServerScope.open('host');
    scopes.push(hostScope);
    await hostScope.serve({ host: makeHost('host'), platform: workersPlatform });
    expect(await hostScope.install([workflowServerPlugin])).toEqual([workflowServerPlugin.name]);

    const sessionScope = await PoServerScope.open('session', hostScope);
    scopes.push(sessionScope);
    await sessionScope.serve({ host: makeHost('session'), platform: workersPlatform });
    const registration = () => ({ dispose: () => undefined });
    await sessionScope.bind(PoHeadlessHost, {
      context: {
        sessionId: 'session-workers',
        session: {},
        cwd: directory,
        environment: {},
        client: { notify: async () => undefined, request: async () => undefined, setStatus: () => undefined },
      },
      registerResource: registration,
      registerTool: registration,
      registerCommand: registration,
      registerHook: registration,
      registerToolRestriction: registration,
      registerActivity: registration,
    } as unknown as PoHeadlessHostService);
    expect(await sessionScope.install([workflowServerPlugin])).toEqual([workflowServerPlugin.name]);

    const hostWorkflowHost = hostScope.resolve(PO_WORKFLOW_HOST_CONTRACT);
    const sessionWorkflowHost = sessionScope.resolve(PO_WORKFLOW_SESSION_HOST_CONTRACT);
    expect(hostWorkflowHost).toBeDefined();
    expect(sessionWorkflowHost).toBeDefined();
    for (const candidate of [hostWorkflowHost!, sessionWorkflowHost!]) {
      expect(() => candidate.writeStdout('x')).toThrow(/HostTerminal/);
      expect(() => candidate.importJobTools(path.join(directory, 'missing.mjs'))).toThrow(/ModuleLoader/);
      await expect(
        candidate.serveTerminal({
          service: {} as never,
          runKey: 'workers-test',
          socketPath: path.join(directory, 'term.sock'),
        }),
      ).rejects.toThrow(/HostNetwork/);
    }
  });

  it('admits optional hostNetwork, hostTerminal, and moduleLoader at Node host and session roots through packageScope', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-workflow-node-opt-'));
    directories.push(directory);
    const modulePath = path.join(directory, 'tool.mjs');
    fs.writeFileSync(modulePath, 'export default { ok: true };');
    const basePlatform = createNodePlatform({ homeDirectory: directory, temporaryDirectory: directory });
    const writes: string[] = [];
    const nodePlatform = {
      ...basePlatform,
      hostTerminal: {
        ...basePlatform.hostTerminal,
        writeStdout: (text: string) => {
          writes.push(text);
        },
      },
    };
    const makeHost = (scope: PoServerHostService['scope']): PoServerHostService => ({
      scope,
      context: {
        scope,
        cwd: directory,
        homeDirectory: directory,
        environment: { HOME: directory, [PO_SESSION_TEMP_DIR]: directory },
        onNotice: () => undefined,
        directEvents: { publish: () => undefined, subscribe: () => () => undefined, close: () => undefined },
      },
      registerApi: () => ({ mounted: true, dispose: () => undefined }),
      registerChannel: () => ({ mounted: true, dispose: () => undefined }),
      registerMethod: () => ({ mounted: true, dispose: () => undefined }),
      mounted: () => [],
      mountedChannels: () => [],
    });
    const hostScope = await PoServerScope.open('host');
    scopes.push(hostScope);
    await hostScope.serve({ host: makeHost('host'), platform: nodePlatform });
    expect(await hostScope.install([workflowServerPlugin])).toEqual([workflowServerPlugin.name]);

    const sessionScope = await PoServerScope.open('session', hostScope);
    scopes.push(sessionScope);
    await sessionScope.serve({ host: makeHost('session'), platform: nodePlatform });
    const registration = () => ({ dispose: () => undefined });
    await sessionScope.bind(PoHeadlessHost, {
      context: {
        sessionId: 'session-node-opt',
        session: {},
        cwd: directory,
        environment: {},
        client: { notify: async () => undefined, request: async () => undefined, setStatus: () => undefined },
      },
      registerResource: registration,
      registerTool: registration,
      registerCommand: registration,
      registerHook: registration,
      registerToolRestriction: registration,
      registerActivity: registration,
    } as unknown as PoHeadlessHostService);
    expect(await sessionScope.install([workflowServerPlugin])).toEqual([workflowServerPlugin.name]);

    const hostWorkflowHost = hostScope.resolve(PO_WORKFLOW_HOST_CONTRACT);
    const sessionWorkflowHost = sessionScope.resolve(PO_WORKFLOW_SESSION_HOST_CONTRACT);
    expect(hostWorkflowHost).toBeDefined();
    expect(sessionWorkflowHost).toBeDefined();
    for (const [label, candidate] of [
      ['host', hostWorkflowHost!],
      ['session', sessionWorkflowHost!],
    ] as const) {
      candidate.writeStdout(`ping-${label}`);
      const loaded = (await candidate.importJobTools(modulePath)) as { default?: { ok?: boolean } };
      expect(loaded.default).toEqual({ ok: true });
      const socketPath = path.join(directory, `${label}.sock`);
      const server = await candidate.serveTerminal({
        service: {} as never,
        runKey: `node-test-${label}`,
        socketPath,
      });
      await server.close();
    }
    expect(writes).toEqual(['ping-host', 'ping-session']);
  });

  it('registers the scoped workflow API on the hub', async () => {
    const harness = await hostContext('host');
    expect(await harness.serverScope.install([workflowServerPlugin])).toEqual([workflowServerPlugin.name]);
    expect(harness.registered).toHaveLength(1);
    expect(harness.registered[0]?.basePath).toBe(WORKFLOW_API_BASE_PATH);
    expect(harness.registered[0]?.start).toBeTypeOf('function');
  });

  it('borrows the host tracer for a mounted request without draining the host on close', async () => {
    const span = vi.fn(Tracer.nativeTracer.span);
    const flush = vi.fn(async () => undefined);
    const harness = await hostContext('host', undefined, {
      tracer: Tracer.make({ span }),
      logger: Logger.make(() => undefined),
      endpointSource: 'none',
      flush,
    });
    await harness.serverScope.install([workflowServerPlugin]);
    const api = harness.registered[0]!.start(harness.host.context);
    try {
      expect((await api.fetch(new Request('https://po.test/catalog'))).status).toBe(200);
      expect(span).toHaveBeenCalledWith(expect.objectContaining({ name: 'po_workflow.request' }));
    } finally {
      await Promise.resolve(api.close?.());
      await harness.serverScope.uninstall([workflowServerPlugin.name]);
    }
    expect(flush).not.toHaveBeenCalled();
  });

  it('registers the workflows template set at host scope and disposes it', async () => {
    const harness = await hostContext('host');
    const registry = createScaffoldRegistry();
    await harness.serverScope.bind(SCAFFOLD_REGISTRY_CONTRACT, registry);
    await harness.serverScope.install([workflowServerPlugin]);
    expect(registry.list()).toMatchObject([{ source: { id: 'workflows' }, owner: '@agimon-ai/po-workflow' }]);
    await harness.serverScope.dispose();
    expect(registry.list()).toEqual([]);
  });

  it('honours an admitted edge host in both roots without a CLI or terminal', async () => {
    // The admitting host binds its edge host at host scope; the session root takes it instead of a native one.
    const hostScope = await PoServerScope.open('host');
    scopes.push(hostScope);
    const harness = await hostContext('session', hostScope);
    const edge = createEdgeWorkflowHost({
      cwd: harness.host.context.cwd!,
      homeDirectory: harness.host.context.homeDirectory!,
      environment: {},
    });
    await hostScope.bind(PO_WORKFLOW_HOST_CONTRACT, edge);
    await harness.serverScope.install([workflowServerPlugin]);
    expect(harness.serverScope.resolve(PO_WORKFLOW_HOST_CONTRACT)).toBe(edge);
    expect(harness.registered).toHaveLength(1);
  });

  it('unregisters the API when disposed', async () => {
    const harness = await hostContext('host');
    await harness.serverScope.install([workflowServerPlugin]);
    await harness.serverScope.dispose();
    expect(harness.state.disposed).toBe(1);
  });

  it('registers an independent API and native host on each session scope', async () => {
    const first = await hostContext('session');
    const second = await hostContext('session');
    await first.serverScope.install([workflowServerPlugin]);
    await second.serverScope.install([workflowServerPlugin]);
    expect(first.registered).toHaveLength(1);
    expect(second.registered).toHaveLength(1);
    expect(first.registered[0]?.basePath).toBe(WORKFLOW_API_BASE_PATH);
    expect(second.registered[0]).not.toBe(first.registered[0]);
    expect(first.serverScope.resolve(PO_WORKFLOW_HOST_CONTRACT)).toBeDefined();
    // Standalone: the session built the workspace root itself, so its own services published the sources.
    expect(first.serverScope.resolve(PO_WORKFLOW_DEFINITION_SOURCES_CONTRACT)).toBeDefined();
    expect(second.serverScope.resolve(PO_WORKFLOW_HOST_CONTRACT)).not.toBe(
      first.serverScope.resolve(PO_WORKFLOW_HOST_CONTRACT),
    );
  });

  it('publishes the repo source to sessions when the global level built the shared root first', async () => {
    const global = await hostContext('host');
    await global.serverScope.install([workflowServerPlugin]);
    const workspace = await hostContext('workspace', global.serverScope);
    await workspace.serverScope.install([workflowServerPlugin]);
    const session = await hostContext('session', workspace.serverScope);
    await session.serverScope.install([workflowServerPlugin]);
    const sources = session.serverScope.resolve(PO_WORKFLOW_DEFINITION_SOURCES_CONTRACT) as
      | PoWorkflowDefinitionSourcesService
      | undefined;
    expect(sources?.list()).toEqual([{ source: 'repo', directory: workspace.host.context.cwd }]);
    // The session builds its own native host for its temporary directory; the workspace shares the host's.
    expect(session.serverScope.resolve(PO_WORKFLOW_HOST_CONTRACT)).not.toBe(
      workspace.serverScope.resolve(PO_WORKFLOW_HOST_CONTRACT),
    );
    expect(workspace.serverScope.resolve(PO_WORKFLOW_HOST_CONTRACT)).toBe(
      global.serverScope.resolve(PO_WORKFLOW_HOST_CONTRACT),
    );
  });

  it('rolls back host publications even if a follower throws during mount and another throws during cleanup', async () => {
    const { serverScope } = await hostContext('host');
    const stop = vi.fn(() => {
      throw new Error('visibility cleanup failed');
    });
    await serverScope.bind(WORKFLOW_ARTIFACT_CONTRACT, {
      rootForSession: async () => undefined,
      registerWorkflowVisibility: () => stop,
    });
    const registry = createScaffoldRegistry();
    vi.spyOn(registry, 'register').mockImplementation(() => {
      throw new Error('scaffold failed');
    });
    await serverScope.bind(SCAFFOLD_REGISTRY_CONTRACT, registry);
    expect(await serverScope.install([workflowServerPlugin])).toEqual([]);
    expect(stop).toHaveBeenCalledOnce();
    expect(serverScope.resolve(PO_WORKFLOW_HOST_CONTRACT)).toBeUndefined();
  });

  it('withdraws session publications if the tracker cannot seed the panel', async () => {
    const { serverScope, host } = await hostContext('session');
    const publish = vi.spyOn(host.context.directEvents!, 'publish').mockImplementation(() => {
      throw new Error('panel failed');
    });
    expect(await serverScope.install([workflowServerPlugin])).toEqual([]);
    expect(publish).toHaveBeenCalled();
    expect(serverScope.resolve(PO_WORKFLOW_SESSION_HOST_CONTRACT)).toBeUndefined();
    expect(serverScope.resolve(PO_WORKFLOW_DEFINITION_SOURCES_CONTRACT)).toBeUndefined();
  });

  it('drains a withdrawn database open before teardown without closing the borrowed database', async () => {
    const { serverScope } = await hostContext('host');
    await serverScope.install(await storagePackages(workflowServerPlugin, 'host'));
    const db = createPoDb({ database: await openNodeSqliteDatabase(':memory:') });
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    // Hold the workflow namespace migration open, the way a slow first open would.
    const namespace = db.namespace.bind(db);
    const open = vi.fn();
    const spy = vi.spyOn(db, 'namespace').mockImplementation((prefix, options) => {
      const real = namespace(prefix, options);
      return {
        ...real,
        migrate: async (migrations) => {
          open();
          await gate;
          return real.migrate(migrations);
        },
      };
    });
    try {
      const withdraw = await bindWorkflowDatabase(serverScope, db);
      await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
      await withdraw();
      const closed = vi.fn();
      const teardown = serverScope.uninstall([workflowServerPlugin.name]).then(closed);
      await new Promise((resolve) => setImmediate(resolve));
      expect(closed).not.toHaveBeenCalled();
      finish();
      await teardown;
      expect(serverScope.resolve(PO_WORKFLOW_STORE_CONTRACT)).toBeUndefined();
      expect(await db.connection.all('SELECT 1 AS available')).toEqual([{ available: 1 }]);
    } finally {
      spy.mockRestore();
      await db.close();
    }
  });

  it('opens the workflow store on the shared database and releases it on dispose', async () => {
    const harness = await hostContext('host');
    const db = createPoDb({ database: await openNodeSqliteDatabase(':memory:') });
    const withdraw = await bindWorkflowDatabase(harness.serverScope, db);
    let root: { workflowStore(): WorkflowStorePort | undefined } | undefined;
    const plugin = defineEffectServerPlugin({
      name: 'workflow-store-test',
      host: {
        roots: [hostRoot],
        contributions: {
          api: [
            defineContribution(
              Effect.map(hostRoot.tag, (value) => {
                root = value;
                return undefined;
              }),
            ),
          ],
        },
      },
    });
    await harness.serverScope.install(await storagePackages(plugin, 'host'));
    await vi.waitFor(() => expect(root?.workflowStore()).toBeDefined());
    const tables = await db.connection.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      migrations[0].prefix + '_runs',
    );
    expect(tables).toHaveLength(1);
    const first = root?.workflowStore();
    await withdraw();
    await vi.waitFor(() => expect(root?.workflowStore()).toBeUndefined());
    await bindWorkflowDatabase(harness.serverScope, db);
    await vi.waitFor(() => expect(root?.workflowStore()).toBeDefined());
    expect(root?.workflowStore()).not.toBe(first);
    await harness.serverScope.dispose();
    expect(root?.workflowStore()).toBeUndefined();
    await db.close();
  });

  it('declares WORKFLOW_RECOVERY_SETTINGS_CONTRACT in host root publishes', () => {
    expect(hostRoot.publishes).toContain(WORKFLOW_RECOVERY_SETTINGS_CONTRACT);
  });

  it('opens a late-bound po/db without relying on a mount-time snapshot', async () => {
    const harness = await hostContext('host');
    const db = createPoDb({ database: await openNodeSqliteDatabase(':memory:') });
    let root: { workflowStore(): WorkflowStorePort | undefined } | undefined;
    const plugin = defineEffectServerPlugin({
      name: 'workflow-late-db-test',
      host: {
        roots: [hostRoot],
        contributions: {
          api: [
            defineContribution(
              Effect.map(hostRoot.tag, (value) => {
                root = value;
                return undefined;
              }),
            ),
          ],
        },
      },
    });
    await harness.serverScope.install(await storagePackages(plugin, 'host'));
    expect(root?.workflowStore()).toBeUndefined();
    await bindWorkflowDatabase(harness.serverScope, db);
    await vi.waitFor(() => expect(root?.workflowStore()).toBeDefined());
    await harness.serverScope.dispose();
    await db.close();
  });
});
