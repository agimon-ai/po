import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createCodemodeRegistry } from '@agimon-ai/po-codemode';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { HeadlessSessionHost, HeadlessSessionHostOptions } from '@agimon-ai/po-core/headlessSessionHost';
import {
  PO_HELP_WHEN as HELP_WHEN,
  PO_SELF_IMPROVE_CONTRACT,
  SessionAdminHost,
  type PoSelfImprove,
  type SessionAdminHostService,
} from '@agimon-ai/po-core/help';
import { PO_API_ROUTE_PREFIX } from '@agimon-ai/po-core/packageApi';
import { serveSessionApis } from '@agimon-ai/po-core/packageApiServer';
import { defineEffectServerPlugin, defineRoot } from '@agimon-ai/po-core/pluginAbi';
import {
  createPoServerHost,
  PO_ISOLATE_CONTRACT,
  PoServerScope,
  type PoServerBundleEntry,
} from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { MODE_COMMAND } from '@agimon-ai/po-mode/command';
import { serverPlugin as modeServerPlugin } from '@agimon-ai/po-mode/extensions/server';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Effect, Logger, Tracer } from 'effect';
import { Type } from 'typebox';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin as helpServerPlugin } from '../../generated/server';
import {
  HELP_BRAIN_GUIDANCE,
  HELP_GUIDANCE,
  HELP_RELOAD_GUIDANCE,
  HELP_STATUS_TOOL_NAME,
  HELP_CREATE_TEMPLATE_SKILL,
  HELP_CUSTOMISE_TEMPLATE_SKILL,
  HELP_SELF_IMPROVE_SKILL,
  HELP_SESSION_ADMIN_SKILL,
  HELP_SKILL,
  HELP_CHATGPT_SKILL,
  HELP_NATIVE_SKILL,
  HELP_CODEMODE_SKILL,
  HELP_DASHBOARD_SKILL,
  HELP_BRAIN_SKILL,
  HELP_PACKAGE_SOURCE,
  HELP_COMMAND_NAME,
  HELP_MODE_ID,
} from '../../src/constants/help';
import type { BrainLifecycle, BrainOperations } from '../../src/services/brain/type';
import type { BrainHealth, BrainLatentGraph } from '../../src/types/apiRoutes';
import type { BrainGraph, BrainLifecycleGraph } from '../../src/types/brainGraph';

const TEST_ID = 'test';
const PLAN_MODE = 'plan';
const DASHBOARD_CONTENT_MARKER = 'dashboard-tiles';

const READ_TOOL = 'read';
const SELF_IMPROVE_NAMESPACE = 'selfImprove';
const SESSION_ADMIN_NAMESPACE = 'sessionAdmin';
const BRAIN_NAMESPACE = 'brain';
const BROKEN_SKILL = 'broken-help';
const PRIVATE_FIXTURE_ERROR = 'fixture-sensitive-error';

