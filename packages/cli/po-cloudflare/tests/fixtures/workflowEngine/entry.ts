import { MemoryStorage } from '@agimon-ai/po-agent';
import type { PoHubSessionCreateRequest } from '@agimon-ai/po-core/hubChannel';
import type { PoSessionStarter } from '@agimon-ai/po-core/packageApi';
import { getOrThrow } from '@agimon-ai/po-core/platform';
import type { PoWorkflowConfig, PoWorkflowRunState, PoWorkflowRunsService } from '@agimon-ai/po-core/workflow';
import { createPoDb } from '@agimon-ai/po-db';
import type { DurableObjectNamespace, DurableObjectState } from '@cloudflare/workers-types';
import { createAssistantMessageEventStream, createProvider, type Models } from '@earendil-works/pi-ai';

import { workflowDefinitionRevision } from '../../../../../../layers/automation/po-workflow/src/services/jobIdentity';
import { RunWorkflowService } from '../../../../../../layers/automation/po-workflow/src/services/RunWorkflowService';
import { createStepExecutor } from '../../../../../../layers/automation/po-workflow/src/services/stepExecutor';
import type { StepExecutorDependencies } from '../../../../../../layers/automation/po-workflow/src/services/stepExecutor/type';
import { WorkflowContentService } from '../../../../../../layers/automation/po-workflow/src/services/workflowContent';
import type {
  CommandStepRequest,
  StepExecutor,
} from '../../../../../../layers/automation/po-workflow/src/services/workflowEngine/type';
import {
  workflowLaunchFingerprint,
  WorkflowRegistryService,
} from '../../../../../../layers/automation/po-workflow/src/services/WorkflowRegistryService';
import { createWorkflowRuntime } from '../../../../../../layers/automation/po-workflow/src/services/workflowRuntime';
import type { WorkflowRuntimeContext } from '../../../../../../layers/automation/po-workflow/src/services/workflowRuntime/type';
import type { WorkflowOutcome } from '../../../../../../layers/automation/po-workflow/src/services/workflowStore/type';
import { createDirectHarnessRuntime } from '../../../../../core/po-core/src/server/directHarnessRuntime';
import {
  DO_HOME,
  DO_TEMP,
  DO_WORKSPACE,
  DoFileSystem,
  type DoFileStorage,
} from '../../../src/composition/doFileSystem';
import {
  bindDoWorkflowAuthority,
  bindDoWorkflowStepAuthority,
  createDoWorkflowHost,
  readWorkflowLaunchAuthority,
} from '../../../src/composition/doWorkflowHost';
import { DurableObjectDatabase } from '../../../src/composition/durableObjectDatabase';
import { createDurableObjectFiles, createDurableObjectPlatform } from '../../../src/composition/platform';
import { openWorkflowStore } from '../workflowDatabase';

interface Env {
  PROBE: DurableObjectNamespace;
}

const SILENT = { info: () => {}, error: () => {}, warn: () => {} };
const PINNED_RUN = 'pinned-successor';
const SESSION = 'launcher';
const MEMBER = { issuer: 'https://po.test', subject: 'original', org: 'org' };
const PIN = {
  ref: { scope: 'org' as const, id: 'writer' },
  version: 3,
  personaPrompt: 'Original persona v3',
  identity: { name: 'Writer v3' },
};
const REFRESHED_PIN = { ...PIN, version: 4, personaPrompt: 'Current parent persona v4' };
const STEP_PROMPT = 'Dispatch the registered fixture step.';

/** The workflow each case runs: a templated step's prompt names what the scripted agent decides. */
function workflow(jobs: string): string {
  return [
    'name: Worker gate',
    'commands:',
    "  agent: { run: 'agent {{ prompt | shell }}', inProcess: true }",
    'choices:',
    '  default: { model: scripted }',
    'jobs:',
    jobs,
  ].join('\n');
}

