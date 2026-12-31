import fs from 'node:fs';
import os from 'node:os';
import path, { resolve } from 'node:path';

import { PO_READINESS_CONTRACT, createPoReadinessCoordinator } from '@agimon-ai/po-config/readiness';
import { PO_BACKGROUND_WORK_CONTRACT, type BackgroundWorkProvider } from '@agimon-ai/po-core/backgroundWork';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import {
  PoHeadlessHost,
  type PoHeadlessActivity,
  type PoHeadlessCommand,
  type PoHeadlessExecutionContext,
  type PoHeadlessHook,
  type PoHeadlessHostService,
  type PoHeadlessResource,
  type PoHeadlessTool,
} from '@agimon-ai/po-core/headless';
import type { PoApi, PoApiContext } from '@agimon-ai/po-core/packageApi';
import { serveSessionApis } from '@agimon-ai/po-core/packageApiServer';
import { PO_SESSION_FILES_CONTRACT, PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createHeadlessSessionHost } from '@agimon-ai/po-core/testing';
import {
  PO_WORKFLOW_ADMISSIONS_CONTRACT,
  PO_WORKFLOW_CONTEXT_CONTRACT,
  type PoWorkflowContextService,
} from '@agimon-ai/po-core/workflow';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { nodePackageResource } from '@agimon-ai/po-host-node/packageResource';
import { PO_NARRATION_CONTRACT } from '@agimon-ai/po-session/narration';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Schema as S } from 'effect';
import { Logger, Tracer } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { serverPlugin as workflowServerPlugin } from '../../../generated/server';
import { DELETE_WORKFLOW_DEFINITION_TOOL_NAME } from '../../../src/constants/workflow';
import { workflowLaunchLine } from '../../../src/extensions/workspaces/sessions/(frontend)/_lib/launchLine';
import { PO_WORKFLOW_STORE_CONTRACT } from '../../../src/schemas/workflowContracts';
import { workflowToolsInputSchema } from '../../../src/schemas/workflowPi';
import { createServerLauncher } from '../../../src/services/serverLaunch';
import type { ServerLaunchDependencies } from '../../../src/services/serverLaunch/type';
import { createWorkflowServerRuntime } from '../../../src/services/serverRuntime';
import { WORKFLOW_ARTIFACT_CONTRACT } from '../../../src/services/workflowArtifacts';
import { listWorkflows } from '../../../src/services/workflowDiscovery';
import { createEmbeddedWorkflowFeature } from '../../../src/services/workflowEngine';
import { PO_WORKFLOW_HOST_CONTRACT } from '../../../src/services/workflowHost';
import { PO_WORKFLOW_LIBRARY_CONTRACT } from '../../../src/services/workflowLibrary';
import { type ReadWorkflowRunsOptions, readWorkflowRuns } from '../../../src/services/workflowWatcher';
import { createTestWorkflowRuntime, createTestWorkflowStore } from '../../helpers/workflowRuntime';

const embeddedFeature = vi.hoisted(() => {
  const listeners = new Map<string, Set<() => void>>();
  const control = {
    start: vi.fn(async () => undefined),
    pause: vi.fn(async () => ({ ok: 'paused' })),
    resume: vi.fn(async () => ({ ok: 'resumed' })),
    stop: vi.fn(async () => ({ ok: 'stopped' })),
    dispose: vi.fn(),
    on: vi.fn((event: string, listener: () => void) => {
      const current = listeners.get(event) ?? new Set();
      current.add(listener);
      listeners.set(event, current);
      return () => current.delete(listener);
    }),
  };
  const statuses = { execute: vi.fn(async () => []) };
  // Launches run in-process: each gets its own run service, whose run() is this mock.
  type Registration = { runKey: string; runId: string; workspace: string; runDir: string; displayName: string };
  const run = vi.fn(
    async (input?: {
      env?: Record<string, string>;
      workflowPath?: string;
      onRegistered?: (registration: Registration) => void;
    }): Promise<{ exitCode: number; output: string }> => {
      input?.onRegistered?.({
        runKey: 'registered-run',
        runId: 'run-id',
        workspace: '/tmp',
        runDir: '/tmp/no-such-run-dir',
        displayName: 'registered-run',
      });
      return { exitCode: 0, output: 'workflow launched' };
    },
  );
  const runLoggers: { error: (message: string) => void }[] = [];
  // A run a test leaves going ends when the session asks it to stop, as the engine's would.
  const pendingRuns: (() => void)[] = [];
  const recover = vi.fn(async (): Promise<{ content: { type: 'text'; text: string }[]; isError?: boolean }> => ({
    content: [{ type: 'text', text: 'recovered' }],
  }));
  const registry = {
    listRuns: vi.fn(
      async () =>
        [] as Array<{
          runKey: string;
          workspace: string;
          stage: string;
          displayName: string;
          env?: Record<string, string>;
          runId?: string;
          startedAt?: string;
          failedJob?: string;
          errorMessage?: string;
        }>,
    ),
    inspectRunState: vi.fn(async () => []),
    runDirectoryFor: vi.fn(() => '/tmp/missing-recovery-evidence'),
    readRunByKey: vi.fn(async (workspace: string, _stage: string, runKey: string) => ({
      runKey,
      workspace,
      displayName: runKey,
    })),
    requestStop: vi.fn(async () => {
      for (const settle of pendingRuns.splice(0)) settle();
      return { requestedAt: '2026-01-01T00:00:00.000Z', schemaVersion: 1 };
    }),
    markResumable: vi.fn(async () => undefined),
    readProgress: vi.fn(async () => []),
  };
  let recordFilter: ((record: Record<string, unknown>) => boolean) | undefined;
  const feature = {
    parser: {
      parseWorkflowFile: vi.fn(() => ({ jobs: { build: { steps: [] } }, runConfig: { preset: 'examples' } })),
    },
    createRecoverTool: vi.fn((_options?: { ownerSessionId: () => string }) => ({ execute: recover })),
    createListStatusesTool: vi.fn((options: { recordFilter: (record: Record<string, unknown>) => boolean }) => {
      recordFilter = options.recordFilter;
      return statuses;
    }),
    createRunControl: vi.fn(() => control),
    createRunService: vi.fn((options?: { logger?: { error: (message: string) => void } }) => {
      if (options?.logger) runLoggers.push(options.logger);
      return {
        run,
        interrupt: vi.fn(() => {
          for (const settle of pendingRuns.splice(0)) settle();
        }),
      };
    }),
    registry,
    listWorkflowsTool: {
      getInputSchema: vi.fn(() => S.StructWithRest(S.Struct({}), [S.Record(S.String, S.Unknown)])),
      execute: vi.fn(async () => ({
        content: [
          { type: 'text', text: 'workflow-one' },
          { type: 'image', data: 'workflow-image', mimeType: 'image/png' },
          { type: 'unknown' },
          { type: 'text', text: 42 },
        ],
      })),
    },
    runTool: {
      // The host checks arguments against the declared fields before the tool runs.
      getInputSchema: vi.fn(() =>
        S.StructWithRest(S.Struct({ workflowPath: S.optional(S.String) }), [S.Record(S.String, S.Unknown)]),
      ),
      execute: vi.fn(
        async (_parameters?: {
          env?: Record<string, string>;
          workflowPath?: string;
        }): Promise<{
          content: { type: string; text: string }[];
          isError?: boolean;
        }> => ({ content: [{ type: 'text', text: 'workflow launched' }] }),
      ),
    },
  };
  return {
    recover,
    control,
    statuses,
    feature,
    run,
    registry,
    runLoggers,
    pendingRuns,
    getRecordFilter: () => recordFilter,
    emit: (event: string) => {
      for (const listener of listeners.get(event) ?? []) listener();
    },
  };
});

const workflowWatcher = vi.hoisted(() => ({
  records: [
    { piSessionId: 'workflow-headless-test', view: { runKey: 'run-1', workspace: '/tmp' } },
    { piSessionId: 'other', view: { runKey: 'foreign', workspace: '/tmp' } },
    { view: { runKey: 'unstamped', workspace: '/tmp' } },
  ] as Array<{
    piSessionId?: string;
    launcherSessionId?: string;
    registryHome?: string;
    view: Record<string, unknown>;
  }>,
  /** Held open by a test to keep startup's history read from finishing. */
  gate: undefined as Promise<void> | undefined,
  /** Off, the read ignores its scope, so the runtime's own filters are what a test sees. */
  honorScope: false,
}));

vi.mock('../../../src/services/workflowEngine', async (importOriginal) => ({
  // The session API builds the real registry; only the engine is replaced.
  ...(await importOriginal<typeof import('../../../src/services/workflowEngine')>()),
  createEmbeddedWorkflowFeature: vi.fn(() => embeddedFeature.feature),
}));
vi.mock('../../../src/services/workflowCatalogDeps', () => ({
  defaultCatalogDeps: () => ({
    list: async () => [
      { path: '/tmp/build.workflow.yml', relativePath: 'build.workflow.yml', name: 'build', description: '', tags: [] },
      {
        path: '/tmp/blog.workflow.yml',
        relativePath: 'blog.workflow.yml',
        name: 'Blog Writing',
        description: '',
        tags: [],
      },
      {
        path: '/tmp/broken.workflow.yml',
        relativePath: 'broken.workflow.yml',
        name: 'broken',
        description: '',
        tags: [],
      },
    ],
    stamp: () => undefined,
    summarize: (path: string) => ({
      triggers: [],
      inputs: path.includes('blog') ? [{ name: 'brief', required: true }] : [],
      jobs: [],
      artifacts: [],
      ...(path.includes('broken') ? { error: 'Invalid workflow' } : {}),
    }),
  }),
}));
vi.mock('../../../src/services/workflowDiscovery', () => ({
  listWorkflows: vi.fn(async () => ({ workflows: [{ name: 'workflow-one' }] })),
}));
vi.mock('../../../src/services/workflowWatcher', async () => {
  const { runBelongsToSession, runLaunchedBySession } = await vi.importActual<
    typeof import('../../../src/services/workflowRuns')
  >('../../../src/services/workflowRuns');
  const read = (options?: ReadWorkflowRunsOptions) => {
    const scope = workflowWatcher.honorScope ? options?.scope : undefined;
    if (scope === undefined) return workflowWatcher.records;
    return workflowWatcher.records.filter(
      (run) =>
        runBelongsToSession(run as never, scope.sessionId) ||
        (scope.launched && runLaunchedBySession(run as never, scope.sessionId)),
    );
  };
  return {
    readWorkflowRuns: vi.fn(
      (_runtime: unknown, options?: ReadWorkflowRunsOptions) =>
        workflowWatcher.gate?.then(() => read(options)) ?? read(options),
    ),
  };
});
const telemetry = vi.hoisted(() => ({
  runInSpan: vi.fn(async (_name: string, _attributes: unknown, work: () => Promise<unknown>) => work()),
  recordEvent: vi.fn(async () => undefined),
  recordWarning: vi.fn(async () => undefined),
  recordError: vi.fn(async () => undefined),
  shutdown: vi.fn(async () => undefined),
}));
vi.mock('@agimon-ai/po-core/telemetry', () => ({ createPoTelemetry: () => telemetry }));
// The executor has its own tests; this suite covers how the server plugin launches and controls runs.
vi.mock('../../../src/services/stepExecutor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/stepExecutor')>()),
  createStepExecutor: vi.fn(() => ({})),
  createNativeStepPaneLauncher: vi.fn(),
}));

async function fixture(
  options: {
    environment?: Record<string, string>;
    closeReason?: 'released' | 'host_shutdown';
    codemode?: boolean;
    modes?: string[];
    artifactRoot?: string;
    narration?: (request: { text: string }) => void | Promise<void>;
    readiness?: ReturnType<typeof createPoReadinessCoordinator>;
    requestApi?: PoApiContext['requestApi'];
    sessionService?: PoApiContext['sessionService'];
    sessionCommunication?: PoApiContext['sessionCommunication'];
    publishActivity?: PoApiContext['publishActivity'];
    sessionContext?: PoApiContext['sessionContext'];
    records?: typeof workflowWatcher.records;
    noShell?: boolean;
    storedDirectory?: string;
    workflowContext?: PoWorkflowContextService;
    telemetry?: Parameters<PoServerScope['serve']>[0]['platform']['telemetry'];
  } = {},
) {
  workflowWatcher.honorScope = false;
  workflowWatcher.records = options.records ?? [
    { piSessionId: 'workflow-headless-test', view: { runKey: 'run-1', workspace: '/tmp' } },
    { piSessionId: 'other', view: { runKey: 'foreign', workspace: '/tmp' } },
    { view: { runKey: 'unstamped', workspace: '/tmp' } },
  ];
  let modes: string[] = options.modes ?? [];
  const execution = {
    cwd: process.cwd(),
    // The mocked catalog lists workflows under /tmp, which launches must be inside.
    repoRoot: '/tmp',
    sessionId: 'workflow-headless-test',
    environment: options.environment ?? {},
    ...(options.sessionContext === undefined ? {} : { sessionContext: options.sessionContext }),
    get selection() {
      return { preset: 'copilot', activeLayers: [], domains: [], state: { mode: modes } };
    },
    client: { notify: vi.fn(), request: vi.fn(), setStatus: vi.fn() },
    session: {
      closeReason: options.closeReason,
      entries: vi.fn(() => []),
      appendCustomEntry: vi.fn(),
      appendMessage: vi.fn(async () => 'completion-entry'),
      admitPrompt: vi.fn(async () => undefined),
      admitMessage: vi.fn(async () => undefined),
      prompt: vi.fn(),
      abort: vi.fn(),
      compact: vi.fn(),
      activity: vi.fn(),
    },
    shutdown: vi.fn(),
  } as unknown as PoHeadlessExecutionContext;
  const activities: PoHeadlessActivity[] = [];
  const tools: PoHeadlessTool[] = [];
  const resources: PoHeadlessResource[] = [];
  const commands: PoHeadlessCommand[] = [];
  const hooks: PoHeadlessHook[] = [];
  const registration = { dispose: vi.fn() };
  const registerToolRestriction = vi.fn(() => registration);
  let backgroundProvider: BackgroundWorkProvider | undefined;
  const backgroundUpdate = vi.fn();
  const backgroundDispose = vi.fn();
  const registerBackground = vi.fn((provider: BackgroundWorkProvider) => {
    backgroundProvider = provider;
    return { provider: provider.provider, generation: 'test', update: backgroundUpdate, dispose: backgroundDispose };
  });
  const host = {
    context: execution,
    changeSelection: vi.fn(async ({ values: selected }: { values?: string[] }) => {
      if (selected) modes = selected;
    }),
    assertActive: vi.fn(),
    subscribeSelection: vi.fn(() => () => undefined),
    registerToolRestriction,
    registerActivity: (activity: PoHeadlessActivity) => {
      // A session API mounts as an activity; an active session starts it at once, as the host does.
      if (activity.name.startsWith('api:')) {
        const stop = Promise.resolve(activity.start(execution));
        return { dispose: () => void stop.then((cleanup) => cleanup?.()) };
      }
      activities.push(activity);
      return registration;
    },
    registerTool: (tool: PoHeadlessTool) => {
      tools.push(tool);
      return registration;
    },
    registerResource: (resource: PoHeadlessResource) => {
      resources.push(resource);
      return registration;
    },
    registerCommand: (command: PoHeadlessCommand) => {
      commands.push(command);
      return registration;
    },
    registerHook: (hook: PoHeadlessHook) => {
      hooks.push(hook);
      return registration;
    },
  } as unknown as PoHeadlessHostService;
  const apis: PoApi[] = [];
  const serverHost = {
    scope: 'session',
    registerApi: (api: PoApi) => {
      apis.push(api);
      return { mounted: true, dispose: vi.fn() };
    },
    registerChannel: () => registration,
    context: {
      cwd: execution.cwd,
      environment: execution.environment,
      homeDirectory: '/tmp/po-workflow-fixture-home',
      directEvents: { publish: vi.fn(), subscribe: vi.fn(() => () => undefined) },
      ...(options.requestApi === undefined ? {} : { requestApi: options.requestApi }),
      ...(options.sessionService === undefined ? {} : { sessionService: options.sessionService }),
      ...(options.sessionCommunication === undefined ? {} : { sessionCommunication: options.sessionCommunication }),
      ...(options.publishActivity === undefined ? {} : { publishActivity: options.publishActivity }),
    },
  } as unknown as PoServerHostService;
  const workflowRuntime = createTestWorkflowRuntime({
    cwd: execution.cwd,
    homeDirectory: serverHost.context.homeDirectory!,
    temporaryDirectory: os.tmpdir(),
    baseEnvironment: execution.environment,
  });
  const hostBindings: Binding[] = [];
  const sessionBindings: Binding[] = [];
  // A host that runs no commands binds its own workflow host and mounts no shell at all.
  if (options.noShell)
    hostBindings.push([PO_WORKFLOW_HOST_CONTRACT, { ...workflowRuntime.workflowHost, noShell: true }]);
  sessionBindings.push([PO_SESSION_FILES_CONTRACT, { temporaryDirectory: workflowRuntime.temporaryDirectory! }]);
  hostBindings.push([PO_WORKFLOW_STORE_CONTRACT, workflowRuntime.workflowStore!()]);
  if (options.storedDirectory !== undefined)
    hostBindings.push([
      PO_WORKFLOW_LIBRARY_CONTRACT,
      { sources: [{ source: 'host', directory: options.storedDirectory }] },
    ]);
  if (options.artifactRoot !== undefined)
    hostBindings.push([
      WORKFLOW_ARTIFACT_CONTRACT,
      { rootForSession: async () => options.artifactRoot, registerWorkflowVisibility: () => () => undefined },
    ]);
  if (options.narration !== undefined)
    sessionBindings.push([PO_NARRATION_CONTRACT, { generation: 'fixture', request: options.narration }]);
  const readiness = options.readiness ?? createPoReadinessCoordinator();
  sessionBindings.push([PO_READINESS_CONTRACT, readiness]);
  sessionBindings.push([PoHeadlessHost, host]);
  sessionBindings.push([
    PO_BACKGROUND_WORK_CONTRACT,
    { generation: 'test', register: registerBackground, snapshot: () => ({ items: [], errors: [] }) },
  ]);
  const namespaces: PoCodemodeNamespace[] = [];
  const namespaceDispose = vi.fn();
  if (options.codemode)
    sessionBindings.push([
      PO_CODEMODE_CONTRACT,
      {
        register: (_source: string, namespace: PoCodemodeNamespace) => {
          namespaces.push(namespace);
          return { dispose: namespaceDispose };
        },
        list: () => namespaces,
        registerScripts: () => ({ dispose: vi.fn() }),
        listScripts: () => [],
        subscribe: () => () => undefined,
      },
    ]);
  if (options.workflowContext !== undefined)
    sessionBindings.push([PO_WORKFLOW_CONTEXT_CONTRACT, options.workflowContext]);
  const { close, scope } = await mountPlugin(
    serverHost,
    workflowRuntime.fs,
    hostBindings,
    sessionBindings,
    options.telemetry,
  );
  await vi.waitFor(() => expect(registerBackground).toHaveBeenCalledOnce());
  // The mount returns before startup has read history. A test starts from a settled session unless it holds that read open.
  if (workflowWatcher.gate === undefined)
    await vi.waitFor(() => expect(['ready', 'failed']).toContain(readiness.read('@agimon-ai/po-workflow')?.state));
  return {
    execution,
    host,
    serverHost,
    workflowRuntime,
    apis,
    activities,
    tools,
    resources,
    commands,
    hooks,
    registration,
    registerToolRestriction,
    namespaces,
    namespaceDispose,
    close,
    scope,
    backgroundProvider: () => backgroundProvider,
    backgroundUpdate,
    backgroundDispose,
  };
}