const FIXTURE_PACKAGE = '@fixture/help-contributor';
const FIXTURE_TOOL = 'fixture_diagnostic';
const FIXTURE_SKILL = 'fixture-help';
const LATE_SKILL = 'late-help';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function fixture(
  withReload = true,
  environment: Record<string, string> = {},
  liveObjects?: boolean,
  withCodemode = true,
  bindHealth?: (scope: PoServerScope) => Promise<void>,
) {
  // Exercise the built host without exporting a production construction API solely for tests.
  const hostModule = (await import(
    new URL('../../../../core/po-core/dist/src/systems/main/adapters/headlessSessionHost.mjs', import.meta.url).href
  )) as { createHeadlessSessionHost(options: HeadlessSessionHostOptions): Promise<HeadlessSessionHost> };
  const directHarnessRuntime = (await import(
    new URL('../../../../core/po-core/dist/src/server/directHarnessRuntime.mjs', import.meta.url).href
  )) as { createDirectHarnessRuntime(options: { systemPrompt?: () => Promise<object> }): Promise<unknown> };
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'po-help-headless-'));
  cleanup.push(() => rm(cwd, { recursive: true, force: true }));
  const agentDir = path.join(cwd, 'agent');
  await mkdir(agentDir);
  const model = {
    id: TEST_ID,
    name: 'Test',
    provider: TEST_ID,
    api: 'openai-completions',
    baseUrl: 'http://localhost',
    reasoning: false,
    input: ['text'],
    contextWindow: 65536,
    maxTokens: 128,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
  vi.spyOn(ModelRuntime, 'create').mockResolvedValue({
    getAuth: vi.fn(),
    registerProvider: vi.fn(),
    getModel: () => model,
    getModels: () => [model],
    getAvailable: async () => [model],
  } as unknown as ModelRuntime);
  const candidates: PoServerBundleEntry[] = [HELP_PACKAGE_SOURCE, '@agimon-ai/po-mode', FIXTURE_PACKAGE].map(
    (packageName) => ({
      packageName,
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: TEST_ID, layer: 'default' }],
    }),
  );
  const createRuntime = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
  const hostScope = await PoServerScope.open('host');
  const workspaceScope = await PoServerScope.open('workspace', hostScope);
  const span = vi.fn(Tracer.nativeTracer.span);
  const telemetry = {
    tracer: Tracer.make({ span }),
    logger: Logger.make(() => undefined),
    endpointSource: 'none' as const,
    flush: async () => undefined,
  };
  const current = await hostModule.createHeadlessSessionHost({
    platform: createNodePlatform({ sessionsRoot: path.join(cwd, 'sessions') }),
    cwd,
    repoRoot: cwd,
    sessionId: 'help-integration',
    sessionName: 'Help integration',
    environment: { HOME: cwd, ...environment },
    candidates,
    modelSettings: { default: `${TEST_ID}/${TEST_ID}` },
    piExtensions: false,
    selection: { preset: TEST_ID, activeLayers: [], domains: [], state: { mode: [PLAN_MODE] } },
  });
  cleanup.push(async () => {
    await current.dispose();
    await workspaceScope.dispose();
    await hostScope.dispose();
  });
  // Code mode as po-codemode provides it: a registered namespace is active only while its declarative mode matches.
  let modes = (): readonly string[] => [];
  class ActiveNamespaces extends Map<string, PoCodemodeNamespace> {
    private active(namespace: PoCodemodeNamespace | undefined) {
      const mode = (namespace?.when as { state?: { mode?: string } } | undefined)?.state?.mode;
      return namespace !== undefined && (!mode || modes().includes(mode));
    }
    override get(name: string) {
      const namespace = super.get(name);
      return this.active(namespace) ? namespace : undefined;
    }
    override has(name: string) {
      return this.get(name) !== undefined;
    }
    override values() {
      return [...super.values()].filter((namespace) => this.active(namespace)).values();
    }
  }
  const namespaces = new ActiveNamespaces();
  if (liveObjects !== undefined) await hostScope.bind(PO_ISOLATE_CONTRACT, { liveObjects, run: vi.fn() } as never);
  await bindHealth?.(hostScope);
  if (withReload) {
    await hostScope.bind(PO_SELF_IMPROVE_CONTRACT, {
      reload: async () => ({ installed: [], removed: [], failed: [] }),
      refresh: async () => undefined,
    } satisfies PoSelfImprove as never);
  }
  const skillPath = path.join(cwd, 'SKILL.md');
  await writeFile(skillPath, '---\nname: fixture-help\ndescription: Diagnose the fixture\n---\n# Fixture help\n');
  // The contributor's owner view of the session host, so the test can add and withdraw registrations late.
  let owner!: PoHeadlessHostService;
  const registrations: { dispose(): void }[] = [];
  const contributorPlugin = defineEffectServerPlugin({
    name: FIXTURE_PACKAGE,
    session: {
      roots: [
        defineRoot(
          Effect.gen(function* () {
            const host = yield* PoHeadlessHost;
            owner = host;
            registrations.push(
              host.registerHook({
                event: 'operation_after',
                when: HELP_WHEN,
                name: 'observe-fixture-operation',
                description: 'Observes operations while Help is active.',
                handle() {},
              }),
            );
            if (liveObjects !== undefined)
              registrations.push(
                host.registerTool({
                  name: 'exec',
                  description: 'Fixture code mode',
                  parameters: Type.Object({}),
                  execute: async () => ({ content: [] }),
                }),
              );
            registrations.push(
              host.registerTool({
                name: READ_TOOL,
                description: 'Ordinary read',
                parameters: Type.Object({}),
                execute: async () => ({ content: [{ type: 'text', text: 'ordinary' }] }),
              }),
              host.registerTool({
                name: FIXTURE_TOOL,
                description: 'Inspect fixture',
                parameters: Type.Object({}),
                when: HELP_WHEN,
                execute: async () => ({ content: [{ type: 'text', text: 'inspected' }] }),
              }),
              host.registerResource({
                name: FIXTURE_SKILL,
                description: 'Diagnose the fixture',
                kind: 'skill',
                path: skillPath,
                when: HELP_WHEN,
                read: () => '# Fixture help',
              }),
            );
          }),
          { id: 'fixture/help-contributor', inject: [PoHeadlessHost] },
        ),
      ],
      contributions: {},
    },
  });
  const contributor = {
    dispose: async () => {
      for (const registration of registrations.splice(0).reverse()) registration.dispose();
    },
  };
  for (const scope of [hostScope, workspaceScope]) {
    const host = createPoServerHost({
      scope: scope.level,
      context: { scope: scope.level, cwd, onNotice: vi.fn(), environment: { HOME: cwd, ...environment } },
    });
    await scope.serve({ host, platform: createNodePlatform() });
    await scope.install([helpServerPlugin]);
  }
  let sessionScope!: PoServerScope;
  const apis = await serveSessionApis({
    platform: { ...createNodePlatform(), telemetry },
    sessionId: 'help-integration',
    cwd,
    environment: { HOME: cwd, ...environment },
    hubToken: 'test',
    apis: [],
    parentScope: workspaceScope,
    packages: [
      { declaration: candidates[1]!, plugin: modeServerPlugin },
      { declaration: candidates[0]!, plugin: helpServerPlugin },
      { declaration: candidates[2]!, plugin: contributorPlugin },
    ],
    directEvents: { publish: () => undefined, subscribe: () => () => undefined, close: () => undefined },
    async preparePackages(scope) {
      sessionScope = scope;
      scope.admitStaticParticipant(candidates[1]!, modeServerPlugin);
      scope.admitStaticParticipant(candidates[0]!, helpServerPlugin);
      await current.preparePackages(scope);
      if (!withCodemode) return;
      await scope.bind(PO_CODEMODE_CONTRACT, {
        list: () => [...namespaces.values()],
        membersOf: (source: Pick<PoCodemodeNamespace, 'name' | 'declarations'>) =>
          createCodemodeRegistry().membersOf?.(source) ?? [],
        register: (_source: string, namespace: PoCodemodeNamespace) => {
          namespaces.set(namespace.name, namespace);
          return { dispose: () => namespaces.delete(namespace.name) };
        },
      } as never);
    },
    activatePackages: current.activatePackages,
    canDispatch: current.canDispatch,
    onNotice: vi.fn(),
  });
  cleanup.push(() => apis.close());
  vi.spyOn(current.runtime, 'resume').mockResolvedValue(false);
  const sections = createRuntime.mock.calls.at(-1)![0].systemPrompt!;
  const prompt = async () => Object.values(await sections()).join('\n\n');
  const brainApi = (route: string) => apis.request(new Request(`http://host${PO_API_ROUTE_PREFIX}/brain${route}`));
  modes = () => current.host?.context.selection.state?.['mode'] ?? [];
  return {
    current,
    hostScope,
    sessionScope,
    contributor,
    owner: () => owner,
    skillPath,
    prompt,
    sections,
    namespaces,
    brainApi,
    span,
  };
}