const CASES: Record<string, string> = {
  complete: workflow(
    [
      '  work:',
      '    steps:',
      '      - name: Work',
      '        prompt: complete',
      '        interactiveRun: [{ command: agent }]',
    ].join('\n'),
  ),
  fail: workflow(
    [
      '  work:',
      '    steps:',
      '      - name: Work',
      '        prompt: fail',
      '        interactiveRun: [{ command: agent }]',
    ].join('\n'),
  ),
  fix: workflow(
    [
      '  plan:',
      '    steps:',
      '      - name: Plan',
      '        prompt: complete',
      '        interactiveRun: [{ command: agent }]',
      '  review:',
      '    needs: plan',
      '    steps:',
      '      - name: Review',
      '        prompt: fix-then-complete',
      '        interactiveRun: [{ command: agent }]',
    ].join('\n'),
  ),
};

const MANAGED_JOBS = (lead: string) =>
  [
    'name: Worker managed gate',
    'run-directory:',
    '  description: Managed files.',
    '  entries:',
    '    - path: brief.md',
    '      kind: file',
    '      description: The brief.',
    '      produced-by: [draft]',
    'jobs:',
    '  brief:',
    '    children: [draft, review]',
    '    completion: { max-continuations: 2 }',
    '    acceptance-criteria:',
    '      accuracy: { description: Grounded claims, verified-by: review, artifacts: [brief.md] }',
    '    steps:',
    '      - name: Brief',
    '        runConfig: { preset: draft }',
    `        customRun: { prompt: ${lead} }`,
    'child-jobs:',
    '  draft:',
    '    steps:',
    '      - name: Draft',
    '        runConfig: { preset: draft }',
    '        customRun: { prompt: draft-marker }',
    '  review:',
    '    steps:',
    '      - name: Independent review',
    '        runConfig: { preset: review }',
    '        customRun: { prompt: review-marker }',
  ].join('\n');

const MANAGED: Record<string, string> = {
  managed: MANAGED_JOBS('lead-marker'),
  'managed-fail': MANAGED_JOBS('lead-fail-marker'),
};

/**
 * A scripted provider behind the session host: the lead spawns a worker, then an independent verifier; the
 * worker writes the artifact and the verifier reviews it and checks the criterion. A failing lead fails natively.
 */
function scriptedSessions(runtime: WorkflowRuntimeContext) {
  const runs: Record<string, number> = {};
  const created = new Map<string, PoHubSessionCreateRequest>();
  const idle = async () => ({ isIdle: true, hasPendingMessages: false, backgroundWork: { items: [], errors: [] } });
  const sessionService = {
    readExecutionState: idle,
    create: async (request: PoHubSessionCreateRequest) => {
      const sessionId = `session-${created.size + 1}`;
      created.set(sessionId, request);
      return { sessionId, cwd: request.cwd };
    },
    prompt: async (sessionId: string, text: string) => {
      const request = created.get(sessionId)!;
      const context = request.workflowContext!;
      const capability = context.children!;
      const role = capability.role === 'lead' ? 'brief' : text.includes('draft-marker') ? 'draft' : 'review';
      runs[role] = (runs[role] ?? 0) + 1;
      if (role === 'brief') {
        if (text.includes('lead-fail-marker')) {
          await context.outcome!.record({ kind: 'fail', reason: 'the brief cannot be grounded' });
        } else {
          const { invocations } = await capability.children!();
          if (invocations.length === 0) {
            await capability.spawnChild!({ job: 'draft', prompt: 'Write brief.md.' });
          } else if (invocations.length === 1) {
            await capability.spawnChild!({ job: 'review', prompt: 'Verify accuracy.' });
          }
          // The lead gets a final turn after review settles. Leave it idle rather than spawn another review.
        }
      } else if (role === 'draft') {
        const runDir = request.environment!.WORKFLOW_RUN_DIR!;
        getOrThrow(await runtime.fs.writeFile(`${runDir}/brief.md`, 'A grounded brief.', runtime.ioContext));
      } else {
        await capability.reviewArtifacts!();
        await capability.reportCriteria!({ results: { accuracy: { status: 'checked' } } });
      }
      return { settled: Promise.resolve() };
    },
    abort: async () => undefined,
    release: async () => undefined,
  };
  return { sessionService, runs };
}