describe('workflow server plugin', () => {
  it('returns a typed admission refusal and traces no target data', async () => {
    const spans: Tracer.Span[] = [];
    const test = await fixture({
      environment: { PO_WORKFLOW_TARGET_WAIT_MS: '0' },
      telemetry: {
        tracer: Tracer.make({
          span: (options) => {
            const span = Tracer.nativeTracer.span(options);
            spans.push(span);
            return span;
          },
        }),
        logger: Logger.defaultLogger,
        endpointSource: 'none',
        flush: vi.fn(async () => undefined),
      },
    });
    try {
      const admissions = test.scope.resolve(PO_WORKFLOW_ADMISSIONS_CONTRACT)!;
      const target = 'private-target-session';
      const report = await admissions.validate({
        kind: 'launch',
        definition: { source: 'repo', key: 'private.yml' },
        overrides: { targetSessionId: target },
      });
      expect(report.errors).toEqual([{ code: 'target-unavailable', message: expect.stringContaining(target) }]);
      const span = spans.find(({ name }) => name === 'po_workflow.validate');
      expect(span?.status._tag).toBe('Ended');
      expect([...span!.attributes]).toEqual([]);
      expect(JSON.stringify(span?.status._tag === 'Ended' ? span.status.exit : undefined)).not.toMatch(
        /private|target-unavailable/,
      );
    } finally {
      await test.close();
    }
  });

  it('selects the artifact capability for new runs', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-artifact-capability-'));
    const artifactRoot = path.join(directory, 'artifacts');
    const before = vi.mocked(createEmbeddedWorkflowFeature).mock.calls.length;
    const test = await fixture({ artifactRoot });
    try {
      const paths = await Promise.all(
        vi
          .mocked(createEmbeddedWorkflowFeature)
          .mock.calls.slice(before)
          .flatMap(([options]) =>
            options?.registry
              ? [options.registry.runDirectoryFor({ workspace: 'repo', stage: 'running', runKey: 'sample' } as never)]
              : [],
          ),
      );
      // A new run's content lands in the session artifact folder, beside the registry home.
      expect(paths).toContain(path.join(artifactRoot, 'workflows', 'repo', 'sample'));
    } finally {
      await test.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
  for (const destination of ['delegated', 'root', 'root-batch', 'launcher', 'launcher-busy'] as const) {
    it(`delivers ${destination} completion through the actual Durable host history and model context`, async () => {
      const quiet = destination === 'delegated';
      const launched = destination === 'launcher' || destination === 'launcher-busy';
      const busy = destination === 'launcher-busy';
      let releaseTurn: () => void = () => undefined;
      const firstTurn = new Promise<void>((resolve) => {
        releaseTurn = resolve;
      });
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-real-host-'));
      const agentDir = path.join(root, 'agent');
      fs.mkdirSync(agentDir);
      const nextPath = path.join(root, 'next.workflow.yml');
      fs.writeFileSync(
        path.join(root, 'AGENTS.md'),
        'Playbook: After Finished 0 completes, launch next.workflow.yml once.',
      );
      fs.writeFileSync(
        nextPath,
        'name: Next\njobs:\n  build:\n    steps:\n      - name: Check\n        run: echo verified\n',
      );
      const launchCount = () =>
        embeddedFeature.run.mock.calls.filter(([input]) => input?.workflowPath === nextPath).length;
      vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
      const model: NonNullable<ReturnType<ModelRuntime['getModel']>> = {
        id: 'test',
        name: 'Test',
        provider: 'fixture',
        api: 'test',
        baseUrl: 'http://localhost',
        reasoning: false,
        input: ['text'],
        contextWindow: 65536,
        maxTokens: 128,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
      const streamSimple = vi.fn<ModelRuntime['streamSimple']>((_model, request) => {
        const launch =
          launched &&
          request.messages.some(
            (entry) => entry.role === 'user' && JSON.stringify(entry.content).includes('Resume your playbook'),
          ) &&
          !request.messages.some((entry) => entry.role === 'toolResult' && entry.toolName === 'launch_workflow');
        const message: Awaited<ReturnType<ModelRuntime['complete']>> = {
          role: 'assistant',
          api: model.api,
          provider: model.provider,
          model: model.id,
          timestamp: Date.now(),
          content: launch
            ? [
                {
                  type: 'toolCall',
                  id: 'next-workflow',
                  name: 'launch_workflow',
                  arguments: { workflowPath: nextPath },
                },
              ]
            : [{ type: 'text', text: 'Acknowledged' }],
          stopReason: launch ? 'toolUse' : 'stop',
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        };
        return {
          async *[Symbol.asyncIterator]() {
            if (busy && streamSimple.mock.calls.length === 1) await firstTurn;
            yield { type: 'start', partial: message };
            yield { type: 'done', reason: launch ? 'toolUse' : 'stop', message };
          },
          result: async () => message,
        } as unknown as ReturnType<ModelRuntime['streamSimple']>;
      });
      const models = vi.spyOn(ModelRuntime, 'create').mockResolvedValue({
        getAuth: vi.fn(),
        registerProvider: vi.fn(),
        getModel: () => model,
        getModels: () => [model],
        getAvailable: async () => [model],
        getAvailableSnapshot: () => [model],
        hasConfiguredAuth: () => true,
        streamSimple,
        complete: vi.fn(),
      } as unknown as ModelRuntime);
      const sessionId = 'workflow-real-host';
      const records = Array.from({ length: destination === 'root-batch' ? 2 : 1 }, (_, index) => ({
        runKey: `finished-${index}`,
        runId: `generation-${index}`,
        workspace: root,
        displayName: `Finished ${index}`,
        startedAt: new Date().toISOString(),
        stage: 'running',
        env: {
          PO_SESSION_ID: launched ? 'workflow-child' : sessionId,
          ...(quiet || launched ? { PO_WORKFLOW_LAUNCHER_SESSION_ID: quiet ? 'parent' : sessionId } : {}),
        },
      }));
      const scoped = (record: (typeof records)[number]) => ({
        piSessionId: record.env.PO_SESSION_ID,
        launcherSessionId: record.env.PO_WORKFLOW_LAUNCHER_SESSION_ID,
        view: { ...record, jobs: [] },
      });
      workflowWatcher.records = records.map(scoped);
      const declaration = {
        packageName: '@agimon-ai/po-workflow',
        entry: './server.ts',
        module: './server.mjs',
        scopes: ['session' as const],
        required: true,
        owners: [{ preset: 'copilot', layer: 'default' }],
      };
      let session: Awaited<ReturnType<typeof createHeadlessSessionHost>> | undefined;
      let apis: Awaited<ReturnType<typeof serveSessionApis>> | undefined;
      try {
        session = await createHeadlessSessionHost({
          platform: createNodePlatform({ sessionsRoot: path.join(root, 'sessions') }),
          cwd: root,
          repoRoot: root,
          sessionId,
          sessionName: 'Workflow fixture',
          launch: { provider: model.provider, model: model.id },
          environment: { HOME: root, PI_CODING_AGENT_DIR: agentDir },
          piExtensions: false,
          candidates: [declaration],
          selection: { preset: 'copilot', activeLayers: [], domains: [] },
        });
        // The workflow store is host scoped, so it binds on the hub's scope the session opens below.
        const hubScope = await PoServerScope.open('host');
        await hubScope.bind(PO_WORKFLOW_STORE_CONTRACT, createTestWorkflowStore());
        apis = await serveSessionApis({
          parentScope: hubScope,
          platform: createNodePlatform({ sessionsRoot: path.join(root, 'sessions') }),
          sessionId,
          cwd: root,
          environment: { HOME: root },
          hubToken: 'fixture',
          // The production server plugin mounts its catalog channel; the hub transport is out of scope here.
          mountChannel: () => ({ mounted: true, dispose: () => undefined }),
          apis: [],
          packages: [
            {
              declaration,
              plugin: workflowServerPlugin,
            },
          ],
          directEvents: { publish: () => undefined, subscribe: () => () => undefined, close: () => undefined },
          preparePackages: async (scopeRoot) => {
            await session!.preparePackages(scopeRoot);
          },
          activatePackages: session.activatePackages,
          canDispatch: session.canDispatch,
          onNotice: vi.fn(),
        });
        const work = busy ? session.host!.context.session.prompt('Start work.') : undefined;
        if (busy) await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
        const finished = async () =>
          (await session!.runtime.readEntries()).entries.filter(
            (entry) =>
              entry.type === 'message' &&
              entry.message.role === 'custom' &&
              entry.message.customType === 'workflow-run-finished',
          );
        const terminal = records.map((record) => ({ ...record, stage: 'completed' }));
        embeddedFeature.registry.listRuns.mockResolvedValue(terminal);
        workflowWatcher.records = terminal.map(scoped);
        telemetry.recordEvent.mockClear();
        embeddedFeature.emit('runFinished');
        if (busy) {
          // Completion is acknowledged while the turn is still streaming, then steered into it.
          await vi.waitFor(() =>
            expect(telemetry.recordEvent).toHaveBeenCalledWith(
              'po_workflow.run_transition',
              expect.objectContaining({
                outcome: 'completed',
                'workflow.run.id': expect.any(String),
                'workflow.run.key': expect.any(String),
                'workflow.workspace': expect.any(String),
              }),
            ),
          );
          expect(await finished()).toHaveLength(0);
          expect(streamSimple).toHaveBeenCalledOnce();
          releaseTurn();
          await work;
        }
        await vi.waitFor(async () => {
          expect(await finished()).toHaveLength(1);
        });
        if (launched) await vi.waitFor(() => expect(launchCount()).toBe(1));
        await vi.waitFor(async () => expect((await session!.host!.context.session.activity()).isIdle).toBe(true));
        expect(streamSimple).toHaveBeenCalledTimes(quiet ? 0 : 1 + Number(busy) + Number(launched));
        expect(launchCount()).toBe(launched ? 1 : 0);
        const entries = (await session.runtime.readEntries()).entries;
        const messages = entries.filter((entry) => entry.type === 'message').map((entry) => entry.message);
        const custom = messages.filter(
          (entry): entry is Extract<NonNullable<typeof entry>, { role: 'custom' }> =>
            entry?.role === 'custom' && entry.customType === 'workflow-run-finished',
        );
        expect(custom).toHaveLength(1);
        expect(custom[0]!.details).toMatchObject({ runIds: records.map((record) => record.runId) });
        // The completion is stored once, as itself; only the model reads its content as user input.
        expect(messages.filter((entry) => entry?.role === 'user')).toEqual(
          busy ? [expect.objectContaining({ content: 'Start work.' })] : [],
        );
        if (!quiet) {
          const request = streamSimple.mock.calls.at(-1)![1];
          expect(
            request.messages.some(
              (entry) => entry.role === 'user' && JSON.stringify(entry.content).includes('completed.'),
            ),
          ).toBe(true);
        }
        const context = await session.host!.context.session.contextMessages!();
        expect(
          context.filter((entry) => entry.role === 'custom' && entry.customType === 'workflow-run-finished'),
        ).toHaveLength(1);
        expect(context.filter((entry) => entry.role === 'user')).toHaveLength(busy ? 1 : 0);
      } finally {
        releaseTurn();
        await apis?.close();
        await session?.dispose();
        models.mockRestore();
        vi.unstubAllEnvs();
        embeddedFeature.registry.listRuns.mockResolvedValue([]);
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
  for (const destination of ['delegated', 'root', 'launcher']) {
    const quiet = destination === 'delegated';
    const launched = destination === 'launcher';
    it(`delivers ${destination} completion exactly once and retains background work until acceptance`, async () => {
      const test = await fixture();
      let accept!: () => void;
      const posted = vi.mocked(quiet ? test.execution.session.appendMessage! : test.execution.session.admitMessage!);
      const gate = new Promise<void>((resolve) => {
        accept = resolve;
      });
      if (quiet)
        vi.mocked(test.execution.session.appendMessage!).mockImplementationOnce(async () => {
          await gate;
          return 'entry';
        });
      else vi.mocked(test.execution.session.admitMessage!).mockImplementationOnce(() => gate);
      const hook = test.hooks.find(({ event }) => event === 'tool_execution_end')!;
      const record = {
        runKey: 'terminal',
        runId: 'terminal-generation',
        workspace: '/tmp',
        displayName: 'Terminal',
        startedAt: new Date().toISOString(),
        stage: 'completed',
        env: {
          PO_SESSION_ID: launched ? 'workflow-child' : test.execution.sessionId,
          ...(quiet
            ? { PO_WORKFLOW_LAUNCHER_SESSION_ID: 'parent' }
            : launched
              ? { PO_WORKFLOW_LAUNCHER_SESSION_ID: test.execution.sessionId }
              : {}),
        },
      };
      const scoped = {
        piSessionId: record.env.PO_SESSION_ID,
        ...(quiet ? { launcherSessionId: 'parent' } : launched ? { launcherSessionId: test.execution.sessionId } : {}),
        view: { ...record, stage: 'running', jobs: [] },
      };
      try {
        workflowWatcher.records = [scoped];
        await hook.handle({} as never, test.execution);
        embeddedFeature.registry.listRuns.mockResolvedValueOnce([record]);
        workflowWatcher.records = [{ ...scoped, view: { ...scoped.view, stage: 'completed' } }];
        const refresh = hook.handle({} as never, test.execution);
        await vi.waitFor(() => expect(posted).toHaveBeenCalledOnce());
        expect(test.backgroundProvider()?.listActiveWork()).toEqual([
          { id: '/tmp/terminal', sessionId: test.execution.sessionId },
        ]);
        expect(test.execution.session.admitPrompt).not.toHaveBeenCalled();
        accept();
        await refresh;
        expect(test.execution.session.admitMessage).toHaveBeenCalledTimes(quiet ? 0 : 1);
        const text = posted.mock.calls[0]![0].text;
        if (quiet) expect(text).not.toContain('Resume your playbook');
        else expect(text).toContain('Resume your playbook');
        expect(text).not.toContain('troubleshoot and recover');
        if (launched) expect(text).toContain('workflow session workflow-child');
        expect(test.backgroundProvider()?.listActiveWork()).toEqual([]);
        await hook.handle({} as never, test.execution);
        expect(posted).toHaveBeenCalledOnce();
        expect(posted.mock.calls[0]![0]).toEqual(
          expect.objectContaining({
            type: 'workflow-run-finished',
            details: expect.objectContaining({ runIds: ['terminal-generation'] }),
          }),
        );
        expect(test.execution.session.admitPrompt).not.toHaveBeenCalled();
      } finally {
        accept?.();
        await test.close();
      }
    });
  }

  it('says a finished dry run left nothing to act on, with no outputs or playbook prompt', async () => {
    const test = await fixture();
    try {
      const hook = test.hooks.find(({ event }) => event === 'tool_execution_end')!;
      const record = {
        runKey: 'dry',
        runId: 'dry-generation',
        workspace: '/tmp',
        displayName: 'Dry',
        startedAt: new Date().toISOString(),
        stage: 'completed',
        dryRun: true,
        env: { PO_SESSION_ID: test.execution.sessionId },
      };
      const scoped = { piSessionId: test.execution.sessionId, view: { ...record, stage: 'running', jobs: [] } };
      workflowWatcher.records = [scoped];
      await hook.handle({} as never, test.execution);
      embeddedFeature.registry.listRuns.mockResolvedValueOnce([record]);
      workflowWatcher.records = [{ ...scoped, view: { ...scoped.view, stage: 'completed' } }];
      await hook.handle({} as never, test.execution);
      const posted = vi.mocked(test.execution.session.admitMessage!);
      await vi.waitFor(() => expect(posted).toHaveBeenCalledOnce());
      const text = posted.mock.calls[0]![0].text;
      expect(text).toContain('Dry run completed. Nothing executed, so there are no outputs to act on.');
      expect(text).not.toContain('Resume your playbook');
      expect(text).not.toContain('Run directory:');
    } finally {
      await test.close();
    }
  });

  it('registers no agent_settled outcome gate; the host step executor steers step sessions natively', async () => {
    const test = await fixture();
    try {
      const runtime = createWorkflowServerRuntime(test.host, test.serverHost, test.workflowRuntime);
      expect(runtime.hooks?.map(({ event }) => event)).not.toContain('agent_settled');
    } finally {
      await test.close();
    }
  });
  it.each(['owner', 'launcher'])('routes delegated errors to %s without waking the launcher', async (destination) => {
    const test = await fixture();
    const hook = test.hooks.find(({ event }) => event === 'tool_execution_end')!;
    const owner = destination === 'owner' ? test.execution.sessionId : 'workflow-child';
    const launcher = destination === 'launcher' ? test.execution.sessionId : 'parent';
    const record = {
      runKey: 'failure',
      runId: 'failure-id',
      workspace: '/tmp',
      displayName: 'Failure',
      startedAt: new Date().toISOString(),
      stage: 'error',
      errorMessage: 'provider refused',
      env: { PO_SESSION_ID: owner, PO_WORKFLOW_LAUNCHER_SESSION_ID: launcher },
    };
    const scoped = { piSessionId: owner, launcherSessionId: launcher, view: { ...record, stage: 'running', jobs: [] } };
    try {
      workflowWatcher.records = [scoped];
      await hook.handle({} as never, test.execution);
      if (destination === 'owner') embeddedFeature.registry.listRuns.mockResolvedValueOnce([record]);
      workflowWatcher.records = [{ ...scoped, view: { ...scoped.view, stage: 'error' } }];
      await hook.handle({} as never, test.execution);
      await hook.handle({} as never, test.execution);
      expect(test.execution.session.appendMessage).not.toHaveBeenCalled();
      expect(test.execution.session.admitMessage).toHaveBeenCalledTimes(destination === 'owner' ? 1 : 0);
      if (destination === 'launcher') {
        expect(test.execution.client.notify).toHaveBeenCalledWith(
          expect.objectContaining({ level: 'error', body: expect.stringContaining('(failure)') }),
        );
      } else {
        expect(test.execution.session.admitMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            text: expect.stringContaining('workflow.recoveryEvidence({"runKey":"failure","workspace":"/tmp"})'),
            details: expect.objectContaining({
              runs: [expect.objectContaining({ runId: 'failure-id', ownerSessionId: owner })],
            }),
          }),
          'steer',
          expect.any(String),
        );
      }
    } finally {
      await test.close();
    }
  });

  it('retains completion when its run key has been reused and never delivers the replacement generation', async () => {
    const test = await fixture();
    const hook = test.hooks.find(({ event }) => event === 'tool_execution_end')!;
    const record = {
      runKey: 'reused',
      runId: 'original',
      workspace: '/tmp',
      displayName: 'Original',
      startedAt: new Date().toISOString(),
      stage: 'running',
      env: { PO_SESSION_ID: test.execution.sessionId },
    };
    const scoped = { piSessionId: test.execution.sessionId, view: { ...record, jobs: [] } };
    try {
      workflowWatcher.records = [scoped];
      await hook.handle({} as never, test.execution);
      workflowWatcher.records = [
        { ...scoped, view: { ...scoped.view, stage: 'error', failedJob: 'test', errorMessage: 'failed' } },
      ];
      embeddedFeature.registry.listRuns.mockResolvedValueOnce([{ ...record, stage: 'error', runId: 'replacement' }]);
      await hook.handle({} as never, test.execution);
      expect(test.execution.session.appendMessage).not.toHaveBeenCalled();
      expect(test.execution.session.admitPrompt).not.toHaveBeenCalled();
      expect(test.backgroundProvider()?.listActiveWork()).toHaveLength(1);
      embeddedFeature.registry.listRuns.mockResolvedValueOnce([
        { ...record, stage: 'error', failedJob: 'test', errorMessage: 'failed' },
      ]);
      await hook.handle({} as never, test.execution);
      expect(vi.mocked(test.execution.session.admitMessage!).mock.calls[0]![0]).toEqual(
        expect.objectContaining({ text: expect.stringContaining('Failed job: test') }),
      );
      expect(test.execution.session.appendMessage).not.toHaveBeenCalled();
      expect(test.execution.session.admitMessage).toHaveBeenCalledOnce();
      // The delivered identity is persisted so a reopened session does not announce it again (plan 6.3).
      await vi.waitFor(() =>
        expect(test.execution.session.appendCustomEntry).toHaveBeenCalledWith(
          'po.workflow.delivered',
          expect.objectContaining({ identities: expect.arrayContaining([expect.any(String)]) }),
        ),
      );
      expect(test.backgroundProvider()?.listActiveWork()).toEqual([]);
    } finally {
      await test.close();
    }
  });

  it('retries custom admission with the same identity without an informational append or environmental prompt', async () => {
    const test = await fixture();
    const hook = test.hooks.find(({ event }) => event === 'tool_execution_end')!;
    const record = {
      runKey: 'retry',
      runId: 'retry-generation',
      workspace: '/tmp',
      displayName: 'Retry',
      startedAt: new Date().toISOString(),
      stage: 'completed',
      env: { PO_SESSION_ID: test.execution.sessionId },
    };
    const scoped = { piSessionId: test.execution.sessionId, view: { ...record, stage: 'running', jobs: [] } };
    try {
      workflowWatcher.records = [scoped];
      await hook.handle({} as never, test.execution);
      vi.mocked(test.execution.session.admitMessage!).mockRejectedValueOnce(new Error('admission unavailable'));
      embeddedFeature.registry.listRuns.mockResolvedValueOnce([record]);
      workflowWatcher.records = [{ ...scoped, view: { ...scoped.view, stage: 'completed' } }];
      await hook.handle({} as never, test.execution);
      expect(test.backgroundProvider()?.listActiveWork()).toHaveLength(1);
      // The frozen batch retries without revalidating, so the registry is not read again.
      await hook.handle({} as never, test.execution);
      expect(test.execution.session.appendMessage).not.toHaveBeenCalled();
      expect(test.execution.session.admitPrompt).not.toHaveBeenCalled();
      const admissions = vi.mocked(test.execution.session.admitMessage!).mock.calls;
      expect(admissions).toHaveLength(2);
      expect(admissions[0]).toEqual(admissions[1]);
      expect(test.backgroundProvider()?.listActiveWork()).toEqual([]);
    } finally {
      await test.close();
    }
  });

  it('admits a fresh run that finished before the first observation but not a historical one', async () => {
    const record = {
      runKey: 'early',
      runId: 'early-generation',
      workspace: '/tmp',
      displayName: 'Early',
      startedAt: new Date(Date.now() + 1000).toISOString(),
      stage: 'completed',
      env: { PO_SESSION_ID: 'workflow-headless-test' },
    };
    const historical = {
      ...record,
      runKey: 'old',
      runId: 'old-generation',
      displayName: 'Old',
      startedAt: '2020-01-01T00:00:00.000Z',
    };
    const test = await fixture({
      records: [record, historical].map((view) => ({
        piSessionId: 'workflow-headless-test',
        view: { ...view, jobs: [] },
      })),
    });
    embeddedFeature.registry.listRuns.mockResolvedValueOnce([record]);
    try {
      await test.hooks.find(({ event }) => event === 'tool_execution_end')!.handle({} as never, test.execution);
      const admissions = vi.mocked(test.execution.session.admitMessage!).mock.calls;
      expect(admissions).toHaveLength(1);
      expect(admissions[0]![0]).toEqual(
        expect.objectContaining({ details: expect.objectContaining({ runIds: ['early-generation'] }) }),
      );
    } finally {
      await test.close();
    }
  });
  it('caps automatic completion admission at five one-second attempts and retains work for a lifecycle retry', async () => {
    const test = await fixture();
    const hook = test.hooks.find(({ event }) => event === 'tool_execution_end')!;
    const record = {
      runKey: 'bounded-retry',
      runId: 'bounded-generation',
      workspace: '/tmp',
      displayName: 'Bounded',
      startedAt: new Date().toISOString(),
      stage: 'completed',
      env: { PO_SESSION_ID: test.execution.sessionId },
    };
    const scoped = { piSessionId: test.execution.sessionId, view: { ...record, stage: 'running', jobs: [] } };
    const admission = vi.mocked(test.execution.session.admitMessage!);
    try {
      workflowWatcher.records = [scoped];
      await hook.handle({} as never, test.execution);
      vi.useFakeTimers();
      admission.mockRejectedValue(new Error('admission unavailable'));
      embeddedFeature.registry.listRuns.mockResolvedValueOnce([record]);
      workflowWatcher.records = [{ ...scoped, view: { ...scoped.view, stage: 'completed' } }];
      await hook.handle({} as never, test.execution);
      expect(admission).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(999);
      expect(admission).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(admission).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(admission).toHaveBeenCalledTimes(5);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(admission).toHaveBeenCalledTimes(5);
      expect(test.backgroundProvider()?.listActiveWork()).toHaveLength(1);
      admission.mockResolvedValueOnce(undefined);
      await hook.handle({} as never, test.execution);
      expect(admission).toHaveBeenCalledTimes(6);
      expect(test.backgroundProvider()?.listActiveWork()).toEqual([]);
      expect(test.execution.session.appendMessage).not.toHaveBeenCalled();
      expect(test.execution.session.admitPrompt).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await test.close();
    }
  });
  it('does not retry a loud completion after disposal during acknowledgment', async () => {
    const test = await fixture();
    const hook = test.hooks.find(({ event }) => event === 'tool_execution_end')!;
    let accept!: () => void;
    const record = {
      runKey: 'cancel',
      runId: 'cancel-generation',
      workspace: '/tmp',
      displayName: 'Cancel',
      startedAt: new Date().toISOString(),
      stage: 'completed',
      env: { PO_SESSION_ID: test.execution.sessionId },
    };
    const scoped = { piSessionId: test.execution.sessionId, view: { ...record, stage: 'running', jobs: [] } };
    try {
      workflowWatcher.records = [scoped];
      await hook.handle({} as never, test.execution);
      vi.mocked(test.execution.session.admitMessage!).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            accept = resolve;
          }),
      );
      embeddedFeature.registry.listRuns.mockResolvedValueOnce([record]);
      workflowWatcher.records = [{ ...scoped, view: { ...scoped.view, stage: 'completed' } }];
      const refresh = hook.handle({} as never, test.execution);
      await vi.waitFor(() => expect(test.execution.session.admitMessage).toHaveBeenCalledOnce());
      await test.close();
      accept();
      await refresh;
      expect(test.execution.session.admitMessage).toHaveBeenCalledOnce();
      expect(test.execution.session.appendMessage).not.toHaveBeenCalled();
      expect(test.execution.session.admitPrompt).not.toHaveBeenCalled();
    } finally {
      accept?.();
    }
  });
  it('aborts a pending startup observer on disposal and fences its late completion', async () => {
    const test = await fixture();
    let finish!: () => void;
    embeddedFeature.control.start.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          finish = () => resolve(undefined);
        }),
    );
    // The fixture's mounted observer must not count as this runtime publishing after disposal.
    const publish = vi.fn();
    const serverHost: typeof test.serverHost = {
      ...test.serverHost,
      context: { ...test.serverHost.context, directEvents: { ...test.serverHost.context.directEvents!, publish } },
    };
    const runtime = createWorkflowServerRuntime(test.host, serverHost, test.workflowRuntime);
    const start = runtime.onStart();
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    const count = publish.mock.calls.length;
    try {
      await runtime.onDispose();
      await start;
      finish();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(publish).toHaveBeenCalledTimes(count);
    } finally {
      finish();
      await test.close();
    }
  });
  it('publishes the catalog once per window after a burst of tool calls, off the tool path', async () => {
    const test = await fixture();
    const publish = vi.mocked(test.serverHost.context.directEvents!.publish);
    const catalogs = () => publish.mock.calls.filter(([type]) => type === 'workflow_catalog').length;
    const hook = test.hooks.find(({ event }) => event === 'tool_execution_end')!;
    let closed = false;
    try {
      vi.useFakeTimers();
      const before = catalogs();
      for (let call = 0; call < 3; call += 1) await hook.handle({} as never, test.execution);
      expect(catalogs()).toBe(before);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(catalogs()).toBe(before + 1);
      // A publish still scheduled when the session closes never runs.
      await hook.handle({} as never, test.execution);
      closed = true;
      const closing = test.close();
      // Let scope disposal run its immediate callbacks without advancing the catalog window.
      await vi.advanceTimersByTimeAsync(0);
      await closing;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(catalogs()).toBe(before + 1);
    } finally {
      vi.useRealTimers();
      if (!closed) await test.close();
    }
  });
  it('mounts while workflow history is still being read and holds tools until it is', async () => {
    let release!: () => void;
    workflowWatcher.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const readiness = createPoReadinessCoordinator();
    const controls = embeddedFeature.feature.createRunControl.mock.calls.length;
    // Returning at all is the point: the host drops a package whose mount waits on history past its deadline.
    const test = await fixture({ readiness });
    try {
      expect(readiness.read('@agimon-ai/po-workflow')?.state).toBe('pending');
      // Opening the session starts this activity, which must not wait on history either.
      await test.activities[0]!.start(test.execution);
      let listed = false;
      const list = test.tools
        .find(({ name }) => name === 'list_workflows')!
        .execute('early', {}, undefined, undefined, test.execution)
        .finally(() => {
          listed = true;
        });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(listed).toBe(false);
      expect(embeddedFeature.feature.createRunControl).toHaveBeenCalledTimes(controls);
      release();
      expect(await list).not.toMatchObject({ isError: true });
      expect(readiness.read('@agimon-ai/po-workflow')?.state).toBe('ready');
      expect(embeddedFeature.feature.createRunControl.mock.calls.length).toBeGreaterThan(controls);
    } finally {
      release();
      workflowWatcher.gate = undefined;
      await test.close();
      await readiness.dispose();
    }
  });
  it('creates no observer and reports no failure when the session closes while history is still being read', async () => {
    let release!: () => void;
    workflowWatcher.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const notify = vi.fn();
    const readiness = createPoReadinessCoordinator({ notify });
    const controls = embeddedFeature.feature.createRunControl.mock.calls.length;
    const test = await fixture({ readiness });
    const publish = vi.mocked(test.serverHost.context.directEvents!.publish);
    const published = publish.mock.calls.length;
    try {
      await test.close();
      release();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(embeddedFeature.feature.createRunControl).toHaveBeenCalledTimes(controls);
      expect(publish).toHaveBeenCalledTimes(published);
      expect(notify).not.toHaveBeenCalled();
    } finally {
      release();
      workflowWatcher.gate = undefined;
      await readiness.dispose();
    }
  });

  it('publishes startup readiness and starts only one scoped observer before mode activation', async () => {
    const readiness = createPoReadinessCoordinator();
    const test = await fixture({ readiness });
    try {
      expect(readiness.read('@agimon-ai/po-workflow')?.state).toBe('ready');
      const count = embeddedFeature.feature.createRunControl.mock.calls.length;
      await Promise.all([test.activities[0]!.start(test.execution), test.activities[0]!.start(test.execution)]);
      expect(embeddedFeature.feature.createRunControl).toHaveBeenCalledTimes(count);
    } finally {
      await test.close();
      await readiness.dispose();
    }
  });
  it('retains one failed readiness notification and refuses tool admission after startup failure', async () => {
    const notify = vi.fn();
    const readiness = createPoReadinessCoordinator({ notify });
    embeddedFeature.control.start.mockRejectedValueOnce(new Error('startup observer failed'));
    const test = await fixture({ readiness });
    try {
      expect(readiness.read('@agimon-ai/po-workflow')?.state).toBe('failed');
      expect(notify).toHaveBeenCalledOnce();
      expect(
        await test.tools
          .find(({ name }) => name === 'list_workflows')!
          .execute('early', {}, undefined, undefined, test.execution),
      ).toMatchObject({ isError: true, details: { error: expect.stringContaining('startup observer failed') } });
    } finally {
      await test.close();
      await readiness.dispose();
    }
  });
  it('reads the package skills with only the Help guides gated from a mounted server plugin', async () => {
    const test = await fixture();
    try {
      const skills = test.resources.filter(({ kind }) => kind === 'skill');
      expect(skills.map(({ name }) => name).sort()).toEqual([
        'codemode-how-to-workflow',
        'codemode-how-to-workflow-admin',
        'help-how-to-workflow',
        'help-how-to-workflow-settings',
      ]);
      for (const help of skills) {
        if (help.name.startsWith('codemode-')) {
          expect(help.pinned).toBe(true);
          expect(help.when).toBeUndefined();
          continue;
        }
        expect(help.when).toEqual({ state: { mode: 'help' }, attribution: { kind: 'mode', name: 'help' } });
        expect(help.pinned).toBe(help.name === 'help-how-to-workflow' ? false : undefined);
      }
      for (const resource of skills) expect(await resource.read(test.execution)).toContain('#');
    } finally {
      await test.close();
    }
  });
  it('does not register a mode reselection hook', async () => {
    const test = await fixture({ environment: { WORKFLOW_MCP_MODE: 'on' } });
    try {
      expect(test.hooks.some(({ event }) => event === 'session_start')).toBe(false);
      expect(test.execution.selection.state?.['mode']).toEqual([]);
    } finally {
      await test.close();
    }
  });
  it('narrates only new owned transitions and leaves provider delivery gating intact', async () => {
    const narrate = vi.fn();
    const test = await fixture({ narration: narrate });
    try {
      const hook = test.hooks.find(({ event }) => event === 'tool_execution_end')!;
      const view = {
        runKey: 'fresh',
        workspace: '/tmp',
        displayName: 'Fresh',
        stage: 'running',
        startedAt: new Date(Date.now() + 1000).toISOString(),
        jobs: [],
      };
      workflowWatcher.records = [
        { piSessionId: test.execution.sessionId, view },
        { piSessionId: 'foreign', view: { ...view, runKey: 'foreign' } },
      ];
      await hook.handle({} as never, test.execution);
      await hook.handle({} as never, test.execution);
      expect(narrate).toHaveBeenCalledExactlyOnceWith({ text: 'Workflow launched: Fresh.' });
      workflowWatcher.records = [{ piSessionId: test.execution.sessionId, view: { ...view, stage: 'completed' } }];
      await hook.handle({} as never, test.execution);
      expect(narrate).toHaveBeenLastCalledWith({ text: 'Workflow succeeded: Fresh.' });
      // A run parked on the person's approval has not failed.
      const parked = { ...view, runKey: 'parked' };
      workflowWatcher.records = [{ piSessionId: test.execution.sessionId, view: parked }];
      await hook.handle({} as never, test.execution);
      workflowWatcher.records = [
        { piSessionId: test.execution.sessionId, view: { ...parked, stage: 'error', waiting: true } },
      ];
      await hook.handle({} as never, test.execution);
      expect(narrate).toHaveBeenLastCalledWith({ text: 'Workflow waiting for your approval: Fresh.' });
    } finally {
      await test.close();
    }
  });

  it('selects only unambiguous failed runs and validates the flat recovery schema', async () => {
    const test = await fixture();
    const tool = test.tools.find(({ name }) => name === 'workflow_tools')!;
    try {
      for (const records of [
        [],
        [{ runKey: 'broken', workspace: '/tmp', stage: 'running', displayName: 'Broken' }],
        [
          { runKey: 'broken', workspace: '/one', stage: 'error', displayName: 'Broken' },
          { runKey: 'broken', workspace: '/two', stage: 'error', displayName: 'Broken' },
        ],
      ]) {
        embeddedFeature.registry.listRuns.mockResolvedValueOnce(records);
        expect(
          await tool.execute('recover', { action: 'recover', runKey: 'broken' }, undefined, undefined, test.execution),
        ).toMatchObject({ isError: true });
      }
      expect(
        await tool.execute(
          'recover',
          { action: 'recover', runKey: 'broken', job: 'invented' },
          undefined,
          undefined,
          test.execution,
        ),
      ).toMatchObject({ isError: true });
    } finally {
      await test.close();
    }
  });

  it('mounts with no shell service when the bound host runs no commands', async () => {
    const test = await fixture({ noShell: true });
    try {
      expect(test.tools.map(({ name }) => name)).toEqual(expect.arrayContaining(['workflow_run', 'workflow_tools']));
    } finally {
      await test.close();
    }
  });

  it('offers the same human-approved delete through a main-agent-only fallback tool', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-delete-tool-'));
    const test = await fixture({ modes: ['help'], codemode: true, storedDirectory: directory });
    try {
      const target = path.join(directory, 'one.workflow.yml');
      fs.writeFileSync(target, 'name: One\njobs: {}\n');
      const tool = test.tools.find(({ name }) => name === DELETE_WORKFLOW_DEFINITION_TOOL_NAME)!;
      const input = { source: 'host', key: 'one.workflow.yml' };
      expect(tool.mainAgentOnly).toBe(true);
      expect(tool.approval!.requirement).toBe('human');
      expect(await tool.approval!.describe(input)).toEqual(
        await test.namespaces.find(({ name }) => name === 'workflow')!.approval!.deleteDefinition!.describe(input),
      );
      expect(test.registerToolRestriction).toHaveBeenCalledWith({
        excludedTools: expect.arrayContaining([DELETE_WORKFLOW_DEFINITION_TOOL_NAME]),
      });
      const result = await tool.execute('approved', input, undefined, undefined, test.execution);
      expect(result.details).toEqual({ ...input, deleted: true });
      expect(fs.existsSync(target)).toBe(false);
    } finally {
      await test.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
  it('gates only abandon, repair-run and help-repair actions with the namespace approvals', async () => {
    const test = await fixture();
    const tool = test.tools.find(({ name }) => name === 'workflow_tools')!;
    try {
      const approval = tool.approval!;
      expect(approval.requirement).toBe('human');
      for (const action of [
        'list-failed',
        'list-runs',
        'inspect-definition',
        'recovery-evidence',
        'validate',
        'inspect-run',
      ]) {
        expect(await approval.applies!({ action, runKey: 'broken' })).toBe(false);
      }
      for (const action of ['abandon', 'help-repair'])
        expect(await approval.applies!({ action, runKey: 'broken' })).toBe(true);
      expect(await approval.applies!({ action: 'repair-run', runKey: 'broken', fix: 'retry' })).toBe(true);
      embeddedFeature.registry.listRuns.mockResolvedValue([
        { runKey: 'broken', workspace: 'actual', stage: 'error', displayName: 'Broken', failedJob: 'build' },
      ]);
      const resolved = await approval.resolve!([{ action: 'abandon', runKey: 'broken' }]);
      expect(resolved).toEqual([{ action: 'abandon', runKey: 'broken', workspace: 'actual' }]);
      expect(await approval.describe(resolved[0])).toMatchObject({
        source: 'Workflow',
        details: [
          { label: 'Run', value: 'broken' },
          { label: 'Workspace', value: 'actual' },
          { label: 'Job', value: 'build' },
          { label: 'Last error', value: 'No cause recorded' },
          { label: 'Lock held', value: 'No' },
        ],
      });
      const repair = {
        action: 'repair-run',
        runKey: 'broken',
        workspace: 'actual',
        stage: 'error',
        revision: 'r',
        reason: 'retry',
        fix: '  Exact\n\nfix text.\n',
      };
      expect(await approval.resolve!([repair])).toEqual([repair]);
      expect(await approval.describe(repair)).toMatchObject({ source: 'Workflow', content: repair.fix });
      expect(
        S.decodeUnknownResult(workflowToolsInputSchema)({
          action: 'inspect-run',
          runKey: 'broken',
          workspace: 'default',
        })._tag === 'Success',
      ).toBe(true);
      expect(
        S.decodeUnknownResult(workflowToolsInputSchema)({ action: 'abandon', runKey: 'broken', extra: 1 })._tag ===
          'Success',
      ).toBe(false);
    } finally {
      await test.close();
    }
  });
  it('bypasses repair-run approval in Help mode only while the record leaves identity alone', async () => {
    const modes = ['help'];
    const test = await fixture({ modes });
    const approval = test.tools.find(({ name }) => name === 'workflow_tools')!.approval!;
    const base = { action: 'repair-run', runKey: 'broken', workspace: 'default', stage: 'error', revision: 'r' };
    try {
      expect(await approval.applies!({ ...base, fix: 'retry' })).toBe(false);
      expect(await approval.applies!({ ...base, record: { stage: 'error', fixLoopCycle: 0 } })).toBe(false);
      for (const key of ['allocation', 'admission', 'identities'])
        expect(await approval.applies!({ ...base, record: { stage: 'error', [key]: {} } })).toBe(true);
      expect(await approval.applies!({ action: 'abandon', runKey: 'broken' })).toBe(true);
      modes.splice(0);
      expect(await approval.applies!({ ...base, fix: 'retry' })).toBe(true);
    } finally {
      await test.close();
    }
  });
  it('routes each workflow_tools action to the shared operation of the same name', async () => {
    const test = await fixture();
    const tool = test.tools.find(({ name }) => name === 'workflow_tools')!;
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-tools-routing-'));
    const workflowPath = path.join(directory, 'two.workflow.yml');
    fs.writeFileSync(workflowPath, 'name: Two\njobs:\n  a:\n    steps:\n      - run: echo a\n');
    const call = async (input: Record<string, unknown>) => {
      const result = await tool.execute('routing', input, undefined, undefined, test.execution);
      return { isError: result.isError === true, text: JSON.stringify(result.content) };
    };
    const started = { startedAt: '2026-01-01T00:00:00Z' };
    try {
      embeddedFeature.registry.listRuns.mockResolvedValueOnce([
        { runKey: 'live', workspace: '/tmp', stage: 'running', displayName: 'Live', ...started },
        { runKey: 'done', workspace: '/tmp', stage: 'completed', displayName: 'Done', ...started },
        { runKey: 'broken', workspace: '/tmp', stage: 'error', displayName: 'Broken', ...started },
      ]);
      const listed = await call({ action: 'list-runs' });
      expect(listed.isError).toBe(false);
      for (const runKey of ['live', 'done', 'broken']) expect(listed.text).toContain(runKey);

      const definition = await call({ action: 'inspect-definition', path: workflowPath });
      expect(definition.isError).toBe(false);
      expect(definition.text).toContain('jobOrder');

      const validated = await call({ action: 'validate', workflowPath });
      expect(validated.text).toContain('diagnostics');

      embeddedFeature.registry.listRuns.mockResolvedValueOnce([]);
      const abandoned = await call({ action: 'abandon', runKey: 'broken' });
      expect(abandoned).toMatchObject({ isError: true });
      expect(abandoned.text).toContain('No failed workflow run matches this key');

      embeddedFeature.registry.inspectRunState.mockClear();
      await call({ action: 'inspect-run', runKey: 'broken', workspace: 'default' });
      expect(embeddedFeature.registry.inspectRunState).toHaveBeenCalledWith('default', 'broken');

      embeddedFeature.registry.inspectRunState.mockClear();
      const repaired = await call({
        action: 'repair-run',
        runKey: 'broken',
        workspace: 'default',
        stage: 'error',
        revision: 'r',
        reason: 'routing',
        fix: 'retry',
      });
      expect(repaired.isError).toBe(true);
      expect(embeddedFeature.registry.inspectRunState).toHaveBeenCalledWith('default', 'broken');

      const helped = await call({
        action: 'help-repair',
        runKey: 'broken',
        workspace: 'default',
        stage: 'error',
        revision: 'r',
        reason: 'routing',
      });
      expect(helped).toMatchObject({ isError: true });
      // It reaches the operation without Help mode; this fixture has no recorded failure to repair.
      expect(helped.text).toContain('No error directory exists for this run');
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
      await test.close();
    }
  });
  it('reads durable evidence and keeps the no-files fallback outside run.json', async () => {
    const test = await fixture();
    const tool = test.tools.find(({ name }) => name === 'workflow_tools')!;
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-evidence-'));
    const record = { runKey: 'broken', workspace: '/tmp', stage: 'error', displayName: 'Broken' };
    try {
      embeddedFeature.registry.runDirectoryFor.mockReturnValue(directory);
      embeddedFeature.registry.listRuns.mockResolvedValue([record]);
      const empty = await tool.execute(
        'evidence',
        { action: 'recovery-evidence', runKey: 'broken' },
        undefined,
        undefined,
        test.execution,
      );
      const text = JSON.stringify(empty);
      expect(text).toContain('No durable evidence files found.');
      const evidenceText = empty.content.find((item) => item.type === 'text');
      if (evidenceText?.type !== 'text') throw new Error('Missing evidence text');
      expect(JSON.parse(evidenceText.text.split('--- run.json ---\n')[1]!)).toEqual(record);
      fs.writeFileSync(path.join(directory, 'changelog.md'), 'repair evidence');
      const result = await tool.execute(
        'evidence',
        { action: 'recovery-evidence', runKey: 'broken' },
        undefined,
        undefined,
        test.execution,
      );
      expect(JSON.stringify(result)).toContain('--- changelog.md ---');
      expect(JSON.stringify(result)).not.toContain('--- context.md ---');
      embeddedFeature.recover.mockResolvedValueOnce({
        content: [{ type: 'text', text: 'already claimed' }],
        isError: true,
      });
      expect(
        await tool.execute('recover', { action: 'recover', runKey: 'broken' }, undefined, undefined, test.execution),
      ).toMatchObject({ isError: true });
      expect(
        await tool.execute(
          'dry',
          { action: 'recover', runKey: 'broken', dryRun: true },
          undefined,
          undefined,
          test.execution,
        ),
      ).not.toMatchObject({ isError: true });
      const options = embeddedFeature.feature.createRecoverTool.mock.calls.at(-1)?.[0] as unknown as {
        ownerSessionId(): string;
      };
      expect(options.ownerSessionId()).toBe('workflow-headless-test');
    } finally {
      embeddedFeature.registry.listRuns.mockResolvedValue([]);
      fs.rmSync(directory, { recursive: true, force: true });
      await test.close();
    }
  });

  it('resolves discovery against each invocation cwd, including a worktree sharing its workspace', async () => {
    const test = await fixture();
    try {
      const list = test.tools.find(({ name }) => name === 'list_workflows');
      if (!list) throw new Error('Missing list_workflows tool');
      const workspace = { ...test.execution, cwd: '/tmp/workspace', repoRoot: '/tmp/workspace' };
      const worktree = { ...workspace, cwd: '/tmp/worktree' };
      const execute = vi.mocked(listWorkflows);
      await list.execute('workspace', {}, undefined, undefined, workspace);
      expect(execute).toHaveBeenLastCalledWith(expect.anything(), workspace.cwd, expect.anything());
      await list.execute(
        'worktree',
        { directory: 'automations', filter: 'blog', page: 2 },
        undefined,
        undefined,
        worktree,
      );
      expect(execute).toHaveBeenLastCalledWith(
        expect.anything(),
        resolve(worktree.cwd, 'automations'),
        expect.objectContaining({ filter: 'blog', page: 2 }),
      );
      await list.execute('absolute', { directory: workspace.cwd }, undefined, undefined, worktree);
      expect(execute).toHaveBeenLastCalledWith(expect.anything(), workspace.cwd, expect.anything());
      await list.execute('worktree-again', {}, undefined, undefined, worktree);
      expect(execute).toHaveBeenLastCalledWith(expect.anything(), worktree.cwd, expect.anything());
      await list.execute('workspace-again', {}, undefined, undefined, workspace);
      expect(execute).toHaveBeenLastCalledWith(expect.anything(), workspace.cwd, expect.anything());
    } finally {
      await test.close?.();
    }
  });
  it('registers all namespaces and withdraws only the five replaced direct tools while code mode is bound', async () => {
    const test = await fixture({ codemode: true, modes: ['workflow'] });
    try {
      expect(test.namespaces.map(({ name }) => name).sort()).toEqual(['dynamicWorkflow', 'workflow', 'workflowAdmin']);
      const admin = test.namespaces.find(({ name }) => name === 'workflowAdmin');
      expect(admin?.when).toBeUndefined();
      expect(admin).toMatchObject({ access: { caller: 'main' }, guide: 'codemode-how-to-workflow-admin' });
      expect(test.registerToolRestriction).toHaveBeenCalledExactlyOnceWith({
        excludedTools: ['list_workflows', 'workflow_requirements', 'launch_workflow', 'workflow_run', 'workflow_tools'],
      });
      const namespace = test.namespaces.find(({ name }) => name === 'workflow')!;
      const cleanup: (() => void | Promise<void>)[] = [];
      const members = namespace.bind({
        sessionId: test.execution.sessionId,
        signal: new AbortController().signal,
        onDispose: (dispose) => {
          cleanup.push(dispose);
        },
      }) as { status(input: unknown): Promise<unknown> };
      expect(await members.status({ runKey: 'run-1' })).toEqual({ runKey: 'run-1', workspace: '/tmp' });
      expect(test.host.changeSelection).not.toHaveBeenCalled();
      for (const dispose of cleanup) await dispose();
    } finally {
      await test.close();
    }
    expect(test.namespaceDispose).toHaveBeenCalledTimes(3);
    expect(test.registration.dispose).toHaveBeenCalled();
  });
  it('adds workflow tools without restricting other packages', async () => {
    const test = await fixture();
    try {
      expect(test.registerToolRestriction).not.toHaveBeenCalled();
      expect(test.tools.map(({ name }) => name).sort()).toEqual([
        'launch_workflow',
        'list_workflows',
        'workflow_requirements',
        'workflow_run',
        'workflow_tools',
      ]);
      for (const tool of test.tools) expect(tool.when?.state).toBeUndefined();
      expect(test.tools.find(({ name }) => name === 'launch_workflow')?.mainAgentOnly).toBe(true);
      expect(test.tools.find(({ name }) => name === 'workflow_run')?.mainAgentOnly).toBe(true);
      expect(test.registerToolRestriction).not.toHaveBeenCalled();
    } finally {
      await test.close?.();
    }
  });
  it('executes mode, resource, workflow, run-control, command, and shutdown boundaries', async () => {
    const test = await fixture();
    const activity = test.activities[0];
    const list = test.tools.find(({ name }) => name === 'list_workflows');
    const launch = test.tools.find(({ name }) => name === 'launch_workflow');
    const run = test.tools.find(({ name }) => name === 'workflow_run');
    const command = test.commands[0];
    const shutdown = test.hooks.find(({ event }) => event === 'session_shutdown') as
      | PoHeadlessHook<'session_shutdown'>
      | undefined;
    if (!activity || !list || !launch || !run || !command || !shutdown)
      throw new Error('Workflow headless registrations were not created');
    expect(list.promptGuidelines?.join(' ')).toContain('not to find an existing run');
    const launchGuidelines = launch.promptGuidelines?.join(' ') ?? '';
    expect(launch.description).toContain('in-process Pi');
    expect(launch.description).toContain('command: "pi"');
    expect(launchGuidelines).toContain('inProcess: true');
    expect(launchGuidelines).toContain('runner: "codex" does not imply command: "pi"');
    expect(launchGuidelines).toContain('each step uses its first command');
    expect(launchGuidelines).toContain(
      'Only use an external CLI when the user requests it or no in-process option exists',
    );
    expect(launchGuidelines).toContain('not when it finishes');
    expect(run.promptGuidelines?.join(' ')).toContain('Do not automatically search CLI commands or filesystem logs');
    expect(run.parameters).toMatchObject({ type: 'object' });

    for (const resource of test.resources
      .filter(({ kind }) => kind === 'skill')
      .filter(({ name }) => !name.startsWith('help-how-to-workflow')))
      expect(await resource.read(test.execution)).toContain('workflow');
    // The owner brief is live state that only a workflow session reads; an ordinary session adds nothing.
    const brief = test.resources.find(({ name }) => name === 'workflow-session');
    expect(brief?.kind).toBe('context');
    expect(await brief?.read(test.execution)).toBe('');
    const recovery = test.resources.find(({ name }) => name === 'codemode-how-to-workflow');
    if (!recovery) throw new Error('Workflow recovery resource was not registered');
    expect(await recovery.read(test.execution)).toContain('recovery');
    const listed = await list.execute('list', {}, undefined, undefined, test.execution);
    expect(listed.details).toEqual({ workflows: [{ name: 'workflow-one' }] });
    expect(await launch.execute('launch', {}, undefined, undefined, test.execution)).toMatchObject({
      content: [{ type: 'text', text: expect.stringContaining('workflowPath') }],
      isError: true,
    });
    await launch.execute('launch', { workflowPath: 'automations/build.yml' }, undefined, undefined, {
      ...test.execution,
      cwd: '/external/worktree/subdir',
      repoRoot: '/external/worktree',
    });
    expect(embeddedFeature.run).toHaveBeenLastCalledWith(
      expect.objectContaining({ workflowPath: '/external/worktree/subdir/automations/build.yml' }),
    );
    expect(
      await run.execute('run-status', { action: 'status', runKey: 'run-1' }, undefined, undefined, test.execution),
    ).toEqual({
      content: [{ type: 'text', text: '{\n  "runKey": "run-1",\n  "workspace": "/tmp"\n}' }],
      details: { runKey: 'run-1', workspace: '/tmp' },
    });
    expect(
      await run.execute(
        'run-pause-no-control',
        { action: 'pause', runKey: 'run-1' },
        undefined,
        undefined,
        test.execution,
      ),
    ).toMatchObject({ isError: true, details: { error: expect.stringContaining('expectedRunId') } });

    for (const runKey of ['foreign', 'unstamped', 'missing']) {
      expect(
        await run.execute('missing', { action: 'status', runKey }, undefined, undefined, test.execution),
      ).toMatchObject({
        isError: true,
        details: { error: expect.stringContaining('lookup failure, not evidence that the workflow failed') },
      });
    }
    const stopActivity = await activity.start(test.execution);
    expect(embeddedFeature.control.start).toHaveBeenCalledOnce();
    await expect(
      run.execute('run-missing-id', { action: 'pause', runKey: 'run-1' }, undefined, undefined, test.execution),
    ).resolves.toMatchObject({
      details: { error: expect.stringContaining('expectedRunId') },
    });
    await run.execute(
      'run-pause',
      { action: 'pause', runKey: 'run-1', expectedRunId: 'expected-1', workspace: '/tmp', reason: 'test' },
      undefined,
      undefined,
      test.execution,
    );
    await run.execute(
      'run-resume',
      { action: 'resume', runKey: 'run-1', expectedRunId: 'expected-1', workspace: '/tmp' },
      undefined,
      undefined,
      test.execution,
    );
    await run.execute(
      'run-stop',
      { action: 'stop', runKey: 'run-1', expectedRunId: 'expected-1', workspace: '/tmp', reason: 'test' },
      undefined,
      undefined,
      test.execution,
    );
    expect(embeddedFeature.control.pause).toHaveBeenCalledWith('run-1', 'expected-1', '/tmp', 'test');
    expect(embeddedFeature.control.resume).toHaveBeenCalledWith('run-1', 'expected-1', '/tmp');
    expect(embeddedFeature.control.stop).toHaveBeenCalledWith('run-1', 'expected-1', '/tmp', 'test');

    await command.execute('', test.execution);
    expect(test.execution.client.notify).toHaveBeenCalledWith({
      body: 'Usage: /workflow-launch <workflow> [key=value …] [prompt]',
      level: 'error',
    });
    await command.execute('build runner=local environment=prod Deploy now', test.execution);
    expect(embeddedFeature.run).toHaveBeenLastCalledWith({
      workflowPath: '/tmp/build.workflow.yml',
      runner: 'local',
      inputs: { environment: 'prod' },
      prompt: 'Deploy now',
      env: { PO_SESSION_ID: test.execution.sessionId, PO_WORKFLOW_LAUNCH_ID: expect.any(String) },
      helpActive: expect.any(Function),
      authorizeRegistration: undefined,
      onRegistered: expect.any(Function),
      onConfigChanged: expect.any(Function),
    });
    expect(test.execution.client.notify).toHaveBeenLastCalledWith({ body: 'workflow launched', level: 'info' });

    await shutdown.handle({}, test.execution);
    expect(embeddedFeature.control.dispose).toHaveBeenCalledOnce();
    await stopActivity();
    await test.close?.();
    expect(test.registration.dispose).toHaveBeenCalled();
  });

  it('reads Help mode live for a launched run and reports it off once the session closes', async () => {
    const modes = ['help'];
    const test = await fixture({ modes });
    const launch = test.tools.find(({ name }) => name === 'launch_workflow')!;
    embeddedFeature.run.mockImplementationOnce(async () => ({ exitCode: 0, output: 'workflow launched' }));
    await launch.execute('launch', { workflowPath: '/tmp/build.workflow.yml' }, undefined, undefined, test.execution);
    const helpActive = (embeddedFeature.run.mock.lastCall![0] as { helpActive: () => boolean }).helpActive;
    expect(helpActive()).toBe(true);
    modes.splice(0);
    expect(helpActive()).toBe(false);
    modes.push('help');
    expect(helpActive()).toBe(true);
    await test.close?.();
    expect(helpActive()).toBe(false);
  });

  it('resolves a browser launch and makes both launch paths visible to session status', async () => {
    const test = await fixture();
    try {
      const command = test.commands[0]!;
      const launch = test.tools.find(({ name }) => name === 'launch_workflow')!;
      const status = test.tools.find(({ name }) => name === 'workflow_run')!;
      embeddedFeature.run.mockImplementationOnce(async (parameters) => {
        workflowWatcher.records.push({
          piSessionId: parameters?.env?.PO_SESSION_ID,
          view: { runKey: 'browser-run', workspace: '/tmp' },
        });
        return { exitCode: 0, output: 'workflow launched' };
      });
      const line = workflowLaunchLine({
        workflow: 'Blog Writing',
        inputs: { brief: 'a good post' },
        assignments: { writer: 'stable-writer' },
        prompt: 'Draft it',
      });
      await command.execute(line.slice('/workflow-launch '.length), test.execution);
      expect(embeddedFeature.run).toHaveBeenLastCalledWith({
        workflowPath: '/tmp/blog.workflow.yml',
        inputs: { brief: 'a good post' },
        assignments: { writer: 'stable-writer' },
        prompt: 'Draft it',
        env: { PO_SESSION_ID: test.execution.sessionId, PO_WORKFLOW_LAUNCH_ID: expect.any(String) },
        helpActive: expect.any(Function),
        authorizeRegistration: undefined,
        onRegistered: expect.any(Function),
        onConfigChanged: expect.any(Function),
      });
      expect(
        await status.execute(
          'status',
          { action: 'status', runKey: 'browser-run' },
          undefined,
          undefined,
          test.execution,
        ),
      ).toMatchObject({ details: { runKey: 'browser-run', workspace: '/tmp' } });

      embeddedFeature.run.mockImplementationOnce(async (parameters) => {
        workflowWatcher.records.push({
          piSessionId: parameters?.env?.PO_SESSION_ID,
          view: { runKey: 'tool-run', workspace: '/tmp' },
        });
        return { exitCode: 0, output: 'workflow launched' };
      });
      await launch.execute(
        'launch',
        { workflowPath: '/tmp/build.workflow.yml', env: { CUSTOM: 'kept', PO_SESSION_ID: 'foreign' } },
        undefined,
        undefined,
        test.execution,
      );
      expect(embeddedFeature.run).toHaveBeenLastCalledWith({
        workflowPath: '/tmp/build.workflow.yml',
        env: {
          CUSTOM: 'kept',
          PO_SESSION_ID: test.execution.sessionId,
          PO_WORKFLOW_LAUNCH_ID: expect.any(String),
        },
        // The launch tool acts for this session, so its live Help check reaches the engine.
        helpActive: expect.any(Function),
        onRegistered: expect.any(Function),
        onConfigChanged: expect.any(Function),
      });
      expect(
        await status.execute('status', { action: 'status', runKey: 'tool-run' }, undefined, undefined, test.execution),
      ).toMatchObject({ details: { runKey: 'tool-run', workspace: '/tmp' } });
    } finally {
      await test.close?.();
    }
  });

  it.each([undefined, 'released', 'host_shutdown'] as const)(
    'acknowledges a launch and closes it with reason %s',
    async (closeReason) => {
      const stoppedBefore = embeddedFeature.registry.requestStop.mock.calls.length;
      const preservedBefore = embeddedFeature.registry.markResumable.mock.calls.length;
      const test = await fixture({ closeReason });
      try {
        const launch = test.tools.find(({ name }) => name === 'launch_workflow')!;
        embeddedFeature.run.mockImplementationOnce((parameters) => {
          parameters?.onRegistered?.({
            runKey: 'long-run',
            runId: 'long-id',
            workspace: '/tmp',
            runDir: '/tmp/no-such-run-dir',
            displayName: 'build-long',
          });
          return new Promise((resolve) => embeddedFeature.pendingRuns.push(() => resolve({ exitCode: 0, output: '' })));
        });
        const result = await launch.execute(
          'launch',
          { workflowPath: '/tmp/build.workflow.yml' },
          undefined,
          undefined,
          test.execution,
        );
        expect(result.content).toEqual([{ type: 'text', text: expect.stringContaining('Run key: long-run') }]);
        expect(telemetry.recordEvent).not.toHaveBeenCalledWith('po_workflow.run_started', expect.anything());
        if (closeReason === 'host_shutdown') {
          await test.hooks.find(({ event }) => event === 'session_shutdown')!.handle({} as never, test.execution);
          expect(embeddedFeature.registry.markResumable).toHaveBeenCalledTimes(preservedBefore + 1);
        }
      } finally {
        await test.close?.();
      }
      if (closeReason === undefined) {
        expect(embeddedFeature.registry.requestStop).toHaveBeenCalledWith(
          '/tmp',
          'long-run',
          'The session that runs this workflow closed.',
          'long-id',
        );
        expect(embeddedFeature.registry.markResumable).toHaveBeenCalledTimes(preservedBefore);
      } else {
        expect(embeddedFeature.registry.requestStop).toHaveBeenCalledTimes(stoppedBefore);
        expect(embeddedFeature.registry.markResumable).toHaveBeenCalledWith(
          expect.objectContaining({ runId: 'long-id' }),
          closeReason,
        );
      }
    },
  );

  it('keeps the engine log in the run directory and reports its errors and a late failure', async () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'server-run-'));
    const test = await fixture();
    try {
      const launch = test.tools.find(({ name }) => name === 'launch_workflow')!;
      let fail: () => void = () => undefined;
      embeddedFeature.run.mockImplementationOnce((parameters) => {
        const logger = embeddedFeature.runLoggers.at(-1)!;
        logger.error('\u001b[31merror\u001b[0m step "Build" failed: No configured model matched p/unknown.');
        parameters?.onRegistered?.({
          runKey: 'logged-run',
          runId: 'logged-id',
          workspace: '/tmp',
          runDir,
          displayName: 'logged-run',
        });
        return new Promise((resolve) => {
          fail = () => resolve({ exitCode: 1, output: 'step "Build" failed' });
        });
      });

      await launch.execute('launch', { workflowPath: '/tmp/build.workflow.yml' }, undefined, undefined, test.execution);
      fail();

      await vi.waitFor(() =>
        expect(test.execution.client.notify).toHaveBeenCalledWith({
          body: expect.stringContaining('Workflow launch failed after it was reported started.'),
          level: 'warning',
        }),
      );
      expect(fs.readFileSync(path.join(runDir, 'engine.log'), 'utf8')).toBe(
        'error step "Build" failed: No configured model matched p/unknown.\n',
      );
      expect(telemetry.recordError).toHaveBeenCalledWith(
        'po_workflow.engine_error',
        new Error('error step "Build" failed: No configured model matched p/unknown.'),
        {},
      );
      expect(telemetry.recordError).not.toHaveBeenCalledWith(
        'po_workflow.run_failed',
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
    } finally {
      await test.close?.();
      fs.rmSync(runDir, { recursive: true, force: true });
    }
  });

  it('refuses a workflow outside the session repository, whoever asks', async () => {
    const test = await fixture();
    try {
      const launch = test.tools.find(({ name }) => name === 'launch_workflow')!;
      const calls = embeddedFeature.run.mock.calls.length;
      const refused = await launch.execute(
        'launch',
        { workflowPath: '/etc/elsewhere.workflow.yml' },
        undefined,
        undefined,
        test.execution,
      );
      const handler = test.apis
        .find(({ basePath }) => basePath === 'workflow')!
        .start({
          scope: 'session',
          sessionId: 'workflow-headless-test',
          homeDirectory: '/tmp/po-workflow-fixture-home',
        } as PoApiContext);
      const viaApi = await handler.fetch(
        new Request('http://po.local/launch', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          // A ..-prefixed entry stays inside the repository and reaches input validation.
          body: JSON.stringify({ workflowPath: '/tmp/..blog.workflow.yml' }),
        }),
      );

      expect(refused).toMatchObject({
        isError: true,
        content: [{ text: expect.stringContaining('outside this session') }],
      });
      expect(await viaApi.json()).toEqual({
        text: expect.stringContaining('Missing required input: brief'),
        isError: true,
      });
      expect(embeddedFeature.run).toHaveBeenCalledTimes(calls);
    } finally {
      await test.close?.();
    }
  });

  it('hands a dispatcher launch to its root session, which runs and keeps it', async () => {
    const requestApi = vi.fn(async (_mount: unknown, _basePath: string, _request: Request) =>
      Response.json({ text: 'Started build.\nRun key: root-run' }),
    );
    const test = await fixture({
      environment: { PI_SUBAGENT_CHILD_AGENT: 'agiflow-dispatcher', PI_SUBAGENT_PARENT_SESSION: 'root-session' },
      requestApi,
    });
    try {
      const launch = test.tools.find(({ name }) => name === 'launch_workflow')!;
      const calls = embeddedFeature.run.mock.calls.length;
      const result = await launch.execute(
        'launch',
        { workflowPath: '/tmp/build.workflow.yml', runner: 'pi-codex' },
        undefined,
        undefined,
        test.execution,
      );

      expect(result.content).toEqual([{ type: 'text', text: 'Started build.\nRun key: root-run' }]);
      expect(result.isError).toBeUndefined();
      expect(embeddedFeature.run).toHaveBeenCalledTimes(calls);
      const [mount, basePath, request] = requestApi.mock.calls[0]!;
      expect(mount).toEqual({ scope: 'session', sessionId: 'root-session' });
      expect(basePath).toBe('workflow');
      expect(request.method).toBe('POST');
      expect(new URL(request.url).pathname).toBe('/launch');
      expect(await request.json()).toEqual({ workflowPath: '/tmp/build.workflow.yml', runner: 'pi-codex' });
      // A dispatcher never works a run itself, as a CLI dispatcher child cannot.
      expect(test.registerToolRestriction).toHaveBeenCalledWith(
        expect.objectContaining({ excludedTools: ['workflow_run', 'workflow_tools'] }),
      );

      requestApi.mockResolvedValueOnce(Response.json({ error: 'Session not found.' }, { status: 404 }));
      expect(
        await launch.execute(
          'launch',
          { workflowPath: '/tmp/build.workflow.yml' },
          undefined,
          undefined,
          test.execution,
        ),
      ).toMatchObject({
        isError: true,
        content: [
          { type: 'text', text: 'Error: session root-session did not launch the workflow (Session not found.).' },
        ],
      });
    } finally {
      await test.close?.();
    }
  });

  it('runs a launch another session hands it through its own API mount', async () => {
    const test = await fixture();
    try {
      workflowWatcher.records = [
        {
          piSessionId: 'workflow-headless-test',
          view: {
            runKey: 'handed-run',
            workspace: '/tmp',
            stage: 'running',
            startedAt: new Date().toISOString(),
            jobs: [],
          },
        },
      ];
      test.backgroundUpdate.mockClear();
      embeddedFeature.run.mockImplementationOnce((parameters) => {
        parameters?.onRegistered?.({
          runKey: 'handed-run',
          runId: 'handed-id',
          workspace: '/tmp',
          runDir: '/tmp/no-such-run-dir',
          displayName: 'build-handed',
        });
        return new Promise((resolve) => embeddedFeature.pendingRuns.push(() => resolve({ exitCode: 0, output: '' })));
      });
      const api = test.apis.find(({ basePath }) => basePath === 'workflow')!;
      const handler = api.start({
        scope: 'session',
        sessionId: 'workflow-headless-test',
        homeDirectory: '/tmp/po-workflow-fixture-home',
      } as PoApiContext);
      const response = await handler.fetch(
        new Request('http://po.local/launch', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ workflowPath: '/tmp/build.workflow.yml' }),
        }),
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ text: expect.stringContaining('Run key: handed-run') });
      await vi.waitFor(() =>
        expect(test.backgroundProvider()?.listActiveWork()).toEqual([
          { id: '/tmp/handed-run', sessionId: 'workflow-headless-test' },
        ]),
      );
      expect(test.backgroundUpdate).toHaveBeenCalled();
      expect(embeddedFeature.run).toHaveBeenLastCalledWith(
        expect.objectContaining({
          env: expect.objectContaining({ PO_SESSION_ID: 'workflow-headless-test' }),
        }),
      );
    } finally {
      await test.close?.();
    }
  });

  it('rejects invalid manual launches and preserves engine errors', async () => {
    const test = await fixture();
    try {
      const command = test.commands[0]!;
      const launch = test.tools.find(({ name }) => name === 'launch_workflow')!;
      const calls = embeddedFeature.run.mock.calls.length;
      for (const name of ['missing', 'broken', 'Blog Writing']) {
        await command.execute(name, test.execution);
        expect(test.execution.client.notify).toHaveBeenLastCalledWith(expect.objectContaining({ level: 'error' }));
      }
      // A refusal names the workflow and says nothing ran, since the findings only name a job and a step.
      expect(test.execution.client.notify).toHaveBeenCalledWith({
        body: 'Workflow "broken" was not launched: it needs fixing.\nInvalid workflow',
        level: 'error',
      });
      expect(
        await launch.execute(
          'launch',
          { workflowPath: '/tmp/broken.workflow.yml' },
          undefined,
          undefined,
          test.execution,
        ),
      ).toMatchObject({
        content: [
          {
            type: 'text',
            text: 'Error: Workflow "broken.workflow.yml" was not launched: it needs fixing.\nInvalid workflow',
          },
        ],
        isError: true,
      });
      expect(embeddedFeature.run).toHaveBeenCalledTimes(calls);
      embeddedFeature.run.mockResolvedValueOnce({ exitCode: 1, output: 'engine failed' });
      expect(
        await launch.execute(
          'launch',
          { workflowPath: '/tmp/build.workflow.yml' },
          undefined,
          undefined,
          test.execution,
        ),
      ).toMatchObject({ isError: true });
      embeddedFeature.run.mockResolvedValueOnce({ exitCode: 1, output: '\u001b[31mengine failed\u001b[0m' });
      await command.execute('build', test.execution);
      expect(test.execution.client.notify).toHaveBeenLastCalledWith({
        body: expect.stringContaining('Workflow failed (exit code 1):\n\nengine failed'),
        level: 'error',
      });
    } finally {
      await test.close?.();
    }
  });

  it('republishes run state on job and step transitions, which only the progress log records', async () => {
    const test = await fixture();
    try {
      const activity = test.activities[0]!;
      const stop = await activity.start(test.execution);
      for (const transition of ['step', 'job'] as const) {
        const calls = test.backgroundUpdate.mock.calls.length;
        embeddedFeature.emit(transition);
        await vi.waitFor(() => expect(test.backgroundUpdate.mock.calls.length).toBeGreaterThan(calls));
      }
      await stop();
    } finally {
      await test.close?.();
    }
  });

  it('keeps monitor cleanup when its refresh coalesces into a launcher publication', async () => {
    const test = await fixture();
    try {
      workflowWatcher.records = [];
      await test.activities[0]!.start(test.execution);
      const disposalCount = embeddedFeature.control.dispose.mock.calls.length;
      test.backgroundUpdate.mockClear();
      await test.commands[0]!.execute('build', test.execution);
      embeddedFeature.emit('runFinished');
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(embeddedFeature.control.dispose).toHaveBeenCalledTimes(disposalCount);
      expect(test.backgroundUpdate).toHaveBeenCalledOnce();
    } finally {
      await test.close?.();
    }
  });

  it('reports only active owned workflow runs as background work', async () => {
    const test = await fixture();
    const startedAt = new Date().toISOString();
    workflowWatcher.records = [
      {
        piSessionId: 'workflow-headless-test',
        view: { runKey: 'owned', workspace: '/repo', stage: 'running', startedAt, jobs: [] },
      },
      { piSessionId: 'other', view: { runKey: 'foreign', workspace: '/repo', stage: 'running', startedAt, jobs: [] } },
      { view: { runKey: 'unstamped', workspace: '/repo', stage: 'running', startedAt, jobs: [] } },
      {
        piSessionId: 'workflow-headless-test',
        view: { runKey: 'stale', workspace: '/repo', stage: 'running', startedAt, stale: true, jobs: [] },
      },
      {
        piSessionId: 'workflow-headless-test',
        view: {
          runKey: 'done',
          workspace: '/repo',
          stage: 'completed',
          startedAt: '2020-01-01T00:00:00.000Z',
          finishedAt: startedAt,
          jobs: [],
        },
      },
    ];
    const activity = test.activities[0];
    if (!activity) throw new Error('Workflow activity was not registered');

    const stop = await activity.start(test.execution);
    expect(test.backgroundProvider()?.provider).toBe('workflow-mcp');
    expect(test.backgroundProvider()?.listActiveWork()).toEqual([
      { id: '/repo/owned', sessionId: 'workflow-headless-test' },
    ]);

    const disposalCount = embeddedFeature.control.dispose.mock.calls.length;
    await stop();
    await vi.waitFor(() => expect(test.backgroundProvider()?.listActiveWork()).toHaveLength(1));
    expect(embeddedFeature.control.dispose).toHaveBeenCalledTimes(disposalCount);

    workflowWatcher.records = [];
    embeddedFeature.emit('runFinished');
    await vi.waitFor(() => expect(test.backgroundProvider()?.listActiveWork()).toEqual([]));
    expect(test.backgroundUpdate).toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(embeddedFeature.control.dispose).toHaveBeenCalledTimes(disposalCount);

    await test.close?.();
    expect(test.backgroundDispose).toHaveBeenCalled();
  });

  it('cleans up a failed workflow monitor before retrying', async () => {
    const test = await fixture();
    const activity = test.activities[0];
    if (!activity) throw new Error('Workflow activity was not registered');
    const initialStop = await activity.start(test.execution);
    await initialStop();
    await test.hooks.find(({ event }) => event === 'session_shutdown')!.handle({} as never, test.execution);
    expect(embeddedFeature.control.dispose).toHaveBeenCalled();
    const disposalCount = embeddedFeature.control.dispose.mock.calls.length;
    embeddedFeature.control.start.mockRejectedValueOnce(new Error('monitor failed'));

    await expect(activity.start(test.execution)).rejects.toThrow('monitor failed');
    expect(embeddedFeature.control.dispose).toHaveBeenCalledTimes(disposalCount + 1);

    embeddedFeature.control.start.mockResolvedValueOnce(undefined);
    const stop = await activity.start(test.execution);
    await stop();
    await test.close?.();
  });

  it('keeps its monitor across activity cleanup and restarts', async () => {
    const test = await fixture();
    try {
      const activity = test.activities[0]!;
      const stop = await activity.start(test.execution);
      const disposalCount = embeddedFeature.control.dispose.mock.calls.length;
      await stop();
      await activity.start(test.execution);
      expect(embeddedFeature.control.dispose).toHaveBeenCalledTimes(disposalCount);
    } finally {
      await test.close();
    }
  });
});