describe('Help on the real headless host', () => {
  it('discovers a dormant session without opening it and reports live CLI health on first submit', async () => {
    // Exercise the CLI routes in memory, without starting a listener or contacting a provider.
    const cli = new URL('../../../../cli/po-cli/src/builders/server/', import.meta.url);
    const { createHeadlessServerState } = await import(new URL('headlessServerState.ts', cli).href);
    const { handleSessionRoutes } = await import(new URL('headlessSessionRoutes.ts', cli).href);
    const { bindPackageHealth } = await import(new URL('packageHealth.ts', cli).href);
    const { poProtocol } = await import(new URL('../../../../core/po-transport/dist/index.mjs', import.meta.url).href);
    const record = { sessionId: 'help-integration', workspaceId: TEST_ID, cwd: '/repo', createdAt: 1 };
    let current: HeadlessSessionHost | undefined;
    let degraded = false;
    const submitPrompt = vi.fn(async () => ({
      ordinaryReceipt: {
        status: 'admitted',
        intent: 'ordinary_prompt',
        clientRequestId: 'first',
        receiptId: 'accepted',
      },
      settled: Promise.resolve(),
    }));
    const reviveSession = vi.fn(async () => {
      ({ current } = await fixture(true, {}, undefined, true, (scope) =>
        bindPackageHealth(scope, {
          failures: () => [],
          busy: () => false,
          scopes: () => [],
          retained: () => 0,
          persistenceDegraded: () => degraded,
        }),
      ));
      await current.host!.dispatchCommand(MODE_COMMAND, HELP_MODE_ID);
      Object.assign(current.runtime, { submitPrompt });
    });
    const state = await createHeadlessServerState({
      protocol: poProtocol,
      originHostId: TEST_ID,
      dormantSessions: () => [record],
      reviveSession,
      headlessHub: {
        workspaces: () => [{ id: TEST_ID }],
        session: () => current && { ...record, host: current },
        lifecycle: { snapshot: () => current && { state: 'ready', attemptId: 1 } },
      },
    });
    cleanup.push(() => state.protocol.close());
    expect(state.dormant()).toEqual([record]);
    expect(reviveSession).not.toHaveBeenCalled();
    const response = { once: vi.fn(), writeHead: vi.fn(), end: vi.fn() };
    await handleSessionRoutes(state, {
      url: new URL('http://host/api/workspaces/test/sessions/help-integration/submit'),
      request: {
        method: 'POST',
        headers: {},
        async *[Symbol.asyncIterator]() {
          yield JSON.stringify({ message: 'Check Help', clientRequestId: 'first' });
        },
      },
      actor: { kind: 'host' },
      reaches: () => true,
      response,
    });
    expect(response.end).toHaveBeenCalledWith(JSON.stringify({ ok: true, receiptId: 'accepted' }));
    expect(submitPrompt).toHaveBeenCalledOnce();
    expect(reviveSession).toHaveBeenCalledOnce();
    expect(state.dormant()).toEqual([]);
    const surface = current!.toolSurface;
    const status = () =>
      surface.invokeTool({
        revision: surface.readSurface().revision,
        name: HELP_STATUS_TOOL_NAME,
        arguments: {},
      });
    expect((await status()).details).toMatchObject({
      lifecycle: {
        busy_host_restart_deferred: false,
        healthState: 'healthy',
        readiness: 'ready',
        retainedGenerations: 0,
        unresolvedRetirements: 0,
        probation: 0,
        quarantine: 0,
        persistenceDegraded: false,
      },
    });
    degraded = true;
    expect((await status()).details).toMatchObject({
      lifecycle: { healthState: 'degraded', persistenceDegraded: true },
    });
  });

  it('acknowledges before owner activation and applies only after compaction', async () => {
    const { current } = await fixture(false);
    const host = current.host!;
    let applying = false;
    const request = vi.fn(async (change: import('@agimon-ai/po-core/headless').SessionSwitchRequest) => {
      await change.validate();
      return { id: 'op', status: 'accepted' };
    });
    Object.assign(current.runtime, {
      settingsSwitch: { request, isApplying: () => applying, current: () => undefined },
    });
    try {
      await host.dispatchCommand(MODE_COMMAND, HELP_MODE_ID);
      expect(request).toHaveBeenCalledOnce();
      expect(host.context.selection.state?.['mode']).toEqual([PLAN_MODE]);
      const [pending] = request.mock.calls[0]!;
      await pending.validate();
      applying = true;
      await pending.apply();
      expect(host.context.selection.state?.['mode']).toEqual([PLAN_MODE, HELP_MODE_ID]);
      expect(request).toHaveBeenCalledOnce();
    } finally {
      delete current.runtime.settingsSwitch;
    }
  });

  it('reads described hooks and measured calls in the live Help session', async () => {
    const { current, namespaces, brainApi } = await fixture(false);
    const readMap = async () => (await (await brainApi('/lifecycle')).json()) as BrainLifecycleGraph;
    const host = current.host!;
    expect(host.inspectLifecycle().hooks.some((hook) => hook.source === FIXTURE_PACKAGE)).toBe(false);
    await host.dispatchCommand(MODE_COMMAND, HELP_MODE_ID);
    const brain = namespaces.get(BRAIN_NAMESPACE)!.bind({
      sessionId: host.context.sessionId,
      signal: new AbortController().signal,
      onDispose() {},
    }) as {
      lifecycle(input: { event: string }): Promise<BrainLifecycle>;
      graph(input: { kind: 'lifecycle' }): Promise<BrainGraph & { kind: 'lifecycle' }>;
    };
    const readHook = async () =>
      (await brain.lifecycle({ event: 'operation_after' })).hooks.find((hook) => hook.source === FIXTURE_PACKAGE);
    expect(await readHook()).toMatchObject({
      name: 'observe-fixture-operation',
      description: 'Observes operations while Help is active.',
      event: 'operation_after',
      order: 0,
      stats: { calls: 0 },
    });
    const before = await readMap();
    expect(before.ready).toBe(true);
    expect({ kind: 'lifecycle', ...before.graph }).toEqual(await brain.graph({ kind: 'lifecycle' }));
    expect(before.graph.nodes.find(({ label }) => label === 'observe-fixture-operation')?.detail).toContain('Calls: 0');
    await host.runOperation(
      { operation: { kind: 'codemode', name: 'fixture.read' }, callId: 'brain-fixture', args: [] },
      async () => true,
    );
    expect(await readHook()).toMatchObject({ stats: { calls: 1, errors: 0, lastDurationMs: expect.any(Number) } });
    const after = await readMap();
    expect(after.revision).toBe(before.revision);
    expect(after.graph.nodes.find(({ label }) => label === 'observe-fixture-operation')?.detail).toContain('Calls: 1');
  });
  it.each([true, false])('reads current tool and namespace declarations with liveObjects=%s', async (liveObjects) => {
    const { current, namespaces } = await fixture(false, {}, liveObjects);
    const bind = vi.fn(() => {
      throw new Error('Discovery must not bind a contributor.');
    });
    for (const name of ['portable', 'native'])
      namespaces.set(name, {
        name,
        summary: 'Fixture contributor',
        declarations: `declare const ${name}: {\n run(): Promise<void>;\n};`,
        ...(name === 'portable' ? { portable: true as const } : {}),
        bind,
      });
    const guidance = current.host!.readSkill(HELP_BRAIN_SKILL.name);
    expect(guidance).toContain('Memory or Scripts story');
    expect(guidance).toContain('without enabling');
    expect(namespaces.get(BRAIN_NAMESPACE)?.promptGuideline).toContain('call brain.related({ id })');
    // Brain is read-only and offered without Help mode.
    const brain = namespaces.get(BRAIN_NAMESPACE)!.bind({
      sessionId: current.host!.context.sessionId,
      signal: new AbortController().signal,
      onDispose() {},
    }) as { operations(input?: { name: string }): Promise<BrainOperations> };
    const catalog = await brain.operations();
    expect(catalog.hooks).toContain('interface PoOperationAfterResult');
    expect(catalog.operations.map((entry) => entry.name)).toContain('portable.run');
    expect(catalog.operations.some((entry) => entry.name === 'native.run')).toBe(liveObjects);
    // The fixture tool is Help-gated, so Brain lists it only once Help applies it.
    expect((await brain.operations({ name: FIXTURE_TOOL })).operations).toEqual([]);
    await current.host!.dispatchCommand(MODE_COMMAND, HELP_MODE_ID);
    expect(current.host!.readSkill(HELP_BRAIN_SKILL.name)).toBe(guidance);
    expect((await brain.operations({ name: FIXTURE_TOOL })).operations).toMatchObject([
      { kind: 'tool', name: FIXTURE_TOOL, schema: { type: 'object' } },
    ]);
    namespaces.delete('portable');
    expect((await brain.operations({ name: 'portable.' })).operations).toEqual([]);
    expect(bind).not.toHaveBeenCalled();
    await current.host!.dispatchCommand(MODE_COMMAND, HELP_MODE_ID);
    expect(namespaces.has(BRAIN_NAMESPACE)).toBe(true);
    await expect(brain.operations()).resolves.toMatchObject({ hooks: expect.any(String) });
  });
  it('offers the migration workflow only while Help is active', async () => {
    const { current } = await fixture(false);
    const name = 'help-how-to-db-migrations';
    expect(current.toolSurface.readSurface().skills.some((skill) => skill.name === name)).toBe(false);
    await current.host!.dispatchCommand(MODE_COMMAND, HELP_MODE_ID);
    const surface = current.toolSurface.readSurface();
    const guides = surface.skills.filter((skill) => skill.name === name);
    expect(guides).toHaveLength(1);
    const text = await current.toolSurface.readSkill(surface.revision, guides[0]!.uri);
    for (const step of ['scaffold-po-database', 'pnpm --filter @agimon-ai/po-notes build', 'pnpm db:check'])
      expect(text).toContain(step);
    await current.host!.dispatchCommand(MODE_COMMAND, HELP_MODE_ID);
    expect(current.toolSurface.readSurface().skills.some((skill) => skill.name === name)).toBe(false);
  });
  it('offers the plugin creation guide only in Help with code mode bound', async () => {
    const name = 'help-how-to-create-plugin';
    const listed = (current: Awaited<ReturnType<typeof fixture>>['current']) =>
      current.toolSurface.readSurface().skills.filter((skill) => skill.name === name);
    const without = (await fixture(false, {}, undefined, false)).current;
    await without.host!.dispatchCommand(MODE_COMMAND, HELP_MODE_ID);
    expect(listed(without)).toEqual([]);
    const { current } = await fixture(false);
    expect(listed(current)).toEqual([]);
    await current.host!.dispatchCommand(MODE_COMMAND, HELP_MODE_ID);
    const guides = listed(current);
    expect(guides).toHaveLength(1);
    const text = await current.toolSurface.readSkill(current.toolSurface.readSurface().revision, guides[0]!.uri);
    expect(text).toContain('# Create your own Po plugin');
  });

  it('tells the agent to use Po Brain only in Help with the brain namespace mounted', async () => {
    const without = await fixture(false, {}, undefined, false);
    await without.current.host!.dispatchCommand(MODE_COMMAND, HELP_MODE_ID);
    expect(await without.prompt()).toContain(HELP_GUIDANCE);
    expect(await without.prompt()).not.toContain(HELP_BRAIN_GUIDANCE);
    const { current, prompt } = await fixture(false);
    expect(await prompt()).not.toContain(HELP_BRAIN_GUIDANCE);
    await current.host!.dispatchCommand(MODE_COMMAND, HELP_MODE_ID);
    expect(await prompt()).toContain(`${HELP_GUIDANCE}\n\n${HELP_BRAIN_GUIDANCE}`);
  });

  it('offers dashboard and both template guides exactly once only in Help without package reload support', async () => {
    const { current, prompt } = await fixture(false);
    const templateNames: readonly string[] = [HELP_CUSTOMISE_TEMPLATE_SKILL.name, HELP_CREATE_TEMPLATE_SKILL.name];
    expect(current.toolSurface.readSurface().skills.some((skill) => templateNames.includes(skill.name))).toBe(false);
    await current.host!.dispatchCommand(MODE_COMMAND, HELP_MODE_ID);
    const surface = current.toolSurface.readSurface();
    const guides = surface.skills.filter((skill) => skill.name === HELP_DASHBOARD_SKILL.name);
    expect(guides).toHaveLength(1);
    expect(await current.toolSurface.readSkill(surface.revision, guides[0]!.uri)).toContain(DASHBOARD_CONTENT_MARKER);
    const customise = surface.skills.filter((skill) => skill.name === HELP_CUSTOMISE_TEMPLATE_SKILL.name);
    const create = surface.skills.filter((skill) => skill.name === HELP_CREATE_TEMPLATE_SKILL.name);
    expect(customise).toHaveLength(1);
    expect(create).toHaveLength(1);
    expect(await current.toolSurface.readSkill(surface.revision, customise[0]!.uri)).toContain(
      '# Customise the template in use',
    );
    expect(await current.toolSurface.readSkill(surface.revision, create[0]!.uri)).toContain('# Create a template');
    for (const name of templateNames)
      expect(current.host!.inspectCapabilities().capabilities.find((entry) => entry.name === name)).toMatchObject({
        source: HELP_PACKAGE_SOURCE,
        active: true,
        discoverable: true,
      });
    expect(
      current.host!.inspectCapabilities().capabilities.some((entry) => entry.name === HELP_SELF_IMPROVE_SKILL.name),
    ).toBe(false);
    expect(await prompt()).not.toContain(HELP_SELF_IMPROVE_SKILL.name);
    await current.host!.dispatchCommand(MODE_COMMAND, HELP_MODE_ID);
    expect(current.toolSurface.readSurface().skills.some((skill) => templateNames.includes(skill.name))).toBe(false);
    expect(() => current.toolSurface.readSkill(surface.revision, create[0]!.uri)).toThrow();
  });
  it('reports skills and the latent catalog over HTTP from the real host', async () => {
    // The real host is a class instance and nothing binds the catalog by hand, unlike the plain-object fixtures.
    const { current, brainApi } = await fixture();
    expect(current.host!.inspectCapabilities().ready).toBe(true);
    const health = (await (await brainApi('/health')).json()) as BrainHealth;
    expect(health.skills.ready).toBe(true);
    expect(health.skills.diagnostics).not.toContain('Coverage gap: this host cannot inspect skills.');
    expect(health.latent.available).toBe(true);
    expect(health.latent.offers).toBeGreaterThan(0);
    const latent = await brainApi('/latent');
    expect(latent.status).toBe(200);
    expect(((await latent.json()) as BrainLatentGraph).nodes.map((node) => node.id)).toContain('namespace:selfImprove');
  });
  it('uses the same toggle path, advertises readable skills, and applies and withdraws contributed tools', async () => {
    const { current, contributor, skillPath, prompt, sections, namespaces, span } = await fixture();
    const host = current.host!;
    const names = () =>
      current.toolSurface
        .readSurface()
        .tools.map((tool) => tool.name)
        .sort();
    expect(names()).toEqual([READ_TOOL]);
    expect(namespaces.has(SELF_IMPROVE_NAMESPACE)).toBe(false);
    expect(namespaces.has('vaultAdmin')).toBe(false);
    expect(namespaces.has(BRAIN_NAMESPACE)).toBe(true);
    expect(host.inspectCapabilities().capabilities.find((entry) => entry.name === HELP_STATUS_TOOL_NAME)).toMatchObject(
      {
        active: false,
        reason: 'inactive',
      },
    );
    await host.dispatchCommand(MODE_COMMAND, HELP_MODE_ID);
    expect(host.context.selection.state?.['mode']).toEqual([PLAN_MODE, HELP_MODE_ID]);
    expect(names()).toEqual([FIXTURE_TOOL, HELP_STATUS_TOOL_NAME, READ_TOOL]);
    expect(namespaces.has(SELF_IMPROVE_NAMESPACE)).toBe(true);
    expect(namespaces.has('vaultAdmin')).toBe(false);
    expect(namespaces.has(BRAIN_NAMESPACE)).toBe(true);
    expect(await prompt()).toContain(HELP_BRAIN_SKILL.name);
    expect(host.listSkills().some((skill) => skill.name === HELP_BRAIN_SKILL.name)).toBe(false);
    const snapshot = current.toolSurface.readSurface();
    const status = await current.toolSurface.invokeTool({
      revision: snapshot.revision,
      name: HELP_STATUS_TOOL_NAME,
      arguments: {},
    });
    // Help-gated skills only: the Brain guide is always on, so Help no longer counts it.
    expect(status.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('"skills": 12') });
    // The reload guide is pinned in the prompt, outside the searchable catalog, only while Help is on.
    expect(await prompt()).toContain(HELP_SELF_IMPROVE_SKILL.name);
    expect(host.listSkills().some((skill) => skill.name === HELP_SELF_IMPROVE_SKILL.name)).toBe(false);
    const inventory = host.inspectCapabilities();
    expect(inventory.capabilities.find((entry) => entry.name === HELP_SKILL.name)).toMatchObject({
      active: true,
      discoverable: true,
    });
    expect(inventory.capabilities.find((entry) => entry.name === HELP_CHATGPT_SKILL.name)).toMatchObject({
      active: true,
      discoverable: true,
    });
    expect(snapshot.skills.map((skill) => skill.name)).toContain(HELP_CHATGPT_SKILL.name);
    const nativeSkill = snapshot.skills.find((skill) => skill.name === HELP_NATIVE_SKILL.name)!;
    expect(await current.toolSurface.readSkill(snapshot.revision, nativeSkill.uri)).toContain(
      '# Develop a native extension',
    );
    const codemodeSkill = snapshot.skills.find((skill) => skill.name === HELP_CODEMODE_SKILL.name)!;
    expect(await current.toolSurface.readSkill(snapshot.revision, codemodeSkill.uri)).toContain(
      '# Develop a code-mode plugin',
    );
    const dashboardSkill = snapshot.skills.find((skill) => skill.name === HELP_DASHBOARD_SKILL.name)!;
    expect(await current.toolSurface.readSkill(snapshot.revision, dashboardSkill.uri)).toContain(
      DASHBOARD_CONTENT_MARKER,
    );
    expect(inventory.capabilities.find((entry) => entry.name === HELP_DASHBOARD_SKILL.name)).toMatchObject({
      active: true,
      discoverable: true,
    });
    // Guidance is mode text in the request tail, never a committed section of the cached prefix.
    expect(host.appliedResources.some((resource) => resource.name === HELP_COMMAND_NAME)).toBe(false);
    expect(host.inspectLifecycle().hooks.find((hook) => hook.name === 'help-mode-guidance')).toMatchObject({
      event: 'before_agent_start',
      when: { attribution: { kind: 'mode', name: HELP_MODE_ID } },
    });
    expect(host.appliedResources.find((resource) => resource.name === FIXTURE_SKILL)?.path).toBe(skillPath);
    const actualPrompt = await prompt();
    expect(
      Object.entries(await sections())
        .filter(([, text]) => text.includes(HELP_GUIDANCE))
        .map(([key]) => key),
    ).toEqual(['po-mode-help']);
    expect(actualPrompt).toContain(`<skill><name>${HELP_SKILL.name}</name>`);
    expect(actualPrompt).toContain(HELP_SKILL.name);
    expect(actualPrompt).toContain(skillPath);
    const beforeDispatch = span.mock.results.length;
    expect(await host.dispatchHook('before_agent_start', { systemPrompt: 'Fixture base prompt' })).toContainEqual({
      systemPrompt: expect.stringContaining(HELP_GUIDANCE),
    });
    expect(
      span.mock.results
        .slice(beforeDispatch)
        .filter((result) => result.type === 'return' && result.value.name === 'po_help.guidance')
        .map((result) => [...result.value.attributes]),
    ).toEqual([[]]);
    const helpSkill = snapshot.skills.find((skill) => skill.name === HELP_SKILL.name)!;
    expect(await current.toolSurface.readSkill(snapshot.revision, helpSkill.uri)).toContain('# Use Po Help');
    expect(current.mcpSurface.readSurface().tools.some((tool) => tool.name === HELP_STATUS_TOOL_NAME)).toBe(false);

    await host.dispatchCommand(HELP_COMMAND_NAME, '');
    expect(host.context.selection.state?.['mode']).toEqual([PLAN_MODE]);
    expect(names()).toEqual([READ_TOOL]);
    expect(namespaces.has(SELF_IMPROVE_NAMESPACE)).toBe(false);
    expect(namespaces.has('vaultAdmin')).toBe(false);
    expect(namespaces.has(BRAIN_NAMESPACE)).toBe(true);
    await expect(
      current.toolSurface.invokeTool({ revision: snapshot.revision, name: FIXTURE_TOOL, arguments: {} }),
    ).rejects.toThrow();
    expect(current.toolSurface.readSurface().skills.some((skill) => skill.name === HELP_SKILL.name)).toBe(false);
    expect(await prompt()).not.toContain(HELP_SELF_IMPROVE_SKILL.name);
    expect(await prompt()).not.toContain(HELP_SKILL.name);
    expect(current.toolSurface.readSurface().skills.some((skill) => skill.name === HELP_CHATGPT_SKILL.name)).toBe(
      false,
    );
    expect(current.toolSurface.readSurface().skills.some((skill) => skill.name === HELP_NATIVE_SKILL.name)).toBe(false);
    expect(current.toolSurface.readSurface().skills.some((skill) => skill.name === HELP_DASHBOARD_SKILL.name)).toBe(
      false,
    );
    await host.dispatchCommand(HELP_COMMAND_NAME, '');
    await contributor.dispose();
    await host.select({});
    expect(names()).toEqual([HELP_STATUS_TOOL_NAME]);
    expect(host.inspectCapabilities().capabilities.some((entry) => entry.source === FIXTURE_PACKAGE)).toBe(false);
  });
  it('reconciles late contributors and isolates missing resources without exposing their content', async () => {
    const { current, owner, prompt } = await fixture();
    const host = current.host!;
    await host.dispatchCommand(HELP_COMMAND_NAME, '');
    const skillPath = path.join(host.context.cwd, 'late-help.md');
    await writeFile(skillPath, '---\nname: late-help\ndescription: Diagnose late arrivals\n---\n# Late help\n');
    const agent = owner();
    const late = [
      agent.registerResource({
        name: LATE_SKILL,
        description: 'Diagnose late arrivals',
        kind: 'skill',
        path: skillPath,
        when: HELP_WHEN,
        read: () => '# Late help',
      }),
      agent.registerResource({
        name: BROKEN_SKILL,
        description: 'Unavailable fixture guidance',
        kind: 'skill',
        when: HELP_WHEN,
        read: () => {
          throw new Error(PRIVATE_FIXTURE_ERROR);
        },
      }),
    ];
    await host.select({});
    const surface = current.toolSurface.readSurface();
    const result = await current.toolSurface.invokeTool({
      revision: surface.revision,
      name: HELP_STATUS_TOOL_NAME,
      arguments: {},
    });
    const text = result.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
    expect(JSON.parse(text)).toMatchObject({
      activation: 'degraded',
      counts: { skills: 13, tools: 2 },
      diagnostics: [{ source: FIXTURE_PACKAGE, code: 'HELP_UNAVAILABLE' }],
    });
    expect(text).not.toContain(PRIVATE_FIXTURE_ERROR);
    expect(await prompt()).toContain(skillPath);
    expect(await prompt()).not.toContain(BROKEN_SKILL);
    for (const registration of late) registration.dispose();
    await host.select({});
    expect(host.inspectCapabilities().capabilities.some((entry) => entry.name === LATE_SKILL)).toBe(false);
    expect(await prompt()).not.toContain(skillPath);
    expect(current.toolSurface.readSurface().tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([HELP_STATUS_TOOL_NAME, FIXTURE_TOOL, READ_TOOL]),
    );
  });
  it('refreshes named axes with the same selection so listeners re-read their config', async () => {
    const { current } = await fixture();
    const host = current.host!;
    const before = structuredClone(host.context.selection);
    const applied: unknown[] = [];
    const stop = host.subscribeSelection((_selection, value) => {
      applied.push(value);
    });
    await host.select({});
    await current.refreshSelection!(['profile', 'domains']);
    stop();
    expect(applied).toEqual([{}, { refresh: ['profile', 'domains'] }]);
    expect(host.context.selection).toEqual(before);
  });
  it('names the test checkout in the reload guide only for a named environment session', async () => {
    // A process-only value must never reach the guide: the session environment is the only source.
    vi.stubEnv('PO_ENVIRONMENT', 'test');
    vi.stubEnv('PO_CHECKOUT_ROOT', '/process-only-sentinel');
    const guide = async (current: HeadlessSessionHost) => {
      await current.host!.dispatchCommand(MODE_COMMAND, HELP_MODE_ID);
      return current.host!.appliedResources.find((resource) => resource.name === HELP_SELF_IMPROVE_SKILL.name)?.text;
    };
    const normal = await guide((await fixture()).current);
    expect(normal).toContain('# Reload Po packages');
    expect(normal).not.toContain('## This instance');
    expect(normal).not.toContain('/process-only-sentinel');
    const test = await guide(
      (await fixture(true, { PO_ENVIRONMENT: 'test', PO_CHECKOUT_ROOT: '/checkout', PO_HOME: '/checkout/.po/test' }))
        .current,
    );
    expect(test).toContain('## This instance');
    expect(test).toContain('selfImprove.status({ scope })');
    expect(test).not.toContain('selfImprove.status()');
    expect(normal).toContain('mixed outcomes');
    expect(normal).toContain('stop-first');
    expect(test).toContain('Reload applies only the last synced builds and never runs po sync.');
    expect(test).not.toContain('Po syncs stale packages first');
    expect(normal).toContain('`reload` applies what was last synced and never runs `po sync`');
    expect(test).toContain('Checkout: /checkout');
    expect(test).toContain('Po home: /checkout/.po/test');
    expect(test).not.toContain('/process-only-sentinel');
  });
  it('follows a late-bound self-improve service after mount', async () => {
    const { current, hostScope, namespaces, prompt } = await fixture(false);
    await current.host!.dispatchCommand(MODE_COMMAND, HELP_MODE_ID);
    expect(namespaces.has(SELF_IMPROVE_NAMESPACE)).toBe(false);
    expect(await prompt()).not.toContain(HELP_SELF_IMPROVE_SKILL.name);
    expect(await prompt()).not.toContain(HELP_RELOAD_GUIDANCE);

    const release = await hostScope.bind(PO_SELF_IMPROVE_CONTRACT, {
      reload: async () => ({ installed: [], removed: [], failed: [] }),
      refresh: async () => undefined,
    } satisfies PoSelfImprove as never);
    expect(namespaces.has(SELF_IMPROVE_NAMESPACE)).toBe(true);
    expect(await prompt()).toContain(HELP_SELF_IMPROVE_SKILL.name);
    expect(await prompt()).toContain(`${HELP_GUIDANCE} ${HELP_RELOAD_GUIDANCE}`);

    await release();
    expect(namespaces.has(SELF_IMPROVE_NAMESPACE)).toBe(false);
    expect(await prompt()).not.toContain(HELP_SELF_IMPROVE_SKILL.name);
    expect(await prompt()).not.toContain(HELP_RELOAD_GUIDANCE);
  });

  it('gates sessionAdmin namespace and guide to Help mode, main agent, code mode, and supported hosts', async () => {
    const stubHost: SessionAdminHostService = {
      listWorkspaces: async () => [{ id: 'ws-1', name: 'Workspace One' }],
      resolve: async (request) => ({
        ...request,
        workspaceId: request.workspaceId ?? 'ws-1',
        workspaceName: 'Workspace One',
        assistant: request.assistant ?? false,
        fingerprint: 'fp-1',
      }),
      create: async () => ({ sessionId: 'created-1' }),
      listSessions: async () => [],
      resolveDomains: async () => {
        throw new Error('unused');
      },
      setDomains: async () => ({ status: 'unchanged' }),
      markAssistant: async () => undefined,
      prompt: async () => undefined,
    };

    // Unsupported host (no SessionAdminHost bound): absent even while Help is active.
    const { current, sessionScope, namespaces, prompt } = await fixture(false);
    const host = current.host!;
    await host.dispatchCommand(MODE_COMMAND, HELP_MODE_ID);
    expect(namespaces.has(SESSION_ADMIN_NAMESPACE)).toBe(false);
    expect(await prompt()).not.toContain(HELP_SESSION_ADMIN_SKILL.name);
    expect(host.inspectCapabilities().capabilities.some((entry) => entry.name === HELP_SESSION_ADMIN_SKILL.name)).toBe(
      false,
    );

    // Late-bound supported host: namespace and pinned guide appear while Help is active.
    const release = await sessionScope.bind(SessionAdminHost, stubHost);
    expect(namespaces.has(SESSION_ADMIN_NAMESPACE)).toBe(true);
    const registered = namespaces.get(SESSION_ADMIN_NAMESPACE)!;
    expect(registered.when).toEqual(HELP_WHEN);
    expect(registered.access?.caller).toBe('main');
    expect(await prompt()).toContain(HELP_SESSION_ADMIN_SKILL.name);
    expect(host.listSkills().some((skill) => skill.name === HELP_SESSION_ADMIN_SKILL.name)).toBe(false);
    const guideText = host.appliedResources.find((resource) => resource.name === HELP_SESSION_ADMIN_SKILL.name)?.text;
    expect(guideText).toContain('sessionAdmin.create');
    expect(guideText).toContain('ApprovalPendingError');
    expect(guideText).toContain("assistant: 'unconfirmed'");
    expect(guideText).toContain("prompt: 'not_sent'");

    // Bound namespace enforces sessionId and foreground main-agent caller.
    const mainMembers = registered.bind({
      sessionId: host.context.sessionId,
      caller: 'main',
      signal: new AbortController().signal,
      onDispose() {},
    }) as { listWorkspaces(): Promise<readonly { id: string; name: string }[]> };
    expect(await mainMembers.listWorkspaces()).toEqual([{ id: 'ws-1', name: 'Workspace One' }]);
    expect(() =>
      registered.bind({
        sessionId: 'other-session',
        caller: 'main',
        signal: new AbortController().signal,
        onDispose() {},
      }),
    ).toThrow(/another session/i);
    const childMembers = registered.bind({
      sessionId: host.context.sessionId,
      caller: 'child',
      signal: new AbortController().signal,
      onDispose() {},
    }) as { listWorkspaces(): Promise<readonly { id: string; name: string }[]> };
    await expect(childMembers.listWorkspaces()).rejects.toThrow(/foreground main agent/i);

    // Disabling Help revokes both namespace and guide immediately.
    await host.dispatchCommand(MODE_COMMAND, HELP_MODE_ID);
    expect(namespaces.has(SESSION_ADMIN_NAMESPACE)).toBe(false);
    expect(await prompt()).not.toContain(HELP_SESSION_ADMIN_SKILL.name);

    // Re-enabling Help restores both; unbinding SessionAdminHost removes both.
    await host.dispatchCommand(MODE_COMMAND, HELP_MODE_ID);
    expect(namespaces.has(SESSION_ADMIN_NAMESPACE)).toBe(true);
    expect(await prompt()).toContain(HELP_SESSION_ADMIN_SKILL.name);

    await release();
    expect(namespaces.has(SESSION_ADMIN_NAMESPACE)).toBe(false);
    expect(await prompt()).not.toContain(HELP_SESSION_ADMIN_SKILL.name);

    // Without code mode, even a supported host with Help ON does not expose the guide or namespace.
    const noCodemode = await fixture(false, {}, undefined, false);
    await noCodemode.sessionScope.bind(SessionAdminHost, stubHost);
    await noCodemode.current.host!.dispatchCommand(MODE_COMMAND, HELP_MODE_ID);
    expect(noCodemode.namespaces.has(SESSION_ADMIN_NAMESPACE)).toBe(false);
    expect(await noCodemode.prompt()).not.toContain(HELP_SESSION_ADMIN_SKILL.name);
  });
});
