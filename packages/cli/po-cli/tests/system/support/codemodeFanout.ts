import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import type { BackgroundWorkProvider } from '@agimon-ai/po-core/backgroundWork';
import type {
  PoChildSessionEvent,
  PoChildSessionHandle,
  PoChildSessionRequest,
  PoChildSessionService,
  PoChildSessionState,
} from '@agimon-ai/po-core/childSession';
import type { PoCodemodeService } from '@agimon-ai/po-core/codemode';
import type {
  PoHeadlessExecutionContext,
  PoHeadlessHostService,
  PoHeadlessTool,
  PoHeadlessToolResult,
} from '@agimon-ai/po-core/headless';
import type { PoEffectServerPlugin as PoServerPlugin } from '@agimon-ai/po-core/pluginAbi';
import type { PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { expect, vi } from 'vitest';

import { createNodeIsolate } from '../../../src/bin/hostBootstrap';
import { createNodeNpm } from '../../../src/builders/npm';

/** Packed extensions, real host npm/isolate bindings, synthetic native child-session transport. */
export async function verifyPackedCodemodeFanout(root: string, tracked = false): Promise<void> {
  const concurrency = 3;
  const require = createRequire(path.join(root, 'package.json'));
  // Load the ESM build, as the host does: require.resolve picks the CJS build, which cannot require
  // ESM-only dependencies such as @earendil-works/pi-coding-agent.
  const load = (specifier: string) => {
    const [scope, name, ...subpath] = specifier.split('/');
    const manifestPath = require.resolve(`${scope}/${name}/package.json`);
    const exports = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).exports as Record<string, { import: string }>;
    const entry = exports[subpath.length > 0 ? `./${subpath.join('/')}` : '.']!.import;
    return import(/* @vite-ignore */ pathToFileURL(path.join(path.dirname(manifestPath), entry)).href);
  };
  const { PoServerScope, PO_SESSION_FILES_CONTRACT } = (await load(
    '@agimon-ai/po-core/serverPlugin',
  )) as typeof import('@agimon-ai/po-core/serverPlugin');
  const { PO_CONFIG_CONTRACT, createPoConfigService } = (await load(
    '@agimon-ai/po-config',
  )) as typeof import('@agimon-ai/po-config');
  const { PoHeadlessHost } = (await load(
    '@agimon-ai/po-core/headless',
  )) as typeof import('@agimon-ai/po-core/headless');
  const { PO_CHILD_SESSION_CONTRACT } = (await load(
    '@agimon-ai/po-core/childSession',
  )) as typeof import('@agimon-ai/po-core/childSession');
  const { PO_BACKGROUND_WORK_CONTRACT } = (await load(
    '@agimon-ai/po-core/backgroundWork',
  )) as typeof import('@agimon-ai/po-core/backgroundWork');
  const { createNodePlatform } = (await load('@agimon-ai/po-host-node')) as typeof import('@agimon-ai/po-host-node');
  const { serverPlugin: team } = (await load('@agimon-ai/po-team/extensions/server')) as {
    serverPlugin: PoServerPlugin;
  };
  const { serverPlugin: codemode } = (await load('@agimon-ai/po-codemode/extensions/server')) as {
    serverPlugin: PoServerPlugin;
  };
  // Dynamic workflows ship inside po-workflow, whose session root also mounts the YAML runtime.
  const dynamicWorkflow = tracked
    ? ((await load('@agimon-ai/po-workflow/extensions/server')) as { serverPlugin: PoServerPlugin }).serverPlugin
    : undefined;
  const snapshots: {
    revision: number;
    runs: {
      groups: {
        total: number;
        items: { index: number; phases: { agents: { runId: string; status: string }[] }[] }[];
      }[];
    }[];
  }[] = [];
  const home = path.join(root, 'home');
  const environment = {
    HOME: home,
    PO_HOME: path.join(home, 'po'),
    WORKFLOW_DECISION_FILE: path.join(root, 'must-not-inherit'),
  };
  const tools = new Map<string, PoHeadlessTool>();
  const providers = new Map<string, BackgroundWorkProvider>();
  const messages: { type: string; text: string; details?: unknown }[] = [];
  const reported: string[] = [];
  const requests: PoChildSessionRequest[] = [];
  const handles = new Map<string, PoChildSessionHandle>();
  const pendingCompletions = new Map<string, () => void>();
  let active = 0;
  let peak = 0;
  let stopped = 0;
  const childSessions: PoChildSessionService = {
    async start(request) {
      requests.push(request);
      active++;
      peak = Math.max(peak, active);
      const listeners = new Set<(event: PoChildSessionEvent) => void>();
      let state: PoChildSessionState = 'running';
      const finish = (next: 'completed' | 'stopped') => {
        if (state !== 'running') return;
        state = next;
        active--;
        pendingCompletions.delete(request.runId);
        if (next === 'stopped') stopped++;
        for (const listener of listeners)
          listener({ runId: request.runId, state, timestamp: Date.now(), message: request.task });
      };
      const handle: PoChildSessionHandle = {
        runId: request.runId,
        state: () => state,
        subscribe(listener) {
          listeners.add(listener);
          // Wait for the whole cohort to subscribe, independent of host startup speed.
          if (state === 'running' && !request.task.includes('hold')) {
            pendingCompletions.set(request.runId, () => finish('completed'));
            if (pendingCompletions.size === concurrency) {
              const batch = [...pendingCompletions.values()];
              pendingCompletions.clear();
              for (const complete of batch) complete();
            }
          }
          return () => {
            listeners.delete(listener);
          };
        },
        async steer() {},
        async stop() {
          finish('stopped');
        },
        async dispose() {
          finish('stopped');
        },
      };
      handles.set(request.runId, handle);
      return handle;
    },
    get: (id) => handles.get(id),
    stored: async () => [],
    markReported: async (id) => {
      reported.push(id);
    },
    async close() {
      for (const handle of handles.values()) await handle.stop();
    },
  };
  const admitPrompt = vi.fn();
  const execution = {
    sessionId: 'fanout-parent',
    // Real hosts mark the session's own agent; team.run refuses any other caller.
    caller: 'main',
    cwd: root,
    repoRoot: root,
    environment,
    model: { provider: 'synthetic', id: 'model' },
    selection: { preset: 'test', activeLayers: ['team'], domains: [], modes: [] },
    callerToolNames: tracked ? ['exec'] : ['exec', 'bash'],
    client: { notify: vi.fn(), setStatus: vi.fn(), request: vi.fn() },
    session: {
      entries: () => [],
      appendCustomEntry: vi.fn(),
      admitPrompt,
      admitMessage: async (message: { type: string; text: string; details?: unknown }) => {
        messages.push(message);
      },
      forkSource: async () => ({ kind: 'fork', entryId: 'parent' }),
      activity: async () => ({ hasPendingMessages: false, isIdle: true }),
    },
  } as unknown as PoHeadlessExecutionContext;
  const registration = () => ({ mounted: true, dispose() {} });
  const scope = await PoServerScope.open('session');
  await scope.serve({
    platform: {
      ...createNodePlatform({ sessionsRoot: path.join(home, 'sessions') }),
      homeDirectory: home,
      isolate: createNodeIsolate(),
      npm: createNodeNpm({
        poHome: environment.PO_HOME,
        homeDirectory: home,
        temporaryDirectory: path.join(root, 'tmp'),
        environment,
      }),
    },
    host: {
      scope: 'session',
      context: {
        scope: 'session',
        cwd: root,
        homeDirectory: home,
        environment,
        directEvents: {
          publish(frameType: string, sessionId: string, payload: unknown) {
            if (frameType === 'dynamic_workflow_runs' && sessionId === execution.sessionId)
              snapshots.push(structuredClone(payload) as (typeof snapshots)[number]);
          },
          subscribe: () => () => {},
          close() {},
        },
      },
      registerApi: registration,
      registerChannel: registration,
      registerMethod: registration,
      mounted: () => [],
      mountedChannels: () => [],
    } as unknown as PoServerHostService,
  });
  await scope.bind(PO_CHILD_SESSION_CONTRACT, childSessions);
  await scope.bind(
    PO_CONFIG_CONTRACT,
    createPoConfigService({
      settings: { projectTrust: 'never' },
      harness: {
        preset: execution.selection.preset,
        domains: [],
        layers: ['team'],
        profileEnvironment: {},
        skillDirectories: [],
        agentDirectories: [],
        additionalDirectories: [],
        childExtensions: [],
        pluginDirectories: [],
        allowProtectedWrites: false,
        agents: false,
        mcp: false,
      },
      requiresRelaunch: false,
    }),
  );
  await scope.bind(PO_SESSION_FILES_CONTRACT, { temporaryDirectory: path.join(root, 'tmp') });
  await scope.bind(PO_BACKGROUND_WORK_CONTRACT, {
    generation: 'test',
    register(provider) {
      providers.set(provider.provider, provider);
      return {
        provider: provider.provider,
        generation: 'test',
        update() {},
        dispose() {
          providers.delete(provider.provider);
        },
      };
    },
    snapshot: () => ({
      items: [...providers].flatMap(([provider, value]) =>
        value.listActiveWork().map((item) => ({ provider, ...item })),
      ),
      errors: [],
    }),
  });
  await scope.bind(PoHeadlessHost, {
    context: execution,
    forOwner() {
      return this;
    },
    assertActive() {},
    isSourceActive: () => true,
    // This fixture keeps the same selection for the whole run.
    subscribeSelection: () => () => undefined,
    // The raw fan-out fixture is a local session with an admitted bash tool, so npm imports are available.
    toolSurface: { readSurface: () => ({ tools: tracked ? [] : [{ name: 'bash' }] }) },
    registerTool(tool: PoHeadlessTool) {
      tools.set(tool.name, tool);
      return registration();
    },
    registerResource: registration,
    registerActivity: registration,
    registerHook: registration,
    registerCommand: registration,
    registerToolRestriction: registration,
  } as unknown as PoHeadlessHostService);
  let disposingJobId: string | undefined;
  try {
    const plugins = [codemode, team, ...(dynamicWorkflow ? [dynamicWorkflow] : [])];
    await scope.install(
      plugins.map((plugin) => ({
        plugin,
        declaration: {
          packageName: plugin.name,
          entry: './generated/server.ts',
          module: './dist/extensions/server.mjs',
          scopes: ['session'],
          owners: [{ preset: 'test', layer: 'team' }],
          required: true,
        },
      })),
    );
    await vi.waitFor(() =>
      expect((scope.lookup('po/codemode') as PoCodemodeService | undefined)?.list().map((item) => item.name)).toContain(
        'team',
      ),
    );
    if (tracked)
      await vi.waitFor(() =>
        expect((scope.lookup('po/codemode') as PoCodemodeService)?.list().map((item) => item.name)).toContain(
          'dynamicWorkflow',
        ),
      );
    const code = tracked
      ? `
const { createWorkflow, createStep, z } = dynamicWorkflow;
const phase = (id, number) => createStep({ id, inputSchema: z.any(), outputSchema: z.any(), execute: async ({ inputData }) => {
  const item = typeof inputData === 'number' ? { id: inputData, phases: [] } : inputData;
  const child = await team.run({ systemPrompt: 'Synthetic test', task: 'asset:' + item.id + ':' + number });
  return { id: item.id, phases: [...item.phases, child] };
} });
const item = createWorkflow({ id: 'item', inputSchema: z.any(), outputSchema: z.any() })
  .then(phase('gather', 1)).then(phase('check', 2)).commit();
const workflow = createWorkflow({ id: 'assets', inputSchema: z.array(z.number()), outputSchema: z.any() })
  .foreach(item, { concurrency: ${concurrency} }).commit();
return await (await workflow.createRun()).start({ inputData: [0, 1, 2, 3, 4, 5] });
`
      : `
const { createWorkflow, createStep } = await import('npm:@mastra/core@1.78.0/workflows');
const { z } = await import('npm:zod@3.25.76');
const step = createStep({ id: 'asset', inputSchema: z.number(), outputSchema: z.any(), execute: async ({ inputData }) => {
  try {
    const phases = [];
    for (const phase of [1, 2]) {
      const result = await team.run({ systemPrompt: 'Synthetic test', task: 'asset:' + inputData + ':' + phase });
      phases.push(result);
      if (result.status !== 'completed') break;
    }
    return { id: inputData, phases };
  } catch (error) { return { id: inputData, error: String(error) }; }
} });
const workflow = createWorkflow({ id: 'assets', inputSchema: z.array(z.number()), outputSchema: z.any() })
  .foreach(step, { concurrency: ${concurrency} }).commit();
return await (await workflow.createRun()).start({ inputData: [0, 1, 2, 3, 4, 5] });
`;
    const launch = (code: string) =>
      tools.get('exec')!.execute('launch', { code, background: true }, undefined, undefined, execution);
    const launched = await launch(code);
    expect(launched.isError).toBeUndefined();
    await vi.waitFor(() => expect(messages).toHaveLength(1), { timeout: 60_000 });
    const completion = messages[0]!.details as { status: string; result: PoHeadlessToolResult };
    expect(completion.status, JSON.stringify(completion.result)).toBe('completed');
    // The first text part is the returned value; with session files, a "Saved as" note follows it.
    const returnedText = completion.result.content.find((part) => part.type === 'text');
    const returned = JSON.parse(returnedText?.type === 'text' ? returnedText.text : '') as {
      status: string;
      result: { id: number; phases: { status: string; output: string }[] }[];
    };
    expect(returned.status).toBe('success');
    expect(
      returned.result.map((item) => ({
        id: item.id,
        phases: item.phases.map(({ status, output }) => ({ status, output })),
      })),
      JSON.stringify(returned.result),
    ).toEqual(
      Array.from({ length: 6 }, (_, id) => ({
        id,
        phases: [1, 2].map((phase) => ({ status: 'completed', output: `asset:${id}:${phase}` })),
      })),
    );
    expect(active).toBe(0);
    expect(peak).toBe(concurrency);
    expect(requests).toHaveLength(12);
    expect(reported).toHaveLength(12);
    expect(admitPrompt).not.toHaveBeenCalled();
    for (const request of requests) {
      expect(request.tools).toBeUndefined();
      expect(request.excludeTools).toEqual(expect.arrayContaining(['exec_cancel', 'subagent', 'intercom']));
      expect(request.excludeTools).not.toContain('exec');
      expect(request.excludeTools).not.toContain('discover');
      expect(request.environment?.WORKFLOW_DECISION_FILE).toBeUndefined();
    }
    if (tracked) {
      expect(
        snapshots.some((snapshot) =>
          snapshot.runs.some((run) =>
            run.groups.some((group) =>
              group.items.some((item) =>
                item.phases.some((phase) => phase.agents.some((agent) => agent.status === 'running')),
              ),
            ),
          ),
        ),
      ).toBe(true);
      const items = snapshots
        .at(-1)
        ?.runs.flatMap((run) => run.groups)
        .find((group) => group.total === 6)?.items;
      expect(items).toHaveLength(6);
      for (const item of items!) {
        expect(item.phases).toHaveLength(2);
        for (const [index, phase] of item.phases.entries()) {
          expect(phase.agents).toHaveLength(1);
          expect(requests.find((request) => request.runId === phase.agents[0]!.runId)?.task).toBe(
            `asset:${item.index}:${index + 1}`,
          );
          expect(phase.agents[0]!.status).toBe('completed');
        }
      }
      expect(
        snapshots.every((snapshot, index) => index === 0 || snapshot.revision > snapshots[index - 1]!.revision),
      ).toBe(true);
      const guarded = await tools.get('exec')!.execute(
        'guard',
        {
          code: `
const { createWorkflow, createStep, z } = dynamicWorkflow;
const step = createStep({ id: 'throws', inputSchema: z.any(), outputSchema: z.any(), execute: async () => {
  throw new Error('guest callback failure');
} });
const workflow = createWorkflow({ id: 'guarded', inputSchema: z.any(), outputSchema: z.any() }).then(step).commit();
return (await (await workflow.createRun()).start({ inputData: null })).status;
`,
        },
        undefined,
        undefined,
        execution,
      );
      expect(guarded.isError).toBeUndefined();
      expect(guarded.content).toContainEqual({
        type: 'text',
        text: '[note] A callback passed to a live object rejected: guest callback failure\nfailed',
      });
    }
    const hold = tracked
      ? `
const { createWorkflow, createStep, z } = dynamicWorkflow;
const step = createStep({ id: 'hold', inputSchema: z.any(), outputSchema: z.any(), execute: async () =>
  await team.run({ systemPrompt: 'Synthetic', task: 'hold' }) });
const workflow = createWorkflow({ id: 'held', inputSchema: z.any(), outputSchema: z.any() }).then(step).commit();
return await (await workflow.createRun()).start({ inputData: null });
`
      : `return await team.run({ systemPrompt: 'Synthetic', task: 'hold' });`;
    const held = await launch(hold);
    const { id } = held.details as { id: string };
    await vi.waitFor(() => expect(active).toBe(1));
    expect(providers.get('po-codemode-background')?.listActiveWork()).toHaveLength(1);
    await tools.get('exec_cancel')!.execute('cancel', { id }, undefined, undefined, execution);
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(active).toBe(0);
    expect(stopped).toBe(1);
    const disposing = await launch(hold);
    disposingJobId = (disposing.details as { id: string }).id;
    await vi.waitFor(() => expect(active).toBe(1));
  } finally {
    await scope.dispose();
  }
  expect(active).toBe(0);
  expect(stopped).toBe(2);
  expect(admitPrompt).not.toHaveBeenCalled();
  expect(messages.every((message) => message.type === 'po-codemode-finished')).toBe(true);
  // Parent teardown may settle the child before the code-mode fiber is aborted, admitting its one terminal notice.
  expect(messages.length).toBeGreaterThanOrEqual(2);
  expect(messages.length).toBeLessThanOrEqual(3);
  if (messages.length === 3) expect(messages[2]!.details).toMatchObject({ id: disposingJobId });
}