/** A contract key and the value a fixture binds for it. */
type Binding = readonly [Parameters<PoServerScope['bind']>[0], unknown];

/**
 * Installs the generated plugin in a session scope below a host scope, as a hub-less host opens them.
 * Host-scoped contracts bind on the host; the session serves the fixture's files and shell as its platform.
 */
async function mountPlugin(
  serverHost: PoServerHostService,
  env: unknown,
  hostBindings: readonly Binding[],
  sessionBindings: readonly Binding[],
  telemetry?: Parameters<PoServerScope['serve']>[0]['platform']['telemetry'],
) {
  const hostScope = await PoServerScope.open('host');
  for (const [contract, value] of hostBindings) await hostScope.bind(contract, value);
  const scope = await PoServerScope.open('session', hostScope);
  await scope.serve({
    host: serverHost,
    platform: {
      ...createNodePlatform({
        homeDirectory: serverHost.context.homeDirectory,
        temporaryDirectory: serverHost.context.homeDirectory,
      }),
      homeDirectory: serverHost.context.homeDirectory,
      env: () => env,
      packageResource: nodePackageResource,
      telemetry,
    } as unknown as Parameters<PoServerScope['serve']>[0]['platform'],
  });
  for (const [contract, value] of sessionBindings) await scope.bind(contract, value);
  const notices: string[] = [];
  const installed = await scope.install([workflowServerPlugin], { onNotice: (message) => notices.push(message) });
  if (!installed.includes(workflowServerPlugin.name))
    throw new Error(notices.join('\n') || 'Workflow did not install.');
  return {
    scope,
    close: async () => {
      await scope.dispose();
      await hostScope.dispose();
    },
  };
}