/** The run state a host publishes for its own runs, read from the stored run as production rehydrates it. */
function storedRunView(registry: WorkflowRegistryService, key: string): PoWorkflowRunsService {
  const readState = async (id: string): Promise<PoWorkflowRunState | undefined> => {
    const record = await registry.readRunEvidence(id);
    const run = record && registry.runRef(record);
    return run ? { run, stage: record.stage, outcome: record.outcome, jobs: [] } : undefined;
  };
  return {
    readState,
    readConfig: async (id) => {
      const record = await registry.readRunEvidence(id);
      return record?.configuration
        ? ({ definition: { source: 'repo', key }, ...record.configuration } as PoWorkflowConfig)
        : undefined;
    },
    subscribe: (id, listener) => {
      void readState(id).then((state) => state && listener(state));
      return () => undefined;
    },
  };
}

/** A stand-in agent host: it binds a session to the engine's attempt and records the scripted outcome natively. */
function scriptedAgent(): { executor: StepExecutor; runs: Record<string, number> } {
  const runs: Record<string, number> = {};
  return {
    runs,
    executor: {
      async command(request: CommandStepRequest) {
        if (!request.template) return undefined;
        const count = (runs[request.stepName] ?? 0) + 1;
        runs[request.stepName] = count;
        const mode = request.template.prompt.trim();
        const outcome: WorkflowOutcome =
          mode === 'fail'
            ? { kind: 'fail', reason: 'blocked by missing credentials' }
            : mode === 'fix-then-complete' && count === 1
              ? { kind: 'fix', restartFrom: 'plan', reason: 'the plan misses the migration' }
              : { kind: 'complete', summary: 'done' };
        if (request.outcome) {
          const session = `session-${request.stepName}-${count}`;
          await request.outcome.bind(session);
          await request.outcome.record(session, outcome);
        }
        return { completion: Promise.resolve({ exitCode: 0 }), stop: async () => {} };
      },
    },
  };
}

// A Durable Object running the engine on its own SQLite and files, with no shell mounted and every native spawn
// counted and refused.
export class WorkflowEngineProbe {
  readonly #runtime: Promise<WorkflowRuntimeContext>;
  #shellCalls = 0;