describe('server recovery lifecycle', () => {
  const runtime = createTestWorkflowRuntime({
    cwd: '/tmp',
    homeDirectory: '/tmp',
    temporaryDirectory: '/tmp',
    baseEnvironment: {},
  });
  it.each([undefined, 'released', 'host_shutdown'] as const)(
    'gates late recovery registration after closing with reason %s',
    async (reason) => {
      let registered = false;
      let finish!: (result: { content: { type: 'text'; text: string }[]; isError?: boolean }) => void;
      const execution = new Promise<{ content: { type: 'text'; text: string }[]; isError?: boolean }>((resolve) => {
        finish = resolve;
      });
      const registry = {
        readRunByKey: vi.fn(async () =>
          registered
            ? {
                workspace: '/tmp',
                runKey: 'broken',
                runId: 'replay-id',
                displayName: 'Broken',
                env: { PO_SESSION_ID: 'hosting' },
              }
            : undefined,
        ),
        requestStop: vi.fn(async () => undefined),
        markResumable: vi.fn(async () => undefined),
      };
      const execute = vi.fn(() => execution);
      const interrupt = vi.fn();
      const createRecoverTool = vi.fn((options: Parameters<ServerLaunchDependencies['createRecoverTool']>[0]) => {
        options.onRunner?.({ interrupt } as unknown as Parameters<NonNullable<typeof options.onRunner>>[0]);
        return { execute };
      });
      const notify = vi.fn();
      const launcher = createServerLauncher({
        runtime,
        feature: { registry },
        createRecoverTool,
        sessionId: 'hosting',
        closeReason: () => reason,
        environment: { PO_SESSION_ID: 'root' },
        notify,
        launchAckPollMs: 1,
        launchAckTimeoutMs: 2,
        stopTimeoutMs: 1,
      } as unknown as ServerLaunchDependencies);
      const result = await launcher.recover({ workspace: '/tmp', runKey: 'broken' }, {});
      expect(JSON.stringify(result)).toContain('not running yet');
      expect(createRecoverTool.mock.calls[0]![0].ownerSessionId?.()).toBe('hosting');
      expect(execute).toHaveBeenCalledWith({ workspace: '/tmp', runKey: 'broken' });
      await launcher.dispose();
      registered = true;
      if (reason === undefined) {
        await vi.waitFor(() =>
          expect(registry.requestStop).toHaveBeenCalledWith('/tmp', 'broken', expect.any(String), 'replay-id'),
        );
        expect(registry.markResumable).not.toHaveBeenCalled();
        expect(interrupt).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(interrupt).toHaveBeenCalledWith('SIGTERM'));
        expect(registry.markResumable).toHaveBeenCalledWith(expect.objectContaining({ runId: 'replay-id' }), reason);
        expect(registry.markResumable.mock.invocationCallOrder[0]).toBeLessThan(interrupt.mock.invocationCallOrder[0]!);
        expect(registry.requestStop).not.toHaveBeenCalled();
      }
      finish({ content: [{ type: 'text', text: 'late failure' }], isError: true });
      await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining('late failure'), 'warning'));
      expect(await launcher.recover({ workspace: '/tmp', runKey: 'broken' }, {})).toMatchObject({ isError: true });
    },
  );

  it('acknowledges registration and does not stop a foreign recovery owner', async () => {
    let finish!: (result: { content: { type: 'text'; text: string }[] }) => void;
    const execution = new Promise<{ content: { type: 'text'; text: string }[] }>((resolve) => {
      finish = resolve;
    });
    let owner = 'hosting';
    const registry = {
      readRunByKey: vi.fn(async () => ({
        workspace: '/tmp',
        runKey: 'broken',
        runId: 'replay-id',
        displayName: 'Broken',
        env: { PO_SESSION_ID: owner },
      })),
      requestStop: vi.fn(async () => undefined),
    };
    const launcher = createServerLauncher({
      runtime,
      feature: { registry },
      createRecoverTool: () => ({ execute: () => execution }),
      sessionId: 'hosting',
      environment: {},
      notify: vi.fn(),
      launchAckPollMs: 1,
      launchAckTimeoutMs: 2,
      stopTimeoutMs: 1,
    } as unknown as ServerLaunchDependencies);
    expect(JSON.stringify(await launcher.recover({ workspace: '/tmp', runKey: 'broken' }, {}))).toContain(
      'Run key: broken',
    );
    owner = 'foreign';
    await launcher.dispose();
    expect(registry.requestStop).not.toHaveBeenCalled();
    finish({ content: [{ type: 'text', text: 'done' }] });
  });
});

describe('workflow sessions', () => {
  const owned = (sessionId: string, stage: string, extra: Record<string, unknown> = {}) => ({
    piSessionId: sessionId,
    launcherSessionId: 'workflow-headless-test',
    view: {
      runKey: `${sessionId}-run`,
      workspace: '/tmp',
      stage,
      displayName: 'build',
      startedAt: new Date().toISOString(),
      jobs: [],
      ownerSessionId: sessionId,
      launcherSessionId: 'workflow-headless-test',
      ...extra,
    },
  });

  function sessionService() {
    return {
      create: vi.fn(async () => ({ sessionId: 'workflow-child', cwd: '/tmp' })),
      close: vi.fn(async () => undefined),
      prompt: vi.fn(async () => ({ settled: Promise.resolve() })),
      isLive: vi.fn(() => true),
      release: vi.fn(async () => undefined),
    };
  }

  function communication() {
    const listeners = new Map<string, (source: string, payload: unknown) => void>();
    return {
      listeners,
      endpoint: {
        sessionId: 'workflow-headless-test',
        publish: vi.fn(() => true),
        subscribe: vi.fn((type: string, listener: (source: string, payload: unknown) => void) => {
          listeners.set(type, listener);
          return () => listeners.delete(type);
        }),
        onPeerReady: vi.fn(() => () => undefined),
        close: vi.fn(),
      },
    };
  }

  it('runs a launch without a preset in this session instead of creating one', async () => {
    const service = sessionService();
    const test = await fixture({ sessionService: service as never, requestApi: vi.fn() });
    embeddedFeature.feature.parser.parseWorkflowFile.mockReturnValueOnce({
      jobs: { build: { steps: [] } },
      runConfig: {},
    } as never);
    try {
      const launch = test.tools.find(({ name }) => name === 'launch_workflow')!;
      const result = await launch.execute(
        'launch',
        { workflowPath: '/tmp/build.workflow.yml' },
        undefined,
        undefined,
        test.execution,
      );
      expect(result).not.toMatchObject({ isError: true });
      expect(service.create).not.toHaveBeenCalled();
      expect(embeddedFeature.run).toHaveBeenCalled();
    } finally {
      await test.close();
    }
  });

  it('collects missing inputs in an interactive workflow session without starting the engine', async () => {
    const service = sessionService();
    const requestApi = vi.fn();
    const test = await fixture({
      sessionService: service as never,
      requestApi,
      codemode: true,
      environment: { PRIVATE_TOKEN: 'never-copy' },
    });
    try {
      await test.commands[0]!.execute('"Blog Writing" runner=local Write a post', test.execution);
      expect(service.create).toHaveBeenCalledWith(
        expect.objectContaining({
          parentSessionId: 'workflow-headless-test',
          sessionProvenance: 'workflow-session',
          interaction: 'interactive',
          requireCodeMode: true,
          environment: { PO_WORKFLOW_LAUNCHER_SESSION_ID: 'workflow-headless-test' },
          appendSystemPrompt: expect.stringContaining('Ask the person here for every missing required input'),
        }),
      );
      const created = (service.create.mock.calls as unknown as [Record<string, unknown>][])[0]![0];
      expect(created.environment).toEqual({ PO_WORKFLOW_LAUNCHER_SESSION_ID: 'workflow-headless-test' });
      expect(created.appendSystemPrompt).toContain('"workflowPath":"/tmp/blog.workflow.yml"');
      expect(created.appendSystemPrompt).toContain('"missingInputs":["brief"]');
      expect(created.appendSystemPrompt).toContain('"runner":"local"');
      expect(service.prompt).toHaveBeenCalledWith('workflow-child', 'Write a post', {
        parentSessionId: 'workflow-headless-test',
      });
      expect(requestApi).not.toHaveBeenCalled();
      expect(embeddedFeature.run).not.toHaveBeenCalled();
      expect(test.execution.client.notify).toHaveBeenLastCalledWith(
        expect.objectContaining({ level: 'info', body: expect.stringContaining('no workflow run has started') }),
      );
    } finally {
      await test.close();
    }
  });

  it('rejects invalid choices before preparation and closes a session whose prompt was refused', async () => {
    const service = sessionService();
    const test = await fixture({ sessionService: service as never, requestApi: vi.fn() });
    try {
      await test.commands[0]!.execute('"Blog Writing" command=unknown Write a post', test.execution);
      expect(service.create).not.toHaveBeenCalled();
      service.prompt.mockRejectedValueOnce(new Error('prompt refused'));
      await test.commands[0]!.execute('"Blog Writing" Write a post', test.execution);
      expect(service.close).toHaveBeenCalledWith('workflow-child');
      expect(embeddedFeature.run).not.toHaveBeenCalled();
      expect(test.execution.client.notify).toHaveBeenLastCalledWith(
        expect.objectContaining({ level: 'error', body: expect.stringContaining('prompt refused') }),
      );
    } finally {
      await test.close();
    }
  });

  it('keeps required-input validation and original ownership when a prepared session launches', async () => {
    const service = sessionService();
    const test = await fixture({
      sessionService: service as never,
      requestApi: vi.fn(),
      environment: { PO_WORKFLOW_LAUNCHER_SESSION_ID: 'original-launcher' },
      sessionContext: {
        sessionId: 'workflow-headless-test',
        workspaceId: 'w',
        workspaceRoot: '/tmp',
        checkoutRoot: '/tmp',
        cwd: '/tmp',
        provenance: 'workflow-session',
        parentSessionId: 'original-launcher',
      },
    });
    try {
      const launch = test.tools.find(({ name }) => name === 'launch_workflow')!;
      const missing = await launch.execute(
        'missing',
        { workflowPath: '/tmp/blog.workflow.yml' },
        undefined,
        undefined,
        test.execution,
      );
      expect(missing).toMatchObject({ isError: true });
      expect(embeddedFeature.run).not.toHaveBeenCalled();
      const supplied = await launch.execute(
        'ready',
        {
          workflowPath: '/tmp/blog.workflow.yml',
          inputs: { brief: 'The person supplied this' },
          prompt: 'Write a post',
        },
        undefined,
        undefined,
        test.execution,
      );
      expect(supplied).not.toMatchObject({ isError: true });
      expect(embeddedFeature.run).toHaveBeenLastCalledWith(
        expect.objectContaining({
          env: expect.objectContaining({
            PO_SESSION_ID: 'workflow-headless-test',
            PO_WORKFLOW_LAUNCHER_SESSION_ID: 'original-launcher',
          }),
          inputs: { brief: 'The person supplied this' },
        }),
      );
      expect(service.create).not.toHaveBeenCalled();
    } finally {
      await test.close();
    }
  });

  it('runs a launch in the session that asked for it, which owns the run', async () => {
    const service = sessionService();
    const requestApi = vi.fn();
    const test = await fixture({ sessionService: service as never, requestApi });
    try {
      const launch = test.tools.find(({ name }) => name === 'launch_workflow')!;
      const result = await launch.execute(
        'launch',
        { workflowPath: '/tmp/build.workflow.yml' },
        undefined,
        undefined,
        test.execution,
      );

      expect(result).not.toMatchObject({ isError: true });
      expect(service.create).not.toHaveBeenCalled();
      expect(requestApi).not.toHaveBeenCalled();
      const [input] = embeddedFeature.run.mock.calls.at(-1)! as unknown as [{ env?: Record<string, string> }];
      expect(input.env).toMatchObject({ PO_SESSION_ID: 'workflow-headless-test' });
      expect(input.env).not.toHaveProperty('PO_WORKFLOW_LAUNCHER_SESSION_ID');
    } finally {
      await test.close?.();
    }
  });
  it('creates nothing for a refused launch', async () => {
    const service = sessionService();
    const test = await fixture({ sessionService: service as never, requestApi: vi.fn() });
    try {
      const launch = test.tools.find(({ name }) => name === 'launch_workflow')!;
      const outside = await launch.execute(
        'launch',
        { workflowPath: '/elsewhere/build.workflow.yml' },
        undefined,
        undefined,
        test.execution,
      );
      expect(outside).toMatchObject({ isError: true });
      expect(service.create).not.toHaveBeenCalled();
      expect(embeddedFeature.run).not.toHaveBeenCalled();
    } finally {
      await test.close?.();
    }
  });

  it('refuses to collect inputs past the ceiling before it creates a session', async () => {
    const service = sessionService();
    const test = await fixture({
      sessionService: service as never,
      requestApi: vi.fn(),
      environment: { WORKFLOW_MCP_MAX_CONCURRENT: '1' },
    });
    try {
      workflowWatcher.records = [owned('other-child', 'running')];
      vi.mocked(readWorkflowRuns).mockClear();
      await test.commands[0]!.execute('"Blog Writing" Write a post', test.execution);
      expect(test.execution.client.notify).toHaveBeenLastCalledWith(
        expect.objectContaining({ level: 'error', body: expect.stringContaining('at capacity: 1/1') }),
      );
      expect(service.create).not.toHaveBeenCalled();
      // The capacity check reads only what this session owns or launched.
      expect(vi.mocked(readWorkflowRuns).mock.calls.map(([, options]) => options?.scope)).toContainEqual({
        sessionId: 'workflow-headless-test',
        launched: true,
      });
    } finally {
      await test.close?.();
    }
  });

  const running = (runKey: string, owner?: string, launcher?: string, registryHome?: string) => ({
    ...(owner === undefined ? {} : { piSessionId: owner }),
    ...(launcher === undefined ? {} : { launcherSessionId: launcher }),
    ...(registryHome === undefined ? {} : { registryHome }),
    view: {
      runKey,
      displayName: runKey,
      workspace: '/repo',
      stage: 'running',
      startedAt: new Date().toISOString(),
      jobs: [],
    },
  });

  it('reads history for the session each caller filters on', async () => {
    const test = await fixture({
      sessionService: sessionService() as never,
      requestApi: vi.fn(),
      sessionContext: {
        sessionId: 'workflow-headless-test',
        workspaceId: 'w',
        workspaceRoot: '/tmp',
        checkoutRoot: '/tmp',
        cwd: '/tmp',
        parentSessionId: 'parent',
        provenance: 'workflow-session',
      },
    });
    const reads = vi.mocked(readWorkflowRuns);
    const scopes = () => reads.mock.calls.map(([, options]) => options?.scope);
    try {
      // Startup's observer reads for the host session.
      expect(scopes()).toContainEqual({ sessionId: 'workflow-headless-test', launched: true });

      // The hook and the brief read for the session they run in, which here is not the host's.
      const execution = { ...test.execution, sessionId: 'turn-session' } as PoHeadlessExecutionContext;
      workflowWatcher.records = [
        running('owned', 'turn-session'),
        running('handed', 'turn-child', 'turn-session'),
        running('foreign', 'other'),
        running('unstamped'),
      ];
      reads.mockClear();
      await test.hooks.find(({ event }) => event === 'tool_execution_end')!.handle({} as never, execution);
      expect(scopes()).toEqual([{ sessionId: 'turn-session', launched: true }]);
      // The read ignored the scope, so the publish filter is what dropped the foreign and unstamped runs.
      expect(test.backgroundProvider()?.listActiveWork()).toEqual([
        { id: '/repo/owned', sessionId: 'turn-session' },
        { id: '/repo/handed', sessionId: 'turn-session' },
      ]);

      reads.mockClear();
      const brief = await test.resources.find(({ name }) => name === 'workflow-session')!.read(execution);
      expect(scopes()).toEqual([{ sessionId: 'turn-session', launched: false }]);
      // The brief is the owner's alone: a run the session only launched is not in it.
      expect(brief).toContain('runKey owned');
      expect(brief).not.toContain('runKey handed');
      expect(brief).not.toContain('runKey foreign');
      expect(brief).not.toContain('runKey unstamped');
    } finally {
      await test.close?.();
    }
  });

  it('refreshes staleness only in registries that hold the session’s running runs', async () => {
    const listed: string[] = [];
    const mentions: (string | undefined)[] = [];
    vi.mocked(createEmbeddedWorkflowFeature).mockImplementation(
      (options) =>
        ({
          ...embeddedFeature.feature,
          registry: {
            ...embeddedFeature.registry,
            listRuns: vi.fn(async (_workspace?: string, mentioning?: string) => {
              const home = options!.registry!.authorityId;
              listed.push(home);
              // Settlement and resume sweeps read the session's own registry unscoped on their own timers; only the
              // stale pass reads the delegated run's registry.
              if (home === '/tmp/child-registry') mentions.push(mentioning);
              if (home === '/tmp/other-registry') throw new Error('unrelated registry is unreadable');
              return home === '/tmp/child-registry'
                ? [{ workspace: '/repo', runKey: 'handed', stage: 'running', stale: true, staleReason: 'gone' }]
                : [];
            }),
          },
        }) as never,
    );
    const test = await fixture();
    try {
      workflowWatcher.honorScope = true;
      workflowWatcher.records = [
        running('owned', 'workflow-headless-test'),
        running('handed', 'workflow-child', 'workflow-headless-test', '/tmp/child-registry'),
        running('foreign', 'other', undefined, '/tmp/other-registry'),
      ];
      listed.length = 0;
      mentions.length = 0;
      await test.hooks.find(({ event }) => event === 'tool_execution_end')!.handle({} as never, test.execution);

      // The delegated run's registry got its second check, which found the run stale.
      expect(listed).toContain('/tmp/child-registry');
      // The stale pass asks the store only for runs naming this session.
      expect(new Set(mentions)).toEqual(new Set([test.execution.sessionId]));
      expect(test.backgroundProvider()?.listActiveWork()).toEqual([
        { id: '/repo/owned', sessionId: 'workflow-headless-test' },
      ]);
      // The registry with only another session's runs was never listed, so its failure cost nothing.
      expect(listed).not.toContain('/tmp/other-registry');
    } finally {
      vi.mocked(createEmbeddedWorkflowFeature).mockImplementation(() => embeddedFeature.feature as never);
      await test.close?.();
    }
  });

  it('runs a launch in place inside a workflow session and re-selects workflow mode when it wakes', async () => {
    const service = sessionService();
    const test = await fixture({
      sessionService: service as never,
      requestApi: vi.fn(),
      sessionContext: {
        sessionId: 'workflow-headless-test',
        workspaceId: 'w',
        workspaceRoot: '/tmp',
        checkoutRoot: '/tmp',
        cwd: '/tmp',
        parentSessionId: 'parent',
        provenance: 'workflow-session',
      },
    });
    try {
      expect(test.hooks.some(({ event }) => event === 'session_start')).toBe(false);
      expect(test.execution.selection.state?.['mode']).toEqual([]);

      const launch = test.tools.find(({ name }) => name === 'launch_workflow')!;
      await launch.execute('launch', { workflowPath: '/tmp/build.workflow.yml' }, undefined, undefined, test.execution);
      expect(service.create).not.toHaveBeenCalled();
      expect(embeddedFeature.run).toHaveBeenCalled();

      workflowWatcher.records = [owned('workflow-headless-test', 'error', { failedJob: 'test' })];
      const brief = test.resources.find(({ name }) => name === 'workflow-session')!;
      expect(await brief.read(test.execution)).toContain('owner agent of this workflow session');
    } finally {
      await test.close?.();
    }
  });

  it('releases a workflow session only when every run it owns succeeded and one was launched here', async () => {
    const service = sessionService();
    const channel = communication();
    const test = await fixture({ sessionService: service as never, sessionCommunication: channel.endpoint });
    try {
      expect(channel.endpoint.onPeerReady).toHaveBeenCalled();
      const release = channel.listeners.get('po-workflow.session-release')!;

      workflowWatcher.records = [owned('workflow-child', 'error')];
      release('workflow-child', {});
      await vi.waitFor(() => expect(telemetry.recordEvent).toBeDefined());
      expect(service.release).not.toHaveBeenCalled();

      workflowWatcher.records = [owned('workflow-child', 'completed', { outcome: 'success' })];
      release('workflow-child', {});
      await vi.waitFor(() => expect(service.release).toHaveBeenCalledWith('workflow-child'));
    } finally {
      await test.close?.();
    }
  });

  it('lets the launcher read and stop a handed-off run, but not pause, resume, or recover while its owner is live', async () => {
    const service = sessionService();
    const test = await fixture({ sessionService: service as never });
    try {
      workflowWatcher.records = [owned('workflow-child', 'running')];
      const run = test.tools.find(({ name }) => name === 'workflow_run')!;
      const status = await run.execute(
        'status',
        { action: 'status', runKey: 'workflow-child-run' },
        undefined,
        undefined,
        test.execution,
      );
      expect(JSON.stringify(status)).toContain('workflow-child-run');
      const pause = await run.execute(
        'pause',
        { action: 'pause', runKey: 'workflow-child-run', expectedRunId: 'id' },
        undefined,
        undefined,
        test.execution,
      );
      expect(JSON.stringify(pause)).toContain('belongs to workflow session workflow-child');
      const resume = await run.execute(
        'resume',
        { action: 'resume', runKey: 'workflow-child-run', expectedRunId: 'id' },
        undefined,
        undefined,
        test.execution,
      );
      expect(JSON.stringify(resume)).toContain('belongs to workflow session workflow-child');
      const stop = await run.execute(
        'stop',
        { action: 'stop', runKey: 'workflow-child-run', expectedRunId: 'id', reason: 'user asked' },
        undefined,
        undefined,
        test.execution,
      );
      expect(stop.isError).not.toBe(true);
      expect(embeddedFeature.registry.requestStop).toHaveBeenCalledWith(
        '/tmp',
        'workflow-child-run',
        'user asked',
        'id',
      );

      embeddedFeature.registry.listRuns.mockResolvedValueOnce([
        {
          runKey: 'broken',
          workspace: '/tmp',
          stage: 'error',
          displayName: 'Broken',
          env: { PO_SESSION_ID: 'workflow-child' },
        },
      ]);
      const tools = test.tools.find(({ name }) => name === 'workflow_tools')!;
      const recovered = await tools.execute(
        'recover',
        { action: 'recover', runKey: 'broken' },
        undefined,
        undefined,
        test.execution,
      );
      expect(JSON.stringify(recovered)).toContain('belongs to live workflow session workflow-child');
      expect(embeddedFeature.recover).not.toHaveBeenCalled();
    } finally {
      await test.close?.();
    }
  });
});