  constructor(private readonly state: DurableObjectState) {
    const storage = state.storage as unknown as Parameters<typeof createDoWorkflowHost>[0];
    const files = createDurableObjectFiles({ storage, objectId: 'probe', bundle: {} } as Parameters<
      typeof createDurableObjectFiles
    >[0]);
    const host = createDoWorkflowHost(storage, files);
    const workflowHost = {
      ...host,
      spawn: () => {
        this.#shellCalls++;
        throw new Error('This Worker has no shell.');
      },
    } as typeof host;
    this.#runtime = openWorkflowStore({
      db: createPoDb({ database: new DurableObjectDatabase(state.storage) }),
    }).then((store) =>
      createWorkflowRuntime({
        baseEnvironment: {},
        cwd: DO_WORKSPACE,
        homeDirectory: DO_HOME,
        temporaryDirectory: DO_TEMP,
        fs: new DoFileSystem(files, DO_WORKSPACE),
        workflowHost,
        workflowStore: () => store,
      }),
    );
  }

  /** A shell-dependent workflow is refused at preflight with a typed error: no run, no step, no spawn. */
  async #shellRefused(runtime: WorkflowRuntimeContext): Promise<Response> {
    const workflowPath = `${DO_WORKSPACE}/shell.workflow.yml`;
    const source = [
      'name: Shell gate',
      'jobs:',
      '  build:',
      '    steps:',
      '      - name: Compile',
      '        run: make',
    ];
    getOrThrow(await runtime.fs.writeFile(workflowPath, source.join('\n'), runtime.ioContext));
    const registry = new WorkflowRegistryService(runtime);
    const agent = scriptedAgent();
    const refused = await new RunWorkflowService(SILENT, {
      runtime,
      registry,
      stepExecutor: agent.executor,
      ownsTerminal: false,
    })
      .run({ workflowPath, workspace: 'shell' })
      .then(
        () => 'admitted',
        (error: { code?: string }) => error.code ?? 'untyped',
      );
    return Response.json({
      refused,
      runs: (await registry.listRuns('shell')).length,
      steps: Object.keys(agent.runs).length,
      shellCalls: this.#shellCalls,
    });
  }

  /** Sealing on the object's own files: an old version stays readable, the sweep keeps heads, oversize is refused. */
  async #content(runtime: WorkflowRuntimeContext): Promise<Response> {
    const registry = new WorkflowRegistryService(runtime);
    const handle = await registry.createRun({
      displayName: 'content',
      workspace: 'content',
      workflowPath: `${DO_WORKSPACE}/content.workflow.yml`,
      dryRun: false,
      env: {},
      inputs: {},
      prompt: '',
    });
    const content = new WorkflowContentService(runtime);
    const run = { runId: handle.runId, runDir: handle.runDir };
    const seal = async (path: string, bytes: string | Uint8Array) => {
      getOrThrow(await runtime.fs.writeFile(`${run.runDir}/${path}`, bytes, runtime.ioContext));
      return (await content.seal(run, [{ path, kind: 'file' }], { job: 'write' }))[0]!;
    };
    const first = await seal('brief.md', 'first');
    const second = await seal('brief.md', 'second');
    const reread = new TextDecoder().decode(await content.read(run.runDir, first));
    const swept = (await content.sweep(run)).map((version) => version.versionId);
    const oversize = await runtime.fs.writeFile(
      `${run.runDir}/large.bin`,
      new Uint8Array(1024 * 1024 + 1),
      runtime.ioContext,
    );
    const sealedLarge = await content.seal(run, [{ path: 'large.bin', kind: 'file' }]);
    return Response.json({
      reread,
      sweptFirst: swept.includes(first.versionId) && !swept.includes(second.versionId),
      oversize: oversize.ok ? 'written' : oversize.error.code,
      largeVersions: sealedLarge.filter((version) => version.objectKey !== undefined).length,
      shellCalls: this.#shellCalls,
    });
  }

  async #pinnedCase(name: string): Promise<Response> {
    const runtime = await this.#runtime;
    const registry = new WorkflowRegistryService(runtime);
    const durable = runtime.workflowHost.durable!;
    const storage = this.state.storage as unknown as DoFileStorage;
    const admitted = (member: PoSessionStarter) =>
      member.subject === MEMBER.subject && member.org === MEMBER.org && member.issuer === MEMBER.issuer;
    if (name === 'pin-register') {
      const workflow = { name: PINNED_RUN, jobs: { build: { steps: [{ customRun: { prompt: STEP_PROMPT } }] } } };
      const launch = {
        displayName: PINNED_RUN,
        workspace: PINNED_RUN,
        workflowPath: `${DO_WORKSPACE}/pinned.yml`,
        dryRun: false,
        env: { PO_SESSION_ID: SESSION },
        configuration: { workflow, revision: workflowDefinitionRevision(workflow) },
      };
      let currentPin = PIN;
      const authority = bindDoWorkflowAuthority(
        storage,
        SESSION,
        MEMBER.org,
        PIN.ref.id,
        () => durable.assertOwnership(),
        async (member) => (admitted(member) ? currentPin : undefined),
      );
      const predecessor = await registry.createRun(launch);
      const fingerprint = workflowLaunchFingerprint(launch);
      await authority.registerLaunchAuthority(predecessor.runId, SESSION, MEMBER, fingerprint);
      await registry.finalizeRun(predecessor, { stage: 'error', outcome: 'interrupted', failedJob: 'build' });
      currentPin = REFRESHED_PIN;
      const claim = await registry.claimRunRecovery(PINNED_RUN, PINNED_RUN, SESSION);
      const adopted = await registry.adoptRunRecoveryClaim(PINNED_RUN, PINNED_RUN, claim.claimId);
      const failed = await registry.readRunByKey(PINNED_RUN, 'error', PINNED_RUN);
      if (failed.runId !== predecessor.runId || adopted.runId !== predecessor.runId)
        throw new Error('Fixture lost the exact failed predecessor.');
      const publish = await authority.prepareRecoveryAuthority(
        predecessor.runId,
        SESSION,
        workflowLaunchFingerprint(failed),
      );
      const successor = await registry.createRun({
        ...launch,
        recoveryClaimId: adopted.claimId,
        recoveryPreviousRunId: predecessor.runId,
      });
      await publish(successor.runId, fingerprint);
      return Response.json({
        predecessor: predecessor.runId,
        successor: successor.runId,
        owner: durable.owner,
        predecessorGrant: readWorkflowLaunchAuthority(storage, predecessor.runId),
        successorGrant: readWorkflowLaunchAuthority(storage, successor.runId),
      });
    }
    // Only the fixture can enter this pre-dispatch checkpoint. No shipping recovery is enabled.
    const successor = await registry.readRunByKey(PINNED_RUN, 'running', PINNED_RUN);
    if (
      !successor.runId ||
      !successor.recoveredFrom ||
      !successor.hostOwner ||
      durable.isOwnerAlive(successor.hostOwner)
    )
      throw new Error('Expected a registered successor from an evicted workflow owner.');
    const childId = crypto.randomUUID();
    const checked: string[] = [];
    const authority = await bindDoWorkflowStepAuthority(
      storage,
      {
        org: MEMBER.org,
        profile: PIN.ref.id,
        runId: successor.runId,
        childId,
        stepKey: JSON.stringify(['build', 'fixture', null]),
        reopen: false,
      },
      () => durable.assertOwnership(),
      async (member) => {
        checked.push(member.subject);
        return admitted(member) ? REFRESHED_PIN : undefined;
      },
    );
    authority.commit();
    const model: ReturnType<Models['getModels']>[number] = {
      api: 'fixture',
      id: 'fixture',
      provider: 'fixture',
      name: 'Fixture',
      baseUrl: 'http://localhost',
      reasoning: false,
      input: ['text'],
      contextWindow: 4096,
      maxTokens: 128,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const dispatches: string[] = [];
    const streamSimple: Models['streamSimple'] = (selected, context, options) => {
      const stream = createAssistantMessageEventStream();
      const reply = {
        role: 'assistant' as const,
        api: selected.api,
        provider: selected.provider,
        model: selected.id,
        timestamp: Date.now(),
        content: [{ type: 'text' as const, text: 'Fixture reply' }],
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      // Match the provider contract: final authorization runs through onPayload before sending.
      const payload = { messages: context.messages };
      void Promise.resolve(options?.onPayload?.(payload, selected)).then(
        (approved) => {
          dispatches.push(JSON.stringify(approved ?? payload));
          stream.push({ type: 'done', reason: 'stop', message: { ...reply, stopReason: 'stop' } });
          stream.end();
        },
        (error: unknown) => {
          const failed = { ...reply, stopReason: 'error' as const, errorMessage: String(error) };
          stream.push({ type: 'error', reason: 'error', error: failed });
          stream.end();
        },
      );
      return stream;
    };
    const child = await createDirectHarnessRuntime({
      platform: createDurableObjectPlatform({ storage: this.state.storage, objectId: this.state.id.toString() }),
      cwd: DO_WORKSPACE,
      sessionId: childId,
      durableStorage: new MemoryStorage(),
      model,
      providers: [
        createProvider({
          id: model.provider,
          models: [model],
          auth: { apiKey: { name: 'Local fixture', resolve: async () => ({ auth: {} }) } },
          api: { stream: streamSimple, streamSimple },
        }),
      ],
      compaction: { enabled: false },
      retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
      operationModelPrompt: authority.operationModelPrompt,
    });
    try {
      await authority.verify();
      await (
        await child.submitWorkflowPrompt(STEP_PROMPT, authority.actor)
      ).settled;
      return Response.json({
        predecessor: successor.recoveredFrom.runId,
        successor: successor.runId,
        owner: durable.owner,
        checked,
        pin: authority.pin,
        grant: readWorkflowLaunchAuthority(storage, successor.runId),
        dispatches,
      });
    } finally {
      await child.dispose();
    }
  }

  async fetch(request: Request): Promise<Response> {
    const name = new URL(request.url).pathname.slice(1);
    if (name === 'content') return this.#content(await this.#runtime);
    if (name === 'shell-refused') return this.#shellRefused(await this.#runtime);
    const source = CASES[name] ?? MANAGED[name];
    if (source === undefined && name !== 'pin-register' && name !== 'pin-dispatch')
      return Response.json({ error: 'unknown case' }, { status: 404 });
    try {
      if (source === undefined) return await this.#pinnedCase(name);
      const runtime = await this.#runtime;
      const key = `${name}.workflow.yml`;
      const workflowPath = `${DO_WORKSPACE}/${key}`;
      getOrThrow(await runtime.fs.writeFile(workflowPath, source, runtime.ioContext));
      const registry = new WorkflowRegistryService(runtime);
      let runs: Record<string, number>;
      let stepExecutor: StepExecutor;
      if (CASES[name] === undefined) {
        const sessions = scriptedSessions(runtime);
        runs = sessions.runs;
        stepExecutor = createStepExecutor({
          runtime,
          workflowRuns: storedRunView(registry, key),
          sessionService: sessions.sessionService as unknown as StepExecutorDependencies['sessionService'],
          parentSessionId: 'launcher',
          hostEnvironment: {},
          createId: () => crypto.randomUUID(),
        });
      } else {
        const agent = scriptedAgent();
        runs = agent.runs;
        stepExecutor = agent.executor;
      }
      const result = await new RunWorkflowService(SILENT, { runtime, registry, stepExecutor, ownsTerminal: false }).run(
        {
          workflowPath,
          workspace: name,
          admission: {
            attemptId: crypto.randomUUID(),
            admissionId: crypto.randomUUID(),
            ownerSessionId: 'launcher',
            launcherSessionId: 'launcher',
            reason: 'launch',
          },
        },
      );
      const [run] = await registry.listRuns(name);
      const lead = run?.runId ? await runtime.workflowStore!()!.readLead(run.runId, 'brief') : undefined;
      const briefVersions = run?.runId
        ? await runtime.workflowStore!()!.listArtifactVersions(run.runId, 'brief.md')
        : [];
      return Response.json({
        exitCode: result.exitCode,
        runs,
        shellCalls: this.#shellCalls,
        stage: run?.stage,
        outcome: run?.outcome,
        failureReason: run?.failureReason,
        ...(lead ? { lead: { state: lead.state, invocations: lead.invocations } } : {}),
        ...(briefVersions.length
          ? {
              briefVersions: briefVersions.map(({ versionId, writer, swept }) => ({
                versionId,
                job: writer.job,
                swept: swept === true,
              })),
            }
          : {}),
      });
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? `${error.message}\n${error.stack}` : String(error) },
        { status: 500 },
      );
    }
  }
}

export const worker = {
  fetch(request: Request, env: Env): Promise<Response> {
    const object = new URL(request.url).pathname.startsWith('/pin-') ? 'pinned-probe' : 'probe';
    return env.PROBE.get(env.PROBE.idFromName(object)).fetch(request.url) as unknown as Promise<Response>;
  },
};

export default worker;