describe('server launch receipts', () => {
  type RunInput = Parameters<ReturnType<ServerLaunchDependencies['feature']['createRunService']>['run']>[0];
  const registration = {
    workspace: '/tmp',
    runKey: 'receipt-run',
    runId: 'receipt-generation',
    displayName: 'Receipt',
    runDir: '/tmp/receipt-run',
    workflow: { name: 'Receipt', jobs: {} },
    revision: 'parsed-receipt-revision',
  };

  function receiptLauncher(run: ReturnType<typeof vi.fn>, overrides: Partial<ServerLaunchDependencies> = {}) {
    return createServerLauncher({
      runtime: createTestWorkflowRuntime({
        cwd: '/tmp',
        homeDirectory: '/tmp',
        temporaryDirectory: '/tmp',
        baseEnvironment: {},
      }),
      feature: { createRunService: () => ({ run }), registry: { readRunByKey: vi.fn(), requestStop: vi.fn() } },
      createRecoverTool: () => ({ execute: vi.fn() }),
      sessionId: 'receipt-owner',
      environment: {},
      notify: vi.fn(),
      launchAckPollMs: 1,
      launchAckTimeoutMs: 5,
      stopTimeoutMs: 1,
      ...overrides,
    } as unknown as ServerLaunchDependencies);
  }

  it.each(
    ([undefined, 'released', 'host_shutdown'] as const).flatMap((reason) =>
      (['registered', 'late registration'] as const).map((path) => ({ reason, path })),
    ),
  )('closes $path runs with reason $reason', async ({ reason, path }) => {
    let finish!: (result: { exitCode: number; output: string }) => void;
    let register!: () => void;
    const run = vi.fn((input: RunInput) => {
      register = () => input.onRegistered?.(registration);
      if (path === 'registered') register();
      return new Promise<{ exitCode: number; output: string }>((resolve) => {
        finish = resolve;
      });
    });
    const interrupt = vi.fn();
    const registry = { readRunByKey: vi.fn(), requestStop: vi.fn(), markResumable: vi.fn() };
    const launcher = receiptLauncher(run, {
      closeReason: () => reason,
      feature: {
        createRunService: () => ({ run, interrupt }),
        registry,
      } as unknown as ServerLaunchDependencies['feature'],
    });
    const receipt = launcher.launchRegistered({ workflowPath: '/tmp/build.yml' });
    let refused: Promise<void> | undefined;
    if (path === 'registered') await receipt;
    else {
      // A run that has not registered has no receipt to give: closing the session rejects it.
      refused = expect(receipt).rejects.toThrow('The workflow session is closing.');
      await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    }
    await launcher.dispose();
    await refused;
    if (path === 'late registration') register();
    if (reason === undefined) {
      await vi.waitFor(() => expect(registry.requestStop).toHaveBeenCalledOnce());
      expect(registry.markResumable).not.toHaveBeenCalled();
      expect(interrupt).not.toHaveBeenCalled();
    } else {
      await vi.waitFor(() => expect(interrupt).toHaveBeenCalledWith('SIGTERM'));
      expect(registry.markResumable).toHaveBeenCalledWith(registration, reason);
      expect(registry.markResumable.mock.invocationCallOrder[0]).toBeLessThan(interrupt.mock.invocationCallOrder[0]!);
      expect(registry.requestStop).not.toHaveBeenCalled();
    }
    finish({ exitCode: 130, output: '' });
    await vi.waitFor(() => expect(launcher.activeRunCount()).toBe(0));
  });

  it('returns the exact registration and forwards parsed config changes with launch identity', async () => {
    const onRegistered = vi.fn();
    const onConfigChanged = vi.fn();
    const run = vi.fn(async (input: RunInput) => {
      input.onConfigChanged?.(registration);
      input.onRegistered?.(registration);
      return { exitCode: 0, output: '' };
    });
    const launcher = receiptLauncher(run, { onRegistered, onConfigChanged });
    expect(await launcher.launchRegistered({ workflowPath: '/tmp/build.yml', runner: 'pi' })).toEqual(registration);
    expect(onConfigChanged).toHaveBeenCalledWith(
      registration,
      expect.objectContaining({
        env: expect.objectContaining({ PO_WORKFLOW_RECEIPT: expect.any(String), PO_SESSION_ID: 'receipt-owner' }),
      }),
    );
    expect(onRegistered).toHaveBeenCalledWith(registration, expect.any(Object));
    expect(run.mock.calls[0]![0]).toMatchObject({ runner: 'pi' });
    await vi.waitFor(() => expect(launcher.activeRunCount()).toBe(0));
    await launcher.dispose();
    await expect(launcher.launchRegistered({ workflowPath: '/tmp/build.yml' })).rejects.toThrow('closing');
    expect(await launcher.launch({ workflowPath: '/tmp/build.yml' })).toMatchObject({ isError: true });
  });

  it('hands the live Help getter to the engine as a host-only option, never as launch input', async () => {
    const helpActive = vi.fn(() => true);
    const run = vi.fn(async (input: RunInput) => {
      input.onRegistered?.(registration);
      return { exitCode: 0, output: '' };
    });
    const launcher = receiptLauncher(run);
    await launcher.launchRegistered({ workflowPath: '/tmp/build.yml' }, { helpActive });
    expect(run.mock.calls[0]![0].helpActive).toBe(helpActive);
    await vi.waitFor(() => expect(launcher.activeRunCount()).toBe(0));
    // A launch without the option stays strict even if its input tries to carry a getter.
    await launcher.launchRegistered({ workflowPath: '/tmp/build.yml', helpActive } as never);
    expect(run.mock.calls[1]![0].helpActive).toBeUndefined();
    await vi.waitFor(() => expect(launcher.activeRunCount()).toBe(0));
    await launcher.dispose();
  });

  it('refuses execution and recovery on a pinned host without trusted launch authority', async () => {
    const runtime = createTestWorkflowRuntime({
      cwd: '/tmp',
      homeDirectory: '/tmp',
      temporaryDirectory: '/tmp',
      baseEnvironment: {},
    });
    const registerLaunchAuthority = vi.fn();
    const prepareRecoveryAuthority = vi.fn();
    const run = vi.fn();
    const createRecoverTool = vi.fn();
    const launcher = receiptLauncher(run, {
      runtime: {
        ...runtime,
        workflowHost: {
          ...runtime.workflowHost,
          durable: { ...runtime.workflowHost.durable!, registerLaunchAuthority, prepareRecoveryAuthority },
        },
      },
      createRecoverTool,
    });
    await expect(
      launcher.launchRegistered({ workflowPath: '/tmp/build.yml', authorizeRegistration: vi.fn() } as never),
    ).rejects.toThrow('requires a verified enabling member');
    expect(await launcher.recover({ workspace: '/tmp', runKey: 'edited' }, {})).toMatchObject({ isError: true });
    expect(run).not.toHaveBeenCalled();
    expect(createRecoverTool).not.toHaveBeenCalled();
    expect(prepareRecoveryAuthority).not.toHaveBeenCalled();
    await launcher.dispose();
  });

  it('waits for host authorization before acknowledging registration', async () => {
    let admit!: () => void;
    const admission = new Promise<void>((resolve) => {
      admit = resolve;
    });
    const authorizeRegistration = vi.fn(() => admission);
    const fingerprint = 'a'.repeat(64);
    const run = vi.fn(async (input: RunInput) => {
      await input.authorizeRegistration?.(registration.runId, fingerprint);
      input.onRegistered?.(registration);
      return { exitCode: 0, output: '' };
    });
    const launcher = receiptLauncher(run);
    const acknowledged = vi.fn();
    const receipt = launcher.launchRegistered({ workflowPath: '/tmp/build.yml' }, { authorizeRegistration });
    void receipt.then(acknowledged, acknowledged);
    try {
      await vi.waitFor(() =>
        expect(authorizeRegistration).toHaveBeenCalledExactlyOnceWith(registration.runId, fingerprint),
      );
      expect(acknowledged).not.toHaveBeenCalled();
    } finally {
      admit();
      await expect(receipt).resolves.toEqual(registration);
      await launcher.dispose();
    }
  });

  it('puts the recovery Help getter in the trusted hooks and keeps it out of the recover tool input', async () => {
    const helpActive = () => true;
    const result = { content: [{ type: 'text' as const, text: 'dry run' }] };
    const execute = vi.fn(async () => result);
    const createRecoverTool = vi.fn((_options: Parameters<ServerLaunchDependencies['createRecoverTool']>[0]) => ({
      execute,
    }));
    const launcher = receiptLauncher(vi.fn(), { createRecoverTool });
    await launcher.recover({ workspace: '/tmp', runKey: 'edited' }, { dryRun: true, helpActive });
    expect(createRecoverTool.mock.calls[0]![0].helpActive).toBe(helpActive);
    expect(execute).toHaveBeenCalledWith({ workspace: '/tmp', runKey: 'edited', dryRun: true });
    await launcher.dispose();
  });

  it('rejects a receipt when the engine exits without registration', async () => {
    const launcher = receiptLauncher(vi.fn(async () => ({ exitCode: 0, output: 'no run' })));
    await expect(launcher.launchRegistered({ workflowPath: '/tmp/build.yml' })).rejects.toThrow('without registration');
    expect(launcher.activeRunCount()).toBe(0);
    await launcher.dispose();
  });

  it('rejects an unregistered receipt on shutdown even while the engine is still pending', async () => {
    let finish!: (result: { exitCode: number; output: string }) => void;
    const run = vi.fn(
      () =>
        new Promise<{ exitCode: number; output: string }>((resolve) => {
          finish = resolve;
        }),
    );
    const launcher = receiptLauncher(run);
    const receipt = launcher.launchRegistered({ workflowPath: '/tmp/build.yml' });
    const rejected = expect(receipt).rejects.toThrow('closing');
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    await launcher.dispose();
    await rejected;
    finish({ exitCode: 0, output: 'ended' });
    await vi.waitFor(() => expect(launcher.activeRunCount()).toBe(0));
  });

  it('reports nonzero engine exits before registration with plain failure output', async () => {
    const recordError = vi.fn();
    const launcher = receiptLauncher(
      vi.fn(async () => ({ exitCode: 7, output: '\u001b[31mrefused\u001b[0m' })),
      {
        telemetry: { recordError, recordEvent: vi.fn(), recordWarning: vi.fn() },
      },
    );
    await expect(launcher.launch({ workflowPath: '/tmp/build.yml' })).rejects.toThrow(
      'Workflow failed (exit code 7):\n\nrefused',
    );
    expect(recordError).toHaveBeenCalledWith('po_workflow.launch_failed', undefined, { exit_code: 7 });
    expect(launcher.activeRunCount()).toBe(0);
    await launcher.dispose();
  });

  it('rejects a refused runner without starting an engine', async () => {
    const run = vi.fn();
    const launcher = receiptLauncher(run, { rejectRunner: () => 'runner unavailable' });
    await expect(launcher.launchRegistered({ workflowPath: '/tmp/build.yml', runner: 'pi' })).rejects.toThrow(
      'runner unavailable',
    );
    expect(run).not.toHaveBeenCalled();
    await launcher.dispose();
  });

  it('reports an engine failure before registration and clears the active run', async () => {
    const recordError = vi.fn();
    const launcher = receiptLauncher(
      vi.fn(async () => {
        throw new Error('parse failed');
      }),
      {
        telemetry: { recordError } as unknown as ServerLaunchDependencies['telemetry'],
      },
    );
    await expect(launcher.launch({ workflowPath: '/tmp/build.yml' })).rejects.toThrow('parse failed');
    expect(recordError).toHaveBeenCalledWith('po_workflow.launch_failed', expect.any(Error), { outcome: 'error' });
    expect(launcher.activeRunCount()).toBe(0);
    await launcher.dispose();
  });

  it('persists pending and live engine logs and routes structured diagnostics by severity', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-receipt-log-'));
    const telemetry = {
      recordEvent: vi.fn(async () => undefined),
      recordWarning: vi.fn(async () => undefined),
      recordError: vi.fn(async () => undefined),
      recordDebug: vi.fn(async () => undefined),
      flush: vi.fn(async () => undefined),
    };
    const createRunService = vi.fn(
      (options: Parameters<ServerLaunchDependencies['feature']['createRunService']>[0]) => ({
        run: vi.fn(async (input: RunInput) => {
          const logger = options!.logger!;
          logger.info('before registration');
          logger.warn('engine warning');
          input.onRegistered?.({ ...registration, runDir: directory });
          logger.error('engine error');
          await logger.event?.('warn', 'diagnostic.warning', { attributes: { phase: 'build' } });
          await logger.event?.('error', 'diagnostic.error', {
            exception: new Error('step failed'),
            attributes: { phase: 'run' },
          });
          await logger.event?.('fatal', 'diagnostic.fatal');
          await logger.event?.('debug', 'diagnostic.debug');
          await logger.event?.('info', 'diagnostic.info');
          await logger.flush?.();
          return { exitCode: 2, output: '' };
        }),
      }),
    );
    const launcher = receiptLauncher(vi.fn(), {
      telemetry,
      // This checks disk-backed logs, not the fixture's 5ms early-handoff deadline.
      launchAckTimeoutMs: 5_000,
      feature: {
        createRunService,
        registry: { readRunByKey: vi.fn(), requestStop: vi.fn() },
      } as unknown as ServerLaunchDependencies['feature'],
    });
    try {
      expect(await launcher.launch({ workflowPath: '/tmp/build.yml' })).toMatchObject({
        content: [{ text: 'Workflow completed.' }],
      });
      expect(fs.readFileSync(path.join(directory, 'engine.log'), 'utf8')).toBe(
        'before registration\nengine warning\nengine error\n',
      );
      expect(telemetry.recordWarning).toHaveBeenCalledWith('po_workflow.engine_warning', expect.any(Error));
      expect(telemetry.recordError).toHaveBeenCalledWith('po_workflow.engine_error', expect.any(Error), {});
      expect(telemetry.recordWarning).toHaveBeenCalledWith('diagnostic.warning', undefined, { phase: 'build' });
      expect(telemetry.recordError).toHaveBeenCalledWith(
        'diagnostic.error',
        expect.objectContaining({ message: 'step failed' }),
        { phase: 'run' },
      );
      expect(telemetry.recordError).toHaveBeenCalledWith('diagnostic.fatal', undefined, undefined);
      expect(telemetry.recordDebug).toHaveBeenCalledWith('diagnostic.debug', undefined);
      expect(telemetry.recordEvent).toHaveBeenCalledWith('diagnostic.info', undefined);
      expect(telemetry.flush).toHaveBeenCalledOnce();
    } finally {
      await launcher.dispose();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps engine diagnostics optional when a host has no telemetry service', async () => {
    const createRunService = (options: Parameters<ServerLaunchDependencies['feature']['createRunService']>[0]) => ({
      run: async () => {
        const logger = options!.logger!;
        logger.warn('warning without telemetry');
        logger.error('error without telemetry');
        await logger.event?.('error', 'optional.diagnostic');
        await logger.flush?.();
        return { exitCode: 0, output: 'finished without telemetry' };
      },
    });
    const launcher = receiptLauncher(vi.fn(), {
      feature: {
        createRunService,
        registry: { readRunByKey: vi.fn(), requestStop: vi.fn() },
      } as unknown as ServerLaunchDependencies['feature'],
    });
    expect(await launcher.launch({ workflowPath: '/tmp/build.yml' })).toMatchObject({
      content: [{ text: 'finished without telemetry' }],
    });
    await launcher.dispose();
  });

  it('warns on a run-log write failure without replacing the workflow result', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-receipt-missing-log-'));
    fs.mkdirSync(path.join(directory, 'engine.log'));
    const recordWarning = vi.fn(async () => undefined);
    const createRunService = (options: Parameters<ServerLaunchDependencies['feature']['createRunService']>[0]) => ({
      run: async (input: RunInput) => {
        input.onRegistered?.({ ...registration, runDir: directory });
        options!.logger!.info('cannot append');
        return { exitCode: 0, output: 'completed despite log failure' };
      },
    });
    const launcher = receiptLauncher(vi.fn(), {
      telemetry: { recordWarning, recordEvent: vi.fn(), recordError: vi.fn() },
      feature: {
        createRunService,
        registry: { readRunByKey: vi.fn(), requestStop: vi.fn() },
      } as unknown as ServerLaunchDependencies['feature'],
    });
    vi.useFakeTimers();
    try {
      expect(await launcher.launch({ workflowPath: '/tmp/build.yml' })).toMatchObject({
        content: [{ text: 'completed despite log failure' }],
      });
      expect(recordWarning).toHaveBeenCalledWith('po_workflow.run_log_failed', expect.any(Error));
    } finally {
      vi.useRealTimers();
      await launcher.dispose();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    [new Error('Workflow run not found: removed'), false],
    [Object.assign(new Error('removed'), { code: 'ENOENT' }), false],
    [new Error('permission denied'), true],
  ])('handles shutdown stop errors without losing cleanup: %s', async (error, warned) => {
    let finish!: (result: { exitCode: number; output: string }) => void;
    const run = vi.fn((input: RunInput) => {
      input.onRegistered?.(registration);
      return new Promise<{ exitCode: number; output: string }>((resolve) => {
        finish = resolve;
      });
    });
    const recordWarning = vi.fn();
    const requestStop = vi.fn(async () => {
      throw error;
    });
    const launcher = receiptLauncher(run, {
      telemetry: { recordWarning, recordEvent: vi.fn(), recordError: vi.fn() },
      feature: {
        createRunService: () => ({ run }),
        registry: { requestStop, readRunByKey: vi.fn() },
      } as unknown as ServerLaunchDependencies['feature'],
    });
    await launcher.launchRegistered({ workflowPath: '/tmp/build.yml' });
    await launcher.dispose();
    expect(requestStop).toHaveBeenCalledWith('/tmp', 'receipt-run', expect.any(String), 'receipt-generation');
    if (warned) expect(recordWarning).toHaveBeenCalledWith('po_workflow.run_stop_failed', error);
    else expect(recordWarning).not.toHaveBeenCalled();
    finish({ exitCode: 0, output: 'done' });
    await vi.waitFor(() => expect(launcher.activeRunCount()).toBe(0));
  });

  it('returns dry-run recovery errors without tracking or stopping a run', async () => {
    const result = { content: [{ type: 'text' as const, text: 'evidence unavailable' }], isError: true };
    const execute = vi.fn(async () => result);
    const launcher = receiptLauncher(vi.fn(), { createRecoverTool: () => ({ execute }) });
    expect(await launcher.recover({ workspace: '/tmp', runKey: 'missing' }, { dryRun: true })).toEqual(result);
    expect(execute).toHaveBeenCalledWith({ workspace: '/tmp', runKey: 'missing', dryRun: true });
    expect(launcher.activeRunCount()).toBe(0);
    await launcher.dispose();
  });

  it('propagates immediate recovery errors and releases its active slot', async () => {
    const execute = vi.fn(async () => {
      throw new Error('recovery refused');
    });
    const launcher = receiptLauncher(vi.fn(), { createRecoverTool: () => ({ execute }) });
    await expect(launcher.recover({ workspace: '/tmp', runKey: 'missing' }, {})).rejects.toThrow('recovery refused');
    expect(launcher.activeRunCount()).toBe(0);
    await launcher.dispose();
  });

  it('registers both named workflow tools and prepended child/step tools without code mode', async () => {
    const workflowContext = {
      run: { runId: 'run-1', ownerSessionId: 'owner-1', runKey: 'k', registryWorkspace: '/tmp' },
      job: 'lead',
      step: 'plan',
      attempt: 1,
      config: { workflow: { jobs: {} } },
      jobEnvironment: {},
      stepEnvironment: {},
      state: {} as PoWorkflowContextService['state'],
      children: {
        role: 'lead',
        spawnChild: vi.fn(),
        childStatus: vi.fn(),
        children: vi.fn(),
      },
      outcome: {
        context: vi.fn(async () => ({
          runId: 'run-1',
          job: 'lead',
          step: 'plan',
          attempt: 1,
          required: true,
        })),
        record: vi.fn(),
      },
    } as unknown as PoWorkflowContextService;
    const mounted = await fixture({ codemode: false, workflowContext });
    const names = mounted.tools.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'list_workflows',
        'launch_workflow',
        'workflow_run',
        'workflow_tools',
        'workflow_requirements',
        'workflow_context',
        'workflow_step_complete',
        'workflow_step_fail',
        'workflow_step_fix',
        'workflow_spawn_child',
        'workflow_child_status',
        'workflow_children',
      ]),
    );
    expect(new Set(names).size).toBe(names.length);
    // Verify named tool lookup did not misroute positional tools.
    expect(mounted.tools.find((t) => t.name === 'list_workflows')?.label).toBe('List Workflows');
    expect(mounted.tools.find((t) => t.name === 'launch_workflow')?.label).toBe('Launch Workflow');
    expect(mounted.tools.find((t) => t.name === 'workflow_run')?.label).toBe('Workflow Run');
    expect(mounted.tools.find((t) => t.name === 'workflow_tools')?.label).toBe('Workflow Tools');
    await mounted.close();
  });
});
