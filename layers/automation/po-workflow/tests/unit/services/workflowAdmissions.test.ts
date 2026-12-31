import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { PoHeadlessExecutionContext, PoHeadlessHostService, PoHeadlessTool } from '@agimon-ai/po-core/headless';
import type { PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import type { ExecutionAdmission, ExecutionProbe, RemoteExecutionService } from '@agimon-ai/po-core/sharedModels';
import {
  PO_WORKFLOW_ADMISSIONS_SERVICE,
  PO_WORKFLOW_LAUNCH_SERVICE,
  PO_WORKFLOW_RUNS_SERVICE,
  PO_WORKFLOW_DEFINITION_SOURCES_SERVICE,
  type PoWorkflowExecutionPolicyRequest,
  type PoWorkflowSettlementRequest,
  type PoWorkflowAllocationRequest,
  type PoWorkflowAllocation,
  type PoWorkflowLaunchService,
  type PoWorkflowRunsService,
} from '@agimon-ai/po-core/workflow';
import { Schema as S } from 'effect';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import type { WorkflowAdmissionMetadata, WorkflowRunRecord } from '../../../src/schemas/workflowEngine';
import { RunWorkflowInputSchema, WorkflowValidateInputSchema } from '../../../src/schemas/workflowTools';
import { workflowDefinitionRevision } from '../../../src/services/jobIdentity';
import { RecoverWorkflowService } from '../../../src/services/RecoverWorkflowService';
import { resumeRuns } from '../../../src/services/runResume';
import { createEmbeddedRunWorkflowService } from '../../../src/services/RunWorkflowService';
import { createWorkflowServerRuntime } from '../../../src/services/serverRuntime';
import { StepRunnerService } from '../../../src/services/StepRunnerService';
import { createWorkflowAdmissions } from '../../../src/services/workflowAdmissions';
import { sessionWorkflowHome } from '../../../src/services/workflowArtifacts';
import type { MountedWorkflowAdmissions } from '../../../src/services/workflowDestination';
import type { JobIdentityResolver } from '../../../src/services/workflowEngine/type';
import { WorkflowParserService } from '../../../src/services/WorkflowParserService';
import { WorkflowRegistryService } from '../../../src/services/WorkflowRegistryService';
import { workflowSha256 } from '../../../src/services/workflowRuntime';
import type { WorkflowRuntimeContext } from '../../../src/services/workflowRuntime/type';
import { createWorkflowPolicyTable, createWorkflowServices } from '../../../src/services/workflowServices';
import { fakeScope } from '../../helpers/fakeScope';
import {
  createTestWorkflowRuntime,
  patchRunState,
  createTestWorkflowStore,
  closeTestWorkflowStore,
} from '../../helpers/workflowRuntime';

const { recordWarning } = vi.hoisted(() => ({ recordWarning: vi.fn() }));
vi.mock('@agimon-ai/po-core/telemetry', () => ({
  createPoTelemetry: () => ({ recordEvent: vi.fn(), recordWarning, recordError: vi.fn(), shutdown: vi.fn() }),
}));
const definition = { source: 'repo', key: 'test.workflow.yml' };
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
/**
 * The `source` session's registry, which also reads evidence from every other session's home: each run
 * now lives in its owner's home, and a test asserts on runs whichever session ended up owning them.
 */
class StoreWideRegistry extends WorkflowRegistryService {
  constructor(
    runtime: WorkflowRuntimeContext,
    private readonly home: string,
  ) {
    super(runtime, home);
  }

  private async others(): Promise<WorkflowRegistryService[]> {
    const authorities = (await this.runtime.workflowStore!()!.listAuthorities()).filter((home) => home !== this.home);
    return authorities.map((home) => new WorkflowRegistryService(this.runtime, home));
  }

  override async readRunEvidence(runId: string): Promise<WorkflowRunRecord | undefined> {
    for (const registry of [this, ...(await this.others())]) {
      const record = await (registry === this ? super.readRunEvidence(runId) : registry.readRunEvidence(runId));
      if (record) return record;
    }
    return undefined;
  }

  override async listRunEvidence(): Promise<WorkflowRunRecord[]> {
    const others = await Promise.all((await this.others()).map((registry) => registry.listRunEvidence()));
    return [...(await super.listRunEvidence()), ...others.flat()];
  }
}

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'workflow-admissions-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const environment = { PATH: '/usr/bin:/bin' };
  const home = sessionWorkflowHome(environment, directory, 'source');
  const runtime = createTestWorkflowRuntime({
    cwd: directory,
    homeDirectory: directory,
    temporaryDirectory: directory,
    baseEnvironment: environment,
  });
  const workflowPath = join(directory, definition.key);
  writeFileSync(workflowPath, 'name: Admission\njobs:\n  check:\n    steps:\n      - run: "true"\n');
  const events = new EventTarget();
  const directEvents = {
    publish: vi.fn((type: string, sessionId: string, payload: unknown) => {
      events.dispatchEvent(new CustomEvent(JSON.stringify([type, sessionId]), { detail: payload }));
    }),
    subscribe: (type: string, sessionId: string, listener: (payload: unknown) => void) => {
      const key = JSON.stringify([type, sessionId]);
      const receive = (event: Event) => listener((event as CustomEvent<unknown>).detail);
      events.addEventListener(key, receive);
      return () => events.removeEventListener(key, receive);
    },
  };
  return {
    directory,
    home,
    runtime,
    workflowPath,
    directEvents,
    registry: new StoreWideRegistry(runtime, home),
    policyTable: createWorkflowPolicyTable(),
  };
}
function metadata(): WorkflowAdmissionMetadata {
  const admissionId = randomUUID();
  return {
    attemptId: 'attempt',
    admissionId,
    ownerSessionId: 'owner',
    launcherSessionId: 'source',
    reason: 'launch',
    binding: {
      association: { coordinator: 'claims', key: 'local-intent' },
      epoch: { admissionId, operationId: randomUUID() },
    },
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function mount(
  test: Omit<ReturnType<typeof fixture>, 'runtime'> & { runtime: WorkflowRuntimeContext },
  sessionId: string,
  services = createWorkflowServices({ policyTable: test.policyTable }),
  environment = test.runtime.baseEnvironment,
  root = test.directory,
  serverContext: Partial<PoServerHostService['context']> = {},
  identity?: JobIdentityResolver,
) {
  if (services.list().length === 0) services.register({ source: 'repo', directory: test.directory });
  const scope = fakeScope({ [PO_WORKFLOW_DEFINITION_SOURCES_SERVICE]: services });
  const execution = {
    cwd: root,
    repoRoot: root,
    sessionId,
    environment,
    selection: { state: {} },
    client: { notify: vi.fn() },
    session: { appendMessage: vi.fn(), appendCustomEntry: vi.fn(), admitMessage: vi.fn() },
  } as unknown as PoHeadlessExecutionContext;
  const host = {
    context: execution,
    assertActive: vi.fn(),
    registerToolRestriction: () => ({ dispose() {} }),
  } as unknown as PoHeadlessHostService;
  const serverHost = {
    context: {
      cwd: root,
      environment,
      homeDirectory: test.directory,
      directEvents: test.directEvents,
      ...serverContext,
    },
  } as unknown as PoServerHostService;
  const plugin = createWorkflowServerRuntime(host, serverHost, test.runtime, undefined, undefined, identity);
  const detach = await plugin.attach(scope);
  // Start initialization before polling the fixture's services. An in-flight admission can see
  // the owner as soon as the scope publishes it, without waiting for our next assertion poll.
  await plugin.onStart();
  await vi.waitFor(() => expect(scope.provided(PO_WORKFLOW_ADMISSIONS_SERVICE)).toBeDefined());
  await vi.waitFor(() => expect(services.owner(sessionId)).toBeDefined());
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await plugin.onDispose();
    await detach();
  };
  onTestFinished(close);
  return {
    admissions: scope.provided(PO_WORKFLOW_ADMISSIONS_SERVICE) as MountedWorkflowAdmissions,
    launch: scope.provided(PO_WORKFLOW_LAUNCH_SERVICE) as PoWorkflowLaunchService,
    runs: scope.provided(PO_WORKFLOW_RUNS_SERVICE) as PoWorkflowRunsService,
    services,
    host,
    tools: plugin.tools ?? [],
    async replaceServices(next: ReturnType<typeof createWorkflowServices>, detached?: () => void) {
      scope.set(PO_WORKFLOW_DEFINITION_SOURCES_SERVICE, undefined);
      detached?.();
      scope.set(PO_WORKFLOW_DEFINITION_SOURCES_SERVICE, next);
      await vi.waitFor(() => expect(next.owner(sessionId)).toBeDefined());
    },
    close,
  };
}

function allocationProvider(): JobIdentityResolver {
  const allocate = vi.fn(
    async ({ requirements, assignments }: PoWorkflowAllocationRequest): Promise<PoWorkflowAllocation> => ({
      version: 1,
      requirements: structuredClone(requirements),
      assignments: { ...assignments },
      scope: { workspaceId: 'workspace-1', product: 'agiflow', revision: 'scope-revision' },
      profiles: [...new Set(Object.values(assignments))].map((ref) => ({
        ref,
        profile: `local-${ref}`,
        contentDigest: '1'.repeat(64),
        policyDigest: '2'.repeat(64),
        provider: {
          provider: 'mail-provider',
          organizationId: 'org-1',
          mailboxId: `mail-${ref}`,
          credentialRef: `credential-${ref}`,
        },
      })),
    }),
  );
  return { allocate, revalidateAllocation: vi.fn(async (value) => value), resolve: vi.fn(), revalidate: vi.fn() };
}

function roleWorkflow(test: ReturnType<typeof fixture>) {
  writeFileSync(
    test.workflowPath,
    'name: Allocated\nsessionConfig:\n  preset: dev\njobs:\n  draft:\n    identity:\n      roles: [writer]\n    steps: []\n',
  );
}

describe('durable workflow admissions', () => {
  it('admits a stored workflow from a library folder beside the repository, and nothing else outside it', async () => {
    const test = fixture();
    const library = mkdtempSync(join(tmpdir(), 'workflow-library-'));
    onTestFinished(() => rmSync(library, { recursive: true, force: true }));
    writeFileSync(join(library, 'ship.workflow.yml'), 'name: Ship\njobs:\n  only:\n    steps:\n      - run: echo ok\n');
    test.runtime = { ...test.runtime, library: [{ source: 'org', directory: library }] };
    const host = await mount(test, 'source');
    const stored = await host.admissions.validate({
      kind: 'launch',
      definition: { source: 'org', key: 'ship.workflow.yml' },
    });
    expect(stored.errors).toEqual([]);
    const escaped = await host.admissions.validate({
      kind: 'launch',
      definition: { source: 'org', key: '../elsewhere.yml' },
    });
    expect(escaped.errors.length).toBeGreaterThan(0);
  });
  it('rejects Help during trusted preparation before allocation or owner creation', async () => {
    const test = fixture();
    writeFileSync(
      test.workflowPath,
      'name: Allocated\nsessionConfig:\n  preset: dev\nrunConfig:\n  modes: [help]\njobs:\n  draft:\n    identity:\n      roles: [writer]\n    steps: []\n',
    );
    const identity = allocationProvider();
    const host = await mount(test, 'source', undefined, undefined, undefined, { workspaceId: 'workspace-1' }, identity);
    const report = await host.admissions.validate({
      kind: 'launch',
      definition,
      overrides: { assignments: { writer: 'stable-writer' } },
    });
    expect(report.errors.some((error) => /Help/.test(error.message))).toBe(true);
    expect(identity.allocate).not.toHaveBeenCalled();
    expect(await test.registry.listRunEvidence()).toEqual([]);
  });
  it('keeps concurrent trusted validators isolated on a shared registry', async () => {
    const { runtime, home, workflowPath } = fixture();
    const fallback = vi.fn(async () => {});
    const registry = new WorkflowRegistryService(runtime, home, undefined, { allocationAdmission: fallback });
    const create = (displayName: string) => registry.createRun({ displayName, dryRun: false, workflowPath });
    const first = await create('first');
    const second = await create('second');
    const deny = vi.fn(async () => {
      throw new Error('first allocation revoked');
    });
    const allow = vi.fn(async () => {});
    await Promise.all([
      expect(registry.authorizeExecution(first, false, deny)).rejects.toThrow('first allocation revoked'),
      expect(registry.authorizeExecution(second, false, allow)).resolves.toMatchObject({ runId: second.runId }),
    ]);
    expect(deny).toHaveBeenCalledWith(expect.objectContaining({ runId: first.runId }));
    expect(allow).toHaveBeenCalledWith(expect.objectContaining({ runId: second.runId }));
    expect(fallback).not.toHaveBeenCalled();
  });
  it('revalidates allocation before policy admission can reacquire a claim', async () => {
    const test = fixture();
    const policy = vi.fn(async () => ({}));
    const reject = vi.fn(async () => {
      throw new Error('revoked allocation');
    });
    const registry = new WorkflowRegistryService(
      { ...test.runtime, beforeWorkflowExecution: policy },
      test.home,
      undefined,
      { allocationAdmission: reject },
    );
    const snapshot = await allocationProvider().allocate!({
      requirements: {
        definition,
        revision: 'revision',
        roles: ['writer'],
        groups: [{ kind: 'job', job: 'draft', roles: ['writer'] }],
      },
      assignments: { writer: 'stable-writer' },
    });
    const run = await registry.createRun({
      displayName: 'allocation-policy',
      dryRun: false,
      workflowPath: test.workflowPath,
      allocation: snapshot,
      admission: metadata(),
    });
    await expect(registry.authorizeExecution(run)).rejects.toThrow('revoked allocation');
    expect(reject).toHaveBeenCalledOnce();
    expect(policy).not.toHaveBeenCalled();
  });
  it('prepares a detached exact allocation on the trusted capability without registering a run', async () => {
    const test = fixture();
    roleWorkflow(test);
    const identity = allocationProvider();
    const host = await mount(test, 'source', undefined, undefined, undefined, { workspaceId: 'workspace-1' }, identity);
    const report = await host.admissions.validate({
      kind: 'launch',
      definition,
      overrides: { assignments: { writer: 'stable-writer' } },
    });
    expect(report.errors).toEqual([]);
    expect(report.allocation).toMatchObject({ assignments: { writer: 'stable-writer' }, requirements: { definition } });
    expect(identity.allocate).toHaveBeenCalledOnce();
    expect(await test.registry.listRunEvidence()).toEqual([]);
    expect(identity.resolve).not.toHaveBeenCalled();
  });

  it('refuses public role-bound launch before workflow-session creation when assignments are missing', async () => {
    const test = fixture();
    roleWorkflow(test);
    const identity = allocationProvider();
    const create = vi.fn(async () => ({ sessionId: 'child', cwd: test.directory }));
    const requestApi = vi.fn(async () =>
      Response.json({
        text: 'Started',
        run: { runId: 'run-id', runKey: 'run-key', ownerSessionId: 'child', registryWorkspace: 'default' },
      }),
    );
    const host = await mount(
      test,
      'source',
      undefined,
      undefined,
      undefined,
      {
        workspaceId: 'workspace-1',
        sessionService: { create, close: vi.fn(), isLive: () => true } as never,
        requestApi,
      },
      identity,
    );
    await expect(host.launch.launch(definition)).rejects.toThrow(/assign/i);
    expect(create).not.toHaveBeenCalled();
    expect(requestApi).not.toHaveBeenCalled();
    expect(identity.allocate).not.toHaveBeenCalled();
    expect(await test.registry.listRunEvidence()).toEqual([]);
  });

  it('launches an explicit allocation with zero teams in the launching session, which owns it', async () => {
    const test = fixture();
    roleWorkflow(test);
    const identity = allocationProvider();
    const create = vi.fn();
    const requestApi = vi.fn();
    const host = await mount(
      test,
      'source',
      undefined,
      undefined,
      undefined,
      {
        workspaceId: 'workspace-1',
        sessionService: { create, close: vi.fn(), isLive: () => true } as never,
        requestApi,
      },
      identity,
    );
    const run = await host.launch.launch(definition, { assignments: { writer: 'stable-writer' } });
    expect(run.ownerSessionId).toBe('source');
    const record = await test.registry.readRunEvidence(run.runId);
    expect(record).toMatchObject({
      allocation: { assignments: { writer: 'stable-writer' } },
      admission: { allocation: { assignments: { writer: 'stable-writer' } } },
    });
    // The launching session's own profile is never recorded on a role-bound run.
    expect(record?.profile).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
    expect(identity.allocate).toHaveBeenCalledOnce();
    expect(identity.resolve).not.toHaveBeenCalled();
    expect(requestApi).not.toHaveBeenCalled();
  });

  it('rejects a frozen allocation after content drift without effects or a replacement allocation', async () => {
    const test = fixture();
    roleWorkflow(test);
    const identity = allocationProvider();
    const host = await mount(test, 'source', undefined, undefined, undefined, { workspaceId: 'workspace-1' }, identity);
    const overrides = { assignments: { writer: 'stable-writer' } };
    const prepared = await host.admissions.validate({ kind: 'launch', definition, overrides });
    expect(prepared.allocation).toBeDefined();
    identity.revalidateAllocation = vi.fn(async (value: PoWorkflowAllocation) => ({
      ...value,
      profiles: value.profiles.map((profile) => ({ ...profile, contentDigest: '2'.repeat(64) })),
    }));
    const receipt = await host.admissions.launch('drift', definition, {
      ...overrides,
      allocation: prepared.allocation,
    });
    expect(receipt).toMatchObject({ state: 'rejected' });
    expect(identity.allocate).toHaveBeenCalledOnce();
    expect(identity.revalidateAllocation).toHaveBeenCalledOnce();
    expect(await test.registry.listRunEvidence()).toEqual([]);
  });
  it('reconstructs recovery with the exact persisted allocation and assignments without readmission', async () => {
    const test = fixture();
    roleWorkflow(test);
    const identity = allocationProvider();
    const host = await mount(test, 'source', undefined, undefined, undefined, { workspaceId: 'workspace-1' }, identity);
    const report = await host.admissions.validate({
      kind: 'launch',
      definition,
      overrides: { assignments: { writer: 'stable-writer' } },
    });
    expect(report.errors).toEqual([]);
    const run = await test.registry.createRun({
      displayName: 'allocated-recovery',
      dryRun: false,
      workflowPath: test.workflowPath,
      allocation: report.allocation,
    });
    await test.registry.finalizeRun(run, { stage: 'error', outcome: 'failed', failedJob: 'draft' });
    const replay = await new RecoverWorkflowService(test.runtime, test.registry).prepareRecovery({
      workspace: run.workspace,
      runKey: run.runKey,
    });
    expect(replay.allocation).toEqual(report.allocation);
    expect(replay.assignments).toEqual({ writer: 'stable-writer' });
    expect(identity.allocate).toHaveBeenCalledOnce();
    expect(identity.revalidateAllocation).not.toHaveBeenCalled();
  });

  it('accepts explicit assignments in launch and validation inputs without renaming references', () => {
    const input = { workflowPath: definition.key, assignments: { writer: 'stable-writer', narrator: 'stable-writer' } };
    expect(S.decodeUnknownSync(RunWorkflowInputSchema)(input)).toEqual(input);
    expect(S.decodeUnknownSync(WorkflowValidateInputSchema)(input)).toEqual(input);
  });

  it.each<{ assignments: unknown }>([
    { assignments: null },
    { assignments: [] },
    { assignments: { Writer: 'ref' } },
    { assignments: { writer: '' } },
    { assignments: { writer: ' leading' } },
    { assignments: { writer: 42 } },
    { assignments: { constructor: 'ref' } },
  ])('rejects malformed assignments at every strict input boundary: %j', ({ assignments }) => {
    const input = { workflowPath: definition.key, assignments };
    expect(S.decodeUnknownResult(RunWorkflowInputSchema)(input)._tag === 'Success').toBe(false);
    expect(S.decodeUnknownResult(WorkflowValidateInputSchema)(input)._tag === 'Success').toBe(false);
  });
  it('preserves the source-relative definition when its source lives below the repository root', async () => {
    const test = fixture();
    const directory = join(test.directory, 'definitions');
    mkdirSync(directory);
    writeFileSync(join(directory, definition.key), 'jobs:\n  build:\n    steps: []\n');
    const services = createWorkflowServices();
    services.register({ source: 'repo', directory });
    const host = await mount(test, 'source', services);
    expect(await host.admissions.requirements!(definition)).toMatchObject({ requirements: { definition } });
  });
  it('discovers source-relative roleless requirements without admission effects', async () => {
    const test = fixture();
    const host = await mount(test, 'source');
    const reserve = vi.spyOn(WorkflowRegistryService.prototype, 'reserveAdmission');
    const create = vi.spyOn(WorkflowRegistryService.prototype, 'createRun');
    onTestFinished(() => {
      reserve.mockRestore();
      create.mockRestore();
    });
    const report = await host.admissions.requirements!(definition);
    expect(report).toMatchObject({ requirements: { definition, roles: [], groups: [] } });
    expect(report).not.toHaveProperty('identity');
    const tool = host.tools.find(({ name }) => name === 'workflow_requirements') as PoHeadlessTool | undefined;
    expect(tool).toBeDefined();
    const result = await tool!.execute(
      'requirements',
      { workflowPath: test.workflowPath },
      undefined,
      undefined,
      host.host.context,
    );
    expect(result).toMatchObject({ details: report });
    expect(result.isError).not.toBe(true);
    const invalid = await tool!.execute(
      'requirements',
      { workflowPath: test.workflowPath, product: 'other' },
      undefined,
      undefined,
      host.host.context,
    );
    expect(invalid.isError).toBe(true);
    expect(reserve).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('forwards fresh read-only candidates using admitted workspace scope, without team resolution', async () => {
    const test = fixture();
    writeFileSync(test.workflowPath, 'jobs:\n  draft:\n    identity:\n      roles: [writer]\n    steps: []\n');
    const projection = {
      scope: { workspaceId: 'workspace-1', product: 'agiflow', revision: 'scope-revision' },
      candidates: [{ ref: 'stable-writer', label: 'Writer', roles: ['writer'], voiceConfigured: false }],
    };
    const identity: JobIdentityResolver = {
      discover: vi.fn(async () => projection),
      resolve: vi.fn(),
      revalidate: vi.fn(),
    };
    const host = await mount(test, 'source', undefined, undefined, undefined, { workspaceId: 'workspace-1' }, identity);
    const reserve = vi.spyOn(WorkflowRegistryService.prototype, 'reserveAdmission');
    onTestFinished(() => reserve.mockRestore());
    const first = await host.admissions.requirements!(definition);
    expect(first).toMatchObject({ requirements: { definition, roles: ['writer'] }, identity: projection });
    first.identity!.candidates[0]!.roles.push('changed');
    const second = await host.admissions.requirements!(definition);
    expect(second.identity!.candidates[0]!.roles).toEqual(['writer']);
    expect(identity.discover).toHaveBeenCalledTimes(2);
    expect(identity.resolve).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
  });

  it('rejects discovery reference escapes and extra scope or launch options before provider calls', async () => {
    const test = fixture();
    const identity: JobIdentityResolver = { discover: vi.fn(), resolve: vi.fn(), revalidate: vi.fn() };
    const host = await mount(test, 'source', undefined, undefined, undefined, { workspaceId: 'workspace-1' }, identity);
    for (const ref of [
      { source: 'elsewhere', key: definition.key },
      { source: 'repo', key: '../outside.yml' },
    ])
      await expect(host.admissions.requirements!(ref)).rejects.toThrow(/reference/i);
    for (const extra of [{ product: 'other' }, { assignments: { writer: 'ref' } }, { workspacePath: 'other' }])
      await expect(host.admissions.requirements!(definition, extra as never)).rejects.toThrow();
    expect(identity.discover).not.toHaveBeenCalled();
  });
  it.each(['', '   ', 42])('rejects invalid sessionName %j', (sessionName) => {
    expect(
      S.decodeUnknownResult(RunWorkflowInputSchema)({ workflowPath: definition.key, sessionName })._tag === 'Success',
    ).toBe(false);
  });

  it('runs a launch with sessionName in the launching session and creates no session for it', async () => {
    const test = fixture();
    writeFileSync(
      test.workflowPath,
      'name: Admission\nsessionConfig:\n  preset: dev\njobs:\n  check:\n    steps:\n      - run: "true"\n',
    );
    const create = vi.fn();
    const requestApi = vi.fn();
    const host = await mount(test, 'source', undefined, undefined, undefined, {
      sessionService: { create, close: vi.fn(), isLive: () => true } as never,
      requestApi,
    });
    const run = await host.launch.launch(definition, { sessionName: 'Release verification', name: 'release-run' });
    expect(run).toMatchObject({ ownerSessionId: 'source', runKey: 'release-run' });
    expect(create).not.toHaveBeenCalled();
    expect(requestApi).not.toHaveBeenCalled();
  });

  it('reconciles remote admission and resumes bounded observation after a session restart', async () => {
    const test = fixture();
    const target = { workspaceId: 'workspace', sessionId: 'owner', hostId: 'host', networkId: 'network' };
    const open = async () => {
      const host = await mount(test, target.sessionId, undefined, undefined, undefined, {
        workspaceId: target.workspaceId,
      });
      const { admissions } = host;
      return { host, ...admissions.destination({ target, authorize: async (_, op) => op === 'observe' }) };
    };
    const first = await open();
    const { requirements } = await first.host.admissions.requirements!(definition);
    const attemptId = 'remote';
    const input = {
      kind: 'workflow',
      placement: { mode: 'host', target },
      workspaceId: target.workspaceId,
      definition,
      revision: requirements.revision,
      attemptId,
    } as const;
    expect(await first.compatible(input)).toBe(true);
    expect(await first.commit({ ...input, revision: 'wrong' })).toMatchObject({
      state: 'rejected',
      reason: 'incompatible',
    });
    expect(await first.recover(attemptId)).toBeUndefined();
    const receipt = await first.commit(input);
    expect(receipt).toMatchObject({ state: 'registered', generation: 1, ref: { kind: 'workflow', target } });
    if (receipt.state !== 'registered' || receipt.ref.kind !== 'workflow') throw new Error('Expected workflow');
    const { run } = receipt.ref;
    await vi.waitFor(async () => expect((await first.host.runs.readState(run.runId))?.stage).toBe('completed'));
    const page = await first.runtime.observe({ attemptId, limit: 1 });
    expect(page.events).toHaveLength(1);
    expect(page.snapshot).toContain('completed');
    await first.host.close();
    const second = await open();
    expect(await second.recover(attemptId)).toEqual(receipt);
    expect(await test.registry.listRunEvidence()).toHaveLength(1);
    const next = await second.runtime.observe({ attemptId, cursor: page.cursor, limit: 1 });
    expect(next.snapshot).toBeUndefined();
    expect(next.events).toHaveLength(1);
    expect(next.events).not.toEqual(page.events);
    expect(await second.runtime.observe({ attemptId, cursor: 'expired', limit: 1 })).toEqual(page);
    await expect(
      second.runtime.control({ attemptId, action: 'pause', generation: 1, controlId: 'control' }),
    ).rejects.toThrow('unavailable');
  });

  it('reconciles a lost remote registration through both placement services after reopening all three SQLite stores', async () => {
    // Integration-only: load the approved placement source, not a second scheduler or a layer dependency.
    const placement = await import(
      fileURLToPath(
        new URL('../../../../../../packages/foundations/po-network/src/services/placement/index.ts', import.meta.url),
      )
    );
    const { replayDatabase } = await import(
      fileURLToPath(
        new URL('../../../../../../packages/foundations/po-network/tests/replayDatabase.ts', import.meta.url),
      )
    );
    const test = fixture();
    const host = { networkId: 'mesh', hostId: 'machine' };
    const target = { ...host, workspaceId: 'workspace', sessionId: 'source' };
    const attemptId = 'placed';
    const open = async (loseReceipt = false) => {
      const workflowStore = createTestWorkflowStore(join(test.directory, 'workflow.sqlite'));
      const sourceDb = await replayDatabase(join(test.directory, 'source.sqlite'));
      const destinationDb = await replayDatabase(join(test.directory, 'destination.sqlite'));
      const runtime = { ...test.runtime, workflowStore: () => workflowStore };
      const registry = new StoreWideRegistry(runtime, test.home);
      let closed = false;
      const closeStores = async () => {
        if (closed) return;
        closed = true;
        await Promise.all([sourceDb.close(), destinationDb.close(), closeTestWorkflowStore(workflowStore)]);
      };
      onTestFinished(closeStores);
      const mounted = await mount({ ...test, runtime, registry }, 'source', undefined, undefined, undefined, {
        workspaceId: target.workspaceId,
      });
      const authorize = vi.fn(async () => true);
      const native = mounted.admissions.destination({ target, authorize });
      const commit = vi.fn(async (input: ExecutionAdmission) => {
        const result = await native.commit(input);
        if (loseReceipt && result.state === 'registered') throw new Error('lost registration reply');
        return result;
      });
      const destination: Omit<RemoteExecutionService, 'probe'> = placement.createExecutionDestination({
        host,
        authority: 'verified-source',
        journal: await placement.createPlacementJournal(destinationDb, 'destination:verified-source'),
        authorize: async () => true,
        commit,
        recover: native.recover,
        runtime: native.runtime,
        gate: async (input: ExecutionAdmission) => ({
          authenticated: true,
          enrolled: true,
          member: true,
          workspace: true,
          providerConsent: true,
          operation: true,
          compatible: await native.compatible(input),
          capacity: true,
          approved: true,
        }),
      });
      const source: RemoteExecutionService = placement.createRemoteExecutionService({
        authority: 'session',
        journal: await placement.createPlacementJournal(sourceDb, 'source:session'),
        authorize: async () => true,
        candidates: async (input: ExecutionProbe) => ((await native.compatible(input)) ? [host] : []),
        destination: () => destination,
      });
      return {
        workflowStore,
        source,
        registry,
        authorize,
        commit,
        mounted,
        async close() {
          await mounted.close();
          await closeStores();
        },
      };
    };
    const first = await open(true);
    const { requirements } = await first.mounted.admissions.requirements!(definition);
    const probe = {
      kind: 'workflow',
      workspaceId: target.workspaceId,
      placement: { mode: 'host', target: host },
      definition,
      revision: requirements.revision,
    } as const;
    const input = { ...probe, attemptId };
    expect(await first.source.probe(probe)).toEqual([host]);
    expect(await first.source.probe({ ...probe, revision: 'stale' })).toEqual([]);
    expect(await first.source.admit(input)).toEqual({ state: 'pending', attemptId });
    const registered = await first.mounted.admissions.read(attemptId);
    if (registered?.state !== 'registered') throw new Error('Workflow did not register');
    await vi.waitFor(async () =>
      expect((await first.mounted.runs.readState(registered.run.runId))?.stage).toBe('completed'),
    );
    await first.close();
    const second = await open();
    const receipt = await second.source.read(attemptId);
    expect(receipt).toEqual({
      state: 'registered',
      attemptId,
      generation: 1,
      ref: { kind: 'workflow', target, run: registered.run },
    });
    expect(await second.source.admit(input)).toEqual(receipt);
    expect(second.commit).not.toHaveBeenCalled();
    expect(await second.registry.listRunEvidence()).toHaveLength(1);
    const page = await second.source.observe({ attemptId, limit: 1 });
    expect(page.events).toHaveLength(1);
    expect(page.snapshot).toContain('completed');
    // A real running workflow, terminated through both services. Re-delivery after restart
    // must find the durable control receipt instead of trying to stop a finished run.
    writeFileSync(test.workflowPath, 'name: Controlled\njobs:\n  check:\n    steps:\n      - run: "sleep 3"\n');
    const changed = await second.mounted.admissions.requirements!(definition);
    const live = await second.source.admit({ ...input, attemptId: 'live', revision: changed.requirements.revision });
    if (live.state !== 'registered' || live.ref.kind !== 'workflow') throw new Error('Missing live run');
    const liveRunId = live.ref.run.runId;
    const command = {
      attemptId: 'live',
      controlId: 'cancel-live',
      generation: live.generation,
      action: 'cancel',
    } as const;
    const before = await second.source.observe({ attemptId: 'live' });
    expect(before.snapshot).toContain('running');
    await expect(second.source.control({ ...command, generation: live.generation + 1 })).rejects.toThrow('unavailable');
    await second.source.control(command);
    await vi.waitFor(async () => expect((await second.mounted.runs.readState(liveRunId))?.stage).toBe('error'), {
      timeout: 5000,
    });
    expect((await second.source.observe({ attemptId: 'live', cursor: page.cursor })).snapshot).toContain('error');
    const stopped = await second.source.observe({ attemptId: 'live', cursor: before.cursor });
    expect(stopped.snapshot).toContain('error');
    await second.close();
    const third = await open();
    await third.source.control(command);
    expect(third.authorize).not.toHaveBeenCalled();
    await expect(third.source.control({ ...command, action: 'pause' })).rejects.toThrow('unavailable');
    const next = await third.source.observe({ attemptId, cursor: page.cursor, limit: 1 });
    expect(next.events).toHaveLength(1);
    expect(next.events).not.toEqual(page.events);
    expect(next.snapshot).toBeUndefined();
    expect(await third.source.observe({ attemptId, cursor: 'expired', limit: 1 })).toEqual(page);
    third.authorize.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(third.source.observe({ attemptId, cursor: page.cursor })).rejects.toThrow('unavailable');
    third.authorize.mockResolvedValue(false);
    await expect(third.source.observe({ attemptId, cursor: next.cursor })).rejects.toThrow('unavailable');
    await expect(
      third.source.control({ attemptId, controlId: 'stop', generation: 1, action: 'cancel' }),
    ).rejects.toThrow('unavailable');
    expect(await third.source.read('unseen')).toBeUndefined();
    expect(third.commit).not.toHaveBeenCalled();
    // Reusing the run key creates a new generation. A command with the original valid
    // receipt must not be delivered to that successor.
    const prior = await third.workflowStore.readRun(liveRunId);
    if (!prior) throw new Error('Missing cancelled run');
    const successor = await third.workflowStore.admitRun({
      authorityId: prior.authorityId,
      workspaceId: prior.workspaceId,
      ownerSessionId: prior.ownerSessionId,
      launcherSessionId: prior.ownerSessionId,
      runKey: prior.runKey,
      attemptId: 'successor',
      requestHash: 'successor',
      configuration: prior.configuration,
    });
    expect(successor).toMatchObject({ status: 'admitted', run: { generation: live.generation + 1 } });
    third.authorize.mockClear().mockResolvedValue(true);
    await expect(third.source.control({ ...command, controlId: 'stale-control' })).rejects.toThrow('unavailable');
    expect(third.authorize).toHaveBeenCalledOnce();
    await third.close();
  });

  it('fences a remote control before dispatching to the native owner', async () => {
    const test = fixture();
    const target = { workspaceId: 'workspace', sessionId: 'source', hostId: 'host', networkId: 'network' };
    const host = await mount(test, 'source', undefined, undefined, undefined, { workspaceId: target.workspaceId });
    const { admissions } = host;
    const authorize = vi.fn(async () => true);
    const { runtime } = admissions.destination({ target, authorize });
    const admission = { ...metadata(), ownerSessionId: 'source', binding: undefined };
    const run = await test.registry.createRun({
      displayName: 'control',
      dryRun: false,
      workflowPath: test.workflowPath,
      admission,
      env: { PO_SESSION_ID: 'source' },
    });
    const request = { attemptId: admission.attemptId, action: 'pause', generation: 1, controlId: 'pause' } as const;
    await expect(runtime.control({ ...request, generation: 2 })).rejects.toThrow('unavailable');
    expect((await test.registry.readRunRecordById(run.runId)).executionState).not.toBe('pause_requested');
    authorize.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(runtime.control(request)).rejects.toThrow('unavailable');
    expect((await test.registry.readRunRecordById(run.runId)).executionState).not.toBe('pause_requested');
    await runtime.control(request);
    expect((await test.registry.readRunRecordById(run.runId)).executionState).toBe('pause_requested');
    const paused = await test.registry.readRunRecordById(run.runId);
    await test.registry.updateExecutionState(run, 'paused', paused.executionCursor!);
    await runtime.control({ ...request, action: 'resume', controlId: 'resume' });
    expect((await test.registry.readRunRecordById(run.runId)).executionState).toBe('resume_requested');
    await expect(
      runtime.control({ ...request, action: 'steer', message: 'hello', controlId: 'steer' }),
    ).rejects.toThrow('Remote steering is not permitted');
    await runtime.control({ ...request, action: 'cancel', controlId: 'cancel' });
    expect(authorize).toHaveBeenLastCalledWith(
      expect.objectContaining({ runId: run.runId }),
      expect.objectContaining({ action: 'cancel' }),
    );
  });

  it('refuses a shell-dependent remote probe without storage effects on a shell-less host', async () => {
    const test = fixture();
    const target = { workspaceId: 'workspace', sessionId: 'source', hostId: 'host', networkId: 'network' };
    const host = await mount(
      { ...test, runtime: { ...test.runtime, shell: undefined } },
      'source',
      undefined,
      undefined,
      undefined,
      { workspaceId: target.workspaceId },
    );
    const { admissions } = host;
    const { requirements } = await admissions.requirements!(definition);
    const { compatible } = admissions.destination({ target, authorize: async () => true });
    expect(
      await compatible({
        kind: 'workflow',
        workspaceId: target.workspaceId,
        placement: { mode: 'auto' },
        definition,
        revision: requirements.revision,
      }),
    ).toBe(false);
    expect(await test.registry.listRunEvidence()).toEqual([]);
  });

  it('exposes real scope capability, validates without writing, registers once in parallel and rejects changed requests', async () => {
    const test = fixture();
    const host = await mount(test, 'owner');
    const before = await test.registry.listRuns();
    const validation = await host.admissions.validate({ kind: 'launch', definition });
    expect(validation.errors).toEqual([]);
    expect(await test.registry.listRuns()).toEqual(before);
    const results = await Promise.all([
      host.admissions.launch('parallel', definition),
      host.admissions.launch('parallel', { key: definition.key, source: 'repo' }),
    ]);
    expect(results.map((result) => result.admissionId)[0]).toBe(results[1]!.admissionId);
    const receipt = await host.admissions.read('parallel');
    expect(receipt?.state).toBe('registered');
    expect(await test.registry.listRunEvidence()).toHaveLength(1);
    await expect(host.admissions.launch('parallel', definition, { prompt: 'different' })).rejects.toThrow(
      'different request',
    );
    const sibling = await mount(test, 'sibling', host.services);
    expect(await sibling.admissions.read('parallel')).toBeUndefined();
    if (receipt?.state !== 'registered') throw new Error('Expected registration');
    expect(await sibling.runs.readState(receipt.run.runId)).toBeUndefined();
    await vi.waitFor(async () => expect((await host.runs.readState(receipt.run.runId))?.stage).toBe('completed'));
    await host.close();
    const remounted = await mount(test, 'owner');
    expect(await remounted.admissions.read('parallel')).toMatchObject({ state: 'registered', run: receipt.run });
    const listener = vi.fn();
    const stop = remounted.runs.subscribe(receipt.run.runId, listener);
    await vi.waitFor(() =>
      expect(listener).toHaveBeenCalledWith(expect.objectContaining({ stage: 'completed', outcome: 'success' })),
    );
    stop();
  });

  it('reconciles actual createRun after setup fails before onRegistered or response', async () => {
    const test = fixture();
    const runner = createEmbeddedRunWorkflowService({ runtime: test.runtime, registry: test.registry }, logger);
    const registered = vi.fn();
    // A declared run-directory file cannot be materialized below a regular file.
    writeFileSync(
      test.workflowPath,
      'name: Failure\nrun-directory:\n  description: fixture\n  entries:\n    - path: parent/child\n      kind: file\n      description: fixture\njobs:\n  check:\n    steps:\n      - run: "true"\n',
    );
    const create = test.registry.createRun.bind(test.registry);
    vi.spyOn(test.registry, 'createRun').mockImplementation(async (input) => {
      const run = await create(input);
      writeFileSync(join(run.runDir, 'parent'), 'not a directory');
      return run;
    });
    const failures = vi.fn();
    const admissions = createWorkflowAdmissions({
      sessionId: 'source',
      journal: test.registry,
      registries: async () => [test.registry],
      validate: async () => ({ errors: [], warnings: [], deferred: [] }),
      registerPolicy: () => ({ dispose() {} }),
      reportFailure: failures,
      execute: async (_request, admission) => {
        await runner.run({ workflowPath: test.workflowPath, admission, onRegistered: registered });
      },
    });
    const result = await admissions.launch('lost-response', definition);
    expect(result.state).toBe('registered');
    expect(registered).not.toHaveBeenCalled();
    expect(failures).toHaveBeenCalled();
    expect(await admissions.read('lost-response')).toEqual(result);
    const count = (await test.registry.listRunEvidence()).length;
    await admissions.launch('lost-response', definition);
    expect((await test.registry.listRunEvidence()).length).toBe(count);
  });

  it('reserves canonical request hashes in attempt order before validation', async () => {
    const test = fixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reserve = vi.spyOn(test.registry, 'reserveAdmission');
    const validate = vi.fn(async () => ({ errors: [], warnings: [], deferred: [] }));
    const sha256Hex = vi.fn(async (bytes: Uint8Array) => workflowSha256({}, bytes));
    sha256Hex.mockImplementationOnce(async (bytes) => {
      await gate;
      return workflowSha256({}, bytes);
    });
    const admissions = createWorkflowAdmissions({
      sessionId: 'source',
      journal: test.registry,
      registries: async () => [test.registry],
      sha256Hex,
      validate,
      registerPolicy: () => ({ dispose() {} }),
      reportFailure: vi.fn(),
      execute: vi.fn(),
    });
    await expect(admissions.launch('', definition)).rejects.toThrow('Invalid workflow attempt');
    expect(sha256Hex).not.toHaveBeenCalled();
    const first = admissions.launch('same', definition);
    const later = admissions.launch('same', { ...definition, key: 'other.workflow.yml' });
    await Promise.resolve();
    expect(sha256Hex).toHaveBeenCalledOnce();
    expect(reserve).not.toHaveBeenCalled();
    expect(validate).not.toHaveBeenCalled();
    release();
    await Promise.all([first, expect(later).rejects.toThrow('different request')]);
    expect(reserve.mock.calls[0][0].requestHash).toBe(
      '4765122d104a58529d11900e431220a0e017da130dd5fcb2591c5995fd2ad6af',
    );
    expect(validate).toHaveBeenCalledOnce();
  });

  it('keeps unknown handoffs pending across remount and validation rejection distinct', async () => {
    const test = fixture();
    const execute = vi.fn(async () => {
      throw new Error('lost handoff');
    });
    const options = {
      sessionId: 'source',
      journal: test.registry,
      registries: async () => [test.registry],
      validate: async () => ({ errors: [], warnings: [], deferred: [] }),
      registerPolicy: () => ({ dispose() {} }),
      reportFailure: vi.fn(),
      execute,
    };
    expect((await createWorkflowAdmissions(options).launch('unknown', definition)).state).toBe('pending');
    expect((await createWorkflowAdmissions(options).launch('unknown', definition)).state).toBe('pending');
    expect(execute).toHaveBeenCalledOnce();
    const rejected = createWorkflowAdmissions({
      ...options,
      validate: async () => ({ errors: [{ code: 'required', message: 'Missing input' }], warnings: [], deferred: [] }),
    });
    expect(await rejected.launch('invalid', definition)).toMatchObject({
      state: 'rejected',
      errors: ['Missing input'],
    });
    expect(execute).toHaveBeenCalledOnce();
  });

  it('blocks missing coordinator before setup, workflow post, or any step executes', async () => {
    const test = fixture();
    writeFileSync(
      test.workflowPath,
      'name: Managed\npost:\n  steps:\n    - run: "touch forbidden-post"\njobs:\n  check:\n    steps:\n      - run: "touch forbidden-work"\n',
    );
    const execute = vi.fn();
    const runner = createEmbeddedRunWorkflowService(
      { runtime: test.runtime, registry: test.registry, stepExecutor: { command: execute } },
      logger,
    );
    await expect(runner.run({ workflowPath: test.workflowPath, admission: metadata() })).rejects.toThrow('coordinator');
    expect(execute).not.toHaveBeenCalled();
    const records = await test.registry.listRunEvidence();
    expect(records).toHaveLength(1);
    expect(records[0]?.admission?.ready).toBe(false);
    expect(records[0]?.stage).toBe('error');
  });

  it('persists policy epochs and trusted env, then fences stale owner/run responses', async () => {
    const test = fixture();
    const services = createWorkflowServices();
    const requests: PoWorkflowExecutionPolicyRequest[] = [];
    services.registerPolicy(
      'source',
      'claims',
      async (request) => {
        requests.push(request);
        return { environment: { CLAIM_ID: request.binding.epoch.operationId } };
      },
      { environmentKeys: ['CLAIM_ID'] },
    );
    const registry = new WorkflowRegistryService(
      { ...test.runtime, beforeWorkflowExecution: services.beforeExecution },
      test.home,
    );
    const admission = metadata();
    const run = await registry.createRun({
      displayName: 'epoch',
      dryRun: false,
      workflowPath: test.workflowPath,
      admission,
    });
    const first = await registry.authorizeExecution(run);
    await registry.requestPause(run.workspace, run.runKey, undefined, run.runId);
    await registry.updateExecutionState(run, 'paused', { ...first.executionCursor!, resumeMode: 'continue-next' });
    await registry.requestResume(run.workspace, run.runKey, run.runId);
    const next = await registry.authorizeExecution(run, true);
    expect(next.runId).toBe(first.runId);
    expect(next.executionCursor?.executionGeneration).toBe(first.executionCursor?.executionGeneration);
    expect(next.admission?.binding?.epoch.operationId).not.toBe(first.admission?.binding?.epoch.operationId);
    expect(next.env?.CLAIM_ID).toBe(requests[1]?.binding.epoch.operationId);
    expect(requests[0]?.binding.epoch.operationId).toBe(first.admission?.binding?.epoch.operationId);
    const frozen = await registry.finalizeRun(run, { stage: 'completed', outcome: 'success' });
    await registry.createRun({ displayName: 'epoch', dryRun: false, workflowPath: test.workflowPath });
    await expect(registry.authorizeExecution(run)).rejects.toThrow('generation changed');
    expect(await new WorkflowRegistryService(test.runtime, test.home).readRunEvidence(frozen.runId)).toMatchObject({
      stage: 'completed',
      outcome: 'success',
      admission: next.admission,
    });
  });

  it.each([
    { reason: 'recover', source: 'repo' },
    { reason: 'startup', source: 'repo' },
    { reason: 'recover', source: 'org' },
  ] as const)('gates $reason with a fresh persisted epoch and saved $source bindings', async ({ reason, source }) => {
    const test = fixture();
    const library = join(test.directory, 'stored');
    const stored = source === 'org';
    if (stored) mkdirSync(library);
    const workflowPath = stored ? join(library, definition.key) : test.workflowPath;
    if (stored)
      writeFileSync(workflowPath, 'name: Stored admission\njobs:\n  check:\n    steps:\n      - run: "true"\n');
    const baseRuntime: WorkflowRuntimeContext = stored
      ? { ...test.runtime, library: [{ source, directory: library }] }
      : test.runtime;
    const workflow = await new WorkflowParserService(baseRuntime).parseWorkflowFile(workflowPath);
    const configuration = stored ? { workflow, revision: workflowDefinitionRevision(workflow) } : undefined;
    const admission = metadata();
    const run = await test.registry.createRun({
      displayName: 'replay',
      dryRun: false,
      workflowPath,
      configuration,
      admission,
      env: { PO_SESSION_ID: 'owner', SAVED: 'environment' },
      inputs: { saved: 'input' },
      prompt: 'approved prompt',
    });
    await test.registry.updateExecutionCursor(run, { job: 'check', phase: 'job' });
    await test.registry.markResumable(run, 'host_shutdown');
    await test.registry.finalizeRun(run, { stage: 'error', outcome: 'interrupted', failedJob: 'check' });
    if (stored) rmSync(workflowPath);
    const requests: PoWorkflowExecutionPolicyRequest[] = [];
    const runtime = {
      ...baseRuntime,
      beforeWorkflowExecution: async (request: PoWorkflowExecutionPolicyRequest) => {
        requests.push(request);
        return { environment: { CLAIM_ID: 'replacement' } };
      },
    };
    const registry = new WorkflowRegistryService(runtime, test.home);
    const runner = createEmbeddedRunWorkflowService({ runtime, registry }, logger);
    const recovery = new RecoverWorkflowService(runtime, registry, runner, undefined, undefined, {
      reason,
      expectedRunId: run.runId,
    });
    const prepared = await recovery.prepareRecovery({ workspace: run.workspace, runKey: run.runKey });
    expect(prepared).toMatchObject({
      inputs: { saved: 'input' },
      env: { SAVED: 'environment' },
      prompt: 'approved prompt',
    });
    await expect(
      recovery.recoverForSession({ workspace: run.workspace, runKey: run.runKey }, 'intruder'),
    ).rejects.toThrow('original owner');
    if (reason === 'startup')
      await resumeRuns(registry, 'owner', {
        recover: async (target) => {
          await recovery.recoverForSession(target, 'owner');
          return { content: [] };
        },
      });
    else await recovery.recoverForSession({ workspace: run.workspace, runKey: run.runKey }, 'owner');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.reason).toBe(reason);
    expect(requests[0]?.ownerSessionId).toBe('owner');
    expect(requests[0]?.launcherSessionId).toBe('source');
    expect(requests[0]?.binding.epoch.operationId).not.toBe(admission.binding?.epoch.operationId);
    expect(requests[0]?.run).toMatchObject({
      ownerSessionId: 'owner',
      runKey: run.runKey,
      registryWorkspace: run.workspace,
    });
    expect(requests[0]?.run?.runId).not.toBe(run.runId);
    expect(await registry.readRunEvidence(requests[0]!.run!.runId)).toBeDefined();
    expect(await registry.readRunEvidence(run.runId)).toMatchObject({ stage: 'error', outcome: 'interrupted' });
    if (stored) {
      expect(existsSync(workflowPath)).toBe(false);
      expect(await registry.readRunEvidence(requests[0]!.run!.runId)).toMatchObject({ configuration });
    }
  });

  it.each(['replay', 'protected'] as const)(
    'gates paused %s continuation even when run and generation are unchanged',
    async (pausePolicy) => {
      const test = fixture();
      const admission = metadata();
      const requests: PoWorkflowExecutionPolicyRequest[] = [];
      const runtime = {
        ...test.runtime,
        beforeWorkflowExecution: async (request: PoWorkflowExecutionPolicyRequest) => {
          requests.push(request);
          return { environment: { CLAIM_ID: 'new-claim' } };
        },
      };
      const registry = new WorkflowRegistryService(runtime, test.home);
      const run = await registry.createRun({
        displayName: 'paused',
        dryRun: false,
        workflowPath: test.workflowPath,
        admission,
      });
      await registry.authorizeExecution(run);
      await registry.requestPause(run.workspace, run.runKey, undefined, run.runId);
      const stepRunner = new StepRunnerService(runtime, new WorkflowParserService(runtime), logger, undefined, false);
      const context = {
        inputs: new Map(),
        matrix: {},
        secrets: new Map(),
        env: { WORKFLOW_RUN_DIR: run.runDir, WORKFLOW_RUN_ID: run.runId, CLAIM_ID: 'old-claim' },
      };
      const pending = stepRunner.runStep(
        {
          name: 'paused',
          run: 'test "$CLAIM_ID" = new-claim',
          env: { CLAIM_ID: 'yaml-cannot-retarget' },
          'pause-policy': pausePolicy,
        },
        context,
        { dryRun: false, continueOnError: false, workflowDir: test.directory, run: { registry, handle: run } },
      );
      await vi.waitFor(async () => expect((await registry.readRunRecordById(run.runId)).executionState).toBe('paused'));
      const paused = await registry.readRunRecordById(run.runId);
      await registry.requestResume(run.workspace, run.runKey, run.runId);
      expect(await pending).toBe(true);
      const resumed = await registry.readRunRecordById(run.runId);
      expect(resumed.runId).toBe(paused.runId);
      expect(resumed.admission?.binding?.epoch.operationId).not.toBe(paused.admission?.binding?.epoch.operationId);
      expect(requests.at(-1)?.reason).toBe('resume');
      if (pausePolicy === 'protected')
        expect(resumed.executionCursor?.executionGeneration).toBe(paused.executionCursor?.executionGeneration);
    },
  );
  it('keeps a dispatcher source subscribed through owner progress and terminal publishes without polling', async () => {
    const test = fixture();
    writeFileSync(test.workflowPath, 'name: Delegated\njobs:\n  check:\n    steps:\n      - run: "sleep 0.3"\n');
    const owner = await mount(test, 'owner');
    const source = await mount(test, 'source', owner.services, {
      ...test.runtime.baseEnvironment,
      PI_SUBAGENT_CHILD_AGENT: 'agiflow-dispatcher',
      PI_SUBAGENT_PARENT_SESSION: 'owner',
    });
    const sibling = await mount(test, 'sibling', owner.services);
    const policy = vi.fn(async () => undefined);
    source.admissions.registerPolicy('claims', policy, { environmentKeys: [] });
    const receipt = await source.admissions.launch('delegated', definition, {
      policy: { coordinator: 'claims', key: 'local-intent' },
    });
    if (receipt.state !== 'registered') throw new Error('Expected delegated registration');
    expect(receipt.run.ownerSessionId).toBe('owner');
    const listener = vi.fn();
    const denied = vi.fn();
    const stop = source.runs.subscribe(receipt.run.runId, listener);
    const stopDenied = sibling.runs.subscribe(receipt.run.runId, denied);
    await vi.waitFor(
      () =>
        expect(listener).toHaveBeenCalledWith(
          expect.objectContaining({ stage: 'completed', outcome: 'success', binding: receipt.binding }),
        ),
      { timeout: 3000 },
    );
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ stage: 'running', binding: receipt.binding }));
    expect(denied).not.toHaveBeenCalled();
    expect(await sibling.runs.readState(receipt.run.runId)).toBeUndefined();
    expect(policy).toHaveBeenCalledOnce();
    stop();
    stopDenied();
  });

  it('settles a delegated bound run in the launcher session, which holds the coordinator', async () => {
    const test = fixture();
    const subscriptions = vi.spyOn(test.directEvents, 'subscribe');
    const owner = await mount(test, 'owner');
    const source = await mount(test, 'source', owner.services, {
      ...test.runtime.baseEnvironment,
      PI_SUBAGENT_CHILD_AGENT: 'agiflow-dispatcher',
      PI_SUBAGENT_PARENT_SESSION: 'owner',
    });
    const settle = vi.fn(async () => undefined);
    source.admissions.registerPolicy('claims', async () => undefined, { environmentKeys: [], settle });
    const receipt = await source.admissions.launch('settled', definition, {
      policy: { coordinator: 'claims', key: 'local-intent' },
    });
    if (receipt.state !== 'registered') throw new Error('Expected delegated registration');
    expect(subscriptions).toHaveBeenCalledWith('workflow_runs', 'owner', expect.any(Function));
    await vi.waitFor(() => expect(settle).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(settle).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'success',
        run: receipt.run,
        binding: receipt.binding,
        launcherSessionId: 'source',
        ownerSessionId: 'owner',
      }),
    );
    await vi.waitFor(async () =>
      expect((await test.registry.readRunEvidence(receipt.run.runId))?.admission?.settlement).toMatchObject({
        outcome: 'success',
        delivered: true,
      }),
    );
  });

  it.each(['same', 'replacement'] as const)(
    'retains a session policy and settlement hook after %s registry remount',
    async (kind) => {
      const test = fixture();
      const source = await mount(test, 'source');
      const policy = vi.fn(async () => ({ environment: { CLAIM_ID: 'retained' } }));
      const settle = vi.fn(async () => undefined);
      const handle = source.admissions.registerPolicy('claims', policy, { environmentKeys: ['CLAIM_ID'], settle });
      const replacement = kind === 'same' ? source.services : createWorkflowServices({ policyTable: test.policyTable });
      if (kind === 'replacement') replacement.register({ source: 'repo', directory: test.directory });

      await source.replaceServices(replacement);
      const receipt = await source.admissions.launch('after-workspace-reload', definition, {
        policy: { coordinator: 'claims', key: 'local-intent' },
      });
      if (receipt.state !== 'registered') throw new Error('Expected registration');
      await vi.waitFor(async () => {
        expect(['completed', 'error']).toContain((await source.runs.readState(receipt.run.runId))?.stage);
      });
      const record = await test.registry.readRunEvidence(receipt.run.runId);
      expect(record?.errorMessage).toBeUndefined();
      expect(record?.outcome).toBe('success');
      expect(record?.env?.CLAIM_ID).toBe('retained');
      expect(policy).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(settle).toHaveBeenCalledOnce());
      expect(settle).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success', run: receipt.run }));
      handle.dispose();
      const request = {
        binding: receipt.binding!,
        reason: 'launch' as const,
        ownerSessionId: 'source',
        launcherSessionId: 'source',
        run: receipt.run,
        signal: new AbortController().signal,
      };
      await expect(replacement.beforeExecution(request)).rejects.toThrow('source session');
      await expect(source.services.beforeExecution(request)).rejects.toThrow('source session');
      expect(await replacement.settle({ ...request, outcome: 'success' })).toBe('unavailable');
      const next = vi.fn(async () => undefined);
      source.admissions.registerPolicy('claims', next, { environmentKeys: [] });
      handle.dispose();
      await replacement.beforeExecution(request);
      expect(next).toHaveBeenCalledOnce();
      await source.close();
      await expect(replacement.beforeExecution(request)).rejects.toThrow('source session');
    },
  );

  it('keeps the newest coordinator when a remounted plugin registers before the one it replaces disposes', async () => {
    const test = fixture();
    const source = await mount(test, 'source');
    const stale = vi.fn(async () => undefined);
    const replaced = source.admissions.registerPolicy('claims', stale, { environmentKeys: [] });
    const policy = vi.fn(async () => undefined);
    source.admissions.registerPolicy('claims', policy, { environmentKeys: [] });
    replaced.dispose();
    const receipt = await source.admissions.launch('remounted-plugin', definition, {
      policy: { coordinator: 'claims', key: 'local-intent' },
    });
    if (receipt.state !== 'registered') throw new Error('Expected registration');
    await vi.waitFor(async () => {
      expect((await test.registry.readRunEvidence(receipt.run.runId))?.outcome).toBe('success');
    });
    expect(policy).toHaveBeenCalledOnce();
    expect(stale).not.toHaveBeenCalled();
  });

  it('does not resurrect a policy disposed while the workspace registry is detached', async () => {
    const test = fixture();
    const source = await mount(test, 'source');
    const policy = vi.fn(async () => undefined);
    const handle = source.admissions.registerPolicy('claims', policy, { environmentKeys: [] });
    const replacement = createWorkflowServices({ policyTable: test.policyTable });
    replacement.register({ source: 'repo', directory: test.directory });
    await source.replaceServices(replacement, () => handle.dispose());
    const receipt = await source.admissions.launch('disposed-during-reload', definition, {
      policy: { coordinator: 'claims', key: 'local-intent' },
    });
    if (receipt.state !== 'registered') throw new Error('Expected registration');
    await vi.waitFor(async () => {
      expect((await test.registry.readRunEvidence(receipt.run.runId))?.errorMessage).toContain('source session');
    });
    expect(policy).not.toHaveBeenCalled();
  });

  it('binds a coordinator registered while the workspace registry is detached once it attaches', async () => {
    const test = fixture();
    const source = await mount(test, 'source');
    const policy = vi.fn(async () => undefined);
    const replacement = createWorkflowServices({ policyTable: test.policyTable });
    replacement.register({ source: 'repo', directory: test.directory });
    await source.replaceServices(replacement, () => {
      source.admissions.registerPolicy('claims', policy, { environmentKeys: [] });
    });
    const receipt = await source.admissions.launch('registered-while-detached', definition, {
      policy: { coordinator: 'claims', key: 'local-intent' },
    });
    if (receipt.state !== 'registered') throw new Error('Expected registration');
    await vi.waitFor(async () => {
      expect((await test.registry.readRunEvidence(receipt.run.runId))?.outcome).toBe('success');
    });
    expect(policy).toHaveBeenCalledOnce();
  });

  it('keeps a coordinator registered while the host is still applying its selection', async () => {
    const test = fixture();
    const source = await mount(test, 'source');
    const policy = vi.fn(async () => undefined);
    // Plugins register while mounting, when every contribution leaves dispatch blocked until the next apply.
    const dispatch = vi.mocked(source.host.assertActive).mockImplementation(() => {
      throw new Error('Headless dispatch is blocked until selection is coherently applied');
    });
    source.admissions.registerPolicy('claims', policy, { environmentKeys: [] });
    dispatch.mockReset();
    const receipt = await source.admissions.launch('registered-while-applying', definition, {
      policy: { coordinator: 'claims', key: 'local-intent' },
    });
    if (receipt.state !== 'registered') throw new Error('Expected registration');
    await vi.waitFor(async () => {
      expect((await test.registry.readRunEvidence(receipt.run.runId))?.outcome).toBe('success');
    });
    expect(policy).toHaveBeenCalledOnce();
  });
  it('keeps the session owner and coordinator when a reloaded session runtime mounts before the old one closes', async () => {
    const test = fixture();
    const services = createWorkflowServices();
    const previous = await mount(test, 'source', services);
    previous.admissions.registerPolicy('claims', async () => undefined, { environmentKeys: [] });
    const reloaded = await mount(test, 'source', services);
    const policy = vi.fn(async () => undefined);
    reloaded.admissions.registerPolicy('claims', policy, { environmentKeys: [] });
    await previous.close();
    const receipt = await reloaded.admissions.launch('reloaded-session', definition, {
      policy: { coordinator: 'claims', key: 'local-intent' },
    });
    if (receipt.state !== 'registered') throw new Error('Expected registration');
    await vi.waitFor(async () => {
      expect((await test.registry.readRunEvidence(receipt.run.runId))?.outcome).toBe('success');
    });
    expect(policy).toHaveBeenCalledOnce();
  });

  it('redelivers owed settlement after workspace registry replacement without coordinator reregistration', async () => {
    const test = fixture();
    const source = await mount(test, 'source');
    let available = false;
    const settle = vi.fn(async () => {
      if (!available) throw new Error('coordinator busy');
    });
    source.admissions.registerPolicy('claims', async () => undefined, { environmentKeys: [], settle });
    const receipt = await source.admissions.launch('settlement-after-reload', definition, {
      policy: { coordinator: 'claims', key: 'local-intent' },
    });
    if (receipt.state !== 'registered') throw new Error('Expected registration');
    await vi.waitFor(() => expect(settle).toHaveBeenCalled());
    expect((await test.registry.readRunEvidence(receipt.run.runId))?.admission?.settlement?.delivered).not.toBe(true);
    const replacement = createWorkflowServices({ policyTable: test.policyTable });
    replacement.register({ source: 'repo', directory: test.directory });
    await source.replaceServices(replacement, () => {
      available = true;
    });
    await vi.waitFor(async () => {
      expect((await test.registry.readRunEvidence(receipt.run.runId))?.admission?.settlement?.delivered).toBe(true);
    });
    expect(settle.mock.calls.length).toBeGreaterThan(1);
  });

  it('replays a settlement the coordinator failed to take once it registers again', async () => {
    const test = fixture();
    const source = await mount(test, 'source');
    const settle = vi.fn<(request: PoWorkflowSettlementRequest) => Promise<void>>(async () => {
      throw new Error('coordinator busy');
    });
    const handle = source.admissions.registerPolicy('claims', async () => undefined, {
      environmentKeys: [],
      settle,
    });
    const receipt = await source.admissions.launch('replayed', definition, {
      policy: { coordinator: 'claims', key: 'local-intent' },
    });
    if (receipt.state !== 'registered') throw new Error('Expected registration');
    await vi.waitFor(() => expect(settle).toHaveBeenCalled(), { timeout: 5000 });
    expect((await test.registry.readRunEvidence(receipt.run.runId))?.admission?.settlement?.delivered).not.toBe(true);
    handle.dispose();
    const remounted = vi.fn(async () => undefined);
    source.admissions.registerPolicy('claims', async () => undefined, { environmentKeys: [], settle: remounted });
    await vi.waitFor(() =>
      expect(remounted).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success', run: receipt.run })),
    );
    await vi.waitFor(async () =>
      expect((await test.registry.readRunEvidence(receipt.run.runId))?.admission?.settlement?.delivered).toBe(true),
    );
  });
  it('keeps a cursor write from another registry instance made while epoch policy is pending', async () => {
    const test = fixture();
    const entered = deferred();
    const release = deferred();
    const runtime = {
      ...test.runtime,
      beforeWorkflowExecution: async () => {
        entered.resolve();
        await release.promise;
        return { environment: { CLAIM_ID: 'new' } };
      },
    };
    const registry = new WorkflowRegistryService(runtime, test.home);
    const other = new WorkflowRegistryService(runtime, test.home);
    const run = await registry.createRun({
      displayName: 'serialized',
      dryRun: false,
      workflowPath: test.workflowPath,
      admission: metadata(),
    });
    const pending = registry.authorizeExecution(run);
    await entered.promise;
    await other.updateExecutionCursor(run, { phase: 'concurrent-cursor' });
    release.resolve();
    await pending;
    expect(await registry.readRunRecordById(run.runId)).toMatchObject({
      executionCursor: { phase: 'concurrent-cursor' },
      env: { CLAIM_ID: 'new' },
      admission: { ready: true },
    });
  });

  it.each(['stop', 'request', 'generation'] as const)(
    'does not acknowledge or publish an awaited resume after %s changes',
    async (change) => {
      const test = fixture();
      const entered = deferred();
      const release = deferred();
      const runtime = {
        ...test.runtime,
        beforeWorkflowExecution: async (request: PoWorkflowExecutionPolicyRequest) => {
          if (request.reason === 'resume') {
            entered.resolve();
            await release.promise;
          }
          return { environment: { CLAIM_ID: request.reason } };
        },
      };
      const registry = new WorkflowRegistryService(runtime, test.home);
      const other = new WorkflowRegistryService(runtime, test.home);
      const run = await registry.createRun({
        displayName: 'fenced',
        dryRun: false,
        workflowPath: test.workflowPath,
        admission: metadata(),
      });
      const first = await registry.authorizeExecution(run);
      await registry.requestPause(run.workspace, run.runKey, undefined, run.runId);
      await registry.updateExecutionState(run, 'paused', { ...first.executionCursor!, resumeMode: 'continue-next' });
      await registry.requestResume(run.workspace, run.runKey, run.runId);
      const pending = registry.authorizeExecution(run, true).then(
        () => undefined,
        (error: unknown) => error,
      );
      await entered.promise;
      let current = run;
      if (change === 'stop') await other.requestStop(run.workspace, run.runKey, 'person stopped', run.runId);
      else if (change === 'request') {
        await patchRunState(other, run.runId, (state) => {
          state.pause = { ...(state.pause as Record<string, unknown>), requestId: randomUUID() };
        });
      } else {
        await other.finalizeRun(run, { stage: 'completed', outcome: 'success' });
        current = await other.createRun({
          displayName: 'fenced',
          dryRun: false,
          workflowPath: test.workflowPath,
          admission: metadata(),
        });
      }
      const before = await other.readRunRecordById(current.runId);
      release.resolve();
      expect(await pending).toBeInstanceOf(Error);
      expect(await other.readRunRecordById(current.runId)).toEqual(before);
      expect(before.env?.CLAIM_ID).not.toBe('resume');
    },
  );
  it('rehydrates a new same-run operation and terminal replay without borrowing an old cached outcome', async () => {
    const test = fixture();
    const host = await mount(test, 'owner');
    const registry = new WorkflowRegistryService(
      { ...test.runtime, beforeWorkflowExecution: async () => undefined },
      test.home,
    );
    const run = await registry.createRun({
      displayName: 'coherent',
      dryRun: false,
      workflowPath: test.workflowPath,
      admission: metadata(),
      configuration: { revision: 'fixture', workflow: { name: 'Admission', jobs: {} } },
    });
    const first = await registry.authorizeExecution(run);
    const stateA = await host.runs.readState(run.runId);
    expect(stateA?.binding).toEqual(first.admission?.binding);
    // A delayed terminal projection is retained whole, never combined with a later config epoch.
    const terminalA = { ...stateA!, stage: 'completed' as const, outcome: 'success' as const };
    await registry.requestPause(run.workspace, run.runKey, undefined, run.runId);
    await registry.updateExecutionState(run, 'paused', { ...first.executionCursor!, resumeMode: 'continue-next' });
    await registry.requestResume(run.workspace, run.runKey, run.runId);
    const second = await registry.authorizeExecution(run, true);
    expect(second.executionCursor?.executionGeneration).toBe(first.executionCursor?.executionGeneration);
    expect(second.admission?.binding).not.toEqual(first.admission?.binding);
    // Inject the delayed projection after awaited registry IO so the owner's background
    // snapshot cannot replace this fixture before the synchronous subscription assertion.
    host.services.update('owner', terminalA, 'source');
    const listener = vi.fn();
    const stop = host.runs.subscribe(run.runId, listener);
    expect(listener).toHaveBeenLastCalledWith(terminalA);
    expect((await host.runs.readConfig(run.runId))?.revision).toBe('fixture');
    expect(await host.runs.readState(run.runId)).toMatchObject({
      stage: 'running',
      binding: second.admission?.binding,
    });
    expect((await host.runs.readState(run.runId))?.outcome).toBeUndefined();
    await registry.finalizeRun(run, { stage: 'completed', outcome: 'success' });
    expect(await host.runs.readState(run.runId)).toMatchObject({
      stage: 'completed',
      outcome: 'success',
      binding: second.admission?.binding,
    });
    stop();
    await host.close();
    const remounted = await mount(test, 'owner');
    const terminal = vi.fn();
    const stopTerminal = remounted.runs.subscribe(run.runId, terminal);
    await vi.waitFor(() =>
      expect(terminal).toHaveBeenCalledWith(
        expect.objectContaining({ stage: 'completed', outcome: 'success', binding: second.admission?.binding }),
      ),
    );
    stopTerminal();
  });
});

describe('targeted workflow admissions', () => {
  const policy = { coordinator: 'claims', key: 'local-intent' };
  /** A second checkout of the same repository, as an isolating launcher would spawn. */
  function checkout(body: string) {
    const root = mkdtempSync(join(tmpdir(), 'workflow-target-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(join(root, definition.key), body);
    return root;
  }

  it('runs the launcher copy pinned in the target checkout as its owner, keeping launcher, policy and attempt', async () => {
    const test = fixture();
    const source = await mount(test, 'source');
    writeFileSync(
      test.workflowPath,
      'name: Targeted\npost:\n  steps:\n    - run: \'touch "$WORKFLOW_RUN_DIR/post-$WORKFLOW_OUTCOME"\'\njobs:\n  check:\n    steps:\n      - run: "true"\n',
    );
    // The target checkout's own copy is stale; running it would fail and leave no post marker.
    const root = checkout('name: Stale\njobs:\n  check:\n    steps:\n      - run: "false"\n');
    await mount(test, 'target', source.services, test.runtime.baseEnvironment, root);
    const coordinator = vi.fn(async () => undefined);
    const settle = vi.fn(async () => undefined);
    source.admissions.registerPolicy('claims', coordinator, { environmentKeys: [], settle });
    const before = (await test.registry.listRunEvidence()).length;
    const receipt = await source.admissions.launch('targeted', definition, { policy, targetSessionId: 'target' });
    if (receipt.state !== 'registered') throw new Error('Expected targeted registration');
    expect(receipt.run.ownerSessionId).toBe('target');
    expect(await source.admissions.launch('targeted', definition, { policy, targetSessionId: 'target' })).toEqual(
      receipt,
    );
    expect(await test.registry.listRunEvidence()).toHaveLength(before + 1);
    await vi.waitFor(() => expect(settle).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(settle).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'success', ownerSessionId: 'target', launcherSessionId: 'source' }),
    );
    const record = await test.registry.readRunEvidence(receipt.run.runId);
    expect(record).toMatchObject({
      workflowPath: join(root, definition.key),
      admission: { ownerSessionId: 'target', launcherSessionId: 'source', binding: { association: policy } },
      env: { PO_SESSION_ID: 'target' },
    });
    expect(coordinator).toHaveBeenCalledOnce();
    // The run's bytes live in its owner's home, not the launcher's.
    const targetHome = sessionWorkflowHome(test.runtime.baseEnvironment, test.directory, 'target');
    const runDir = await new WorkflowRegistryService(test.runtime, targetHome).runDirectoryFor(record!);
    expect(existsSync(join(runDir, 'post-success'))).toBe(true);
    await vi.waitFor(async () => expect(await source.runs.readConfig(receipt.run.runId)).toMatchObject({ definition }));
  });

  it('runs a definition that exists only in a worktree launcher checkout', async () => {
    const test = fixture();
    const launcher = mkdtempSync(join(tmpdir(), 'workflow-launcher-'));
    onTestFinished(() => rmSync(launcher, { recursive: true, force: true }));
    writeFileSync(
      join(launcher, definition.key),
      'name: Local only\njobs:\n  check:\n    steps:\n      - run: "true"\n',
    );
    const source = await mount(test, 'source', undefined, test.runtime.baseEnvironment, launcher);
    const root = mkdtempSync(join(tmpdir(), 'workflow-target-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    await mount(test, 'target', source.services, test.runtime.baseEnvironment, root);
    const receipt = await source.admissions.launch('local-only', definition, { targetSessionId: 'target' });
    if (receipt.state !== 'registered') throw new Error(`Expected registration: ${JSON.stringify(receipt)}`);
    await vi.waitFor(
      async () => expect(await test.registry.readRunEvidence(receipt.run.runId)).toMatchObject({ outcome: 'success' }),
      { timeout: 5000 },
    );
    expect(existsSync(join(root, definition.key))).toBe(false);
  });

  it('waits a bounded time for a freshly spawned target to register', async () => {
    const test = fixture();
    const source = await mount(test, 'source');
    const root = checkout('name: Late\njobs:\n  check:\n    steps:\n      - run: "true"\n');
    recordWarning.mockClear();
    const lookupOwner = vi.spyOn(source.services, 'owner');
    onTestFinished(() => {
      lookupOwner.mockRestore();
    });
    const pending = source.admissions.launch('late-target', definition, { targetSessionId: 'late' });
    await vi.waitFor(() => expect(lookupOwner).toHaveBeenCalledWith('late'));
    await mount(test, 'late', source.services, test.runtime.baseEnvironment, root);
    expect(await pending, recordWarning.mock.calls.map(([, error]) => String(error)).join('\n')).toMatchObject({
      state: 'registered',
      run: { ownerSessionId: 'late' },
    });
  });

  it('rejects an unknown or other-workspace target without registering a run', async () => {
    const test = fixture();
    const environment = { ...test.runtime.baseEnvironment, PO_WORKFLOW_TARGET_WAIT_MS: '200' };
    const source = await mount(test, 'source', createWorkflowServices(), environment);
    await mount(test, 'elsewhere', createWorkflowServices(), environment, checkout('name: Other\njobs: {}\n'));
    for (const target of ['missing', 'elsewhere'])
      expect(await source.admissions.launch(`to-${target}`, definition, { targetSessionId: target })).toMatchObject({
        state: 'rejected',
        errors: [expect.stringContaining(`${target} is not a workflow owner in this workspace`)],
      });
    expect(await test.registry.listRunEvidence()).toEqual([]);
  });

  it('refuses a target on the public launch service and tool input', async () => {
    const test = fixture();
    const source = await mount(test, 'source');
    await expect(
      source.launch.launch(definition, { targetSessionId: 'target' } as Parameters<typeof source.launch.launch>[1]),
    ).rejects.toThrow('targetSessionId');
    expect(
      S.decodeUnknownResult(RunWorkflowInputSchema)({ workflowPath: 'x.yml', targetSessionId: 'target' })._tag ===
        'Success',
    ).toBe(false);
    expect(await test.registry.listRunEvidence()).toEqual([]);
  });

  it.each(['repo', 'org'] as const)('recovers a targeted %s run from its saved definition', async (sourceKind) => {
    const test = fixture();
    const marker = join(test.runtime.temporaryDirectory!, `flaky-ready-${Date.now()}`);
    const body = `name: Flaky\njobs:\n  check:\n    steps:\n      - run: test -f "${marker}"\n`;
    const root = checkout(body);
    const stored = sourceKind === 'org';
    const ref = stored ? { ...definition, source: sourceKind } : definition;
    if (stored) test.runtime = { ...test.runtime, library: [{ source: sourceKind, directory: root }] };
    // A repository launch runs the launcher's copy; a stored definition lives in the shared library folder.
    else writeFileSync(test.workflowPath, body);
    const source = await mount(test, 'source');
    await mount(test, 'target', source.services, test.runtime.baseEnvironment, stored ? test.directory : root);
    const failed = await source.admissions.launch('flaky', ref, { targetSessionId: 'target' });
    if (failed.state !== 'registered') throw new Error(`Expected targeted registration: ${JSON.stringify(failed)}`);
    await vi.waitFor(async () => expect((await test.registry.readRunEvidence(failed.run.runId))?.stage).toBe('error'));
    if (stored) rmSync(join(root, definition.key));
    writeFileSync(marker, '');
    const recovered = await source.admissions.recover('flaky-recovery', failed.run);
    if (recovered.state !== 'registered')
      throw new Error(`Expected recovery registration: ${JSON.stringify(recovered)}`);
    expect(recovered.run.ownerSessionId).toBe('target');
    expect(await test.registry.readRunEvidence(recovered.run.runId)).toMatchObject({
      workflowPath: join(root, definition.key),
      admission: { ownerSessionId: 'target', launcherSessionId: 'source' },
    });
    await vi.waitFor(async () =>
      expect(await test.registry.readRunEvidence(recovered.run.runId)).toMatchObject({ outcome: 'success' }),
    );
  });

  it('reports trimmed nonblank declared workflow name through real admission validation', async () => {
    const test = fixture();
    writeFileSync(test.workflowPath, 'name: "  Dev Full  "\njobs:\n  check:\n    steps: []\n');
    const host = await mount(test, 'source');
    const named = await host.admissions.validate({ kind: 'launch', definition });
    expect(named.errors).toEqual([]);
    expect(named.name).toBe('Dev Full');

    writeFileSync(test.workflowPath, 'name: "   "\njobs:\n  check:\n    steps: []\n');
    const blank = await host.admissions.validate({ kind: 'launch', definition });
    expect(blank.errors).toEqual([]);
    expect(blank.name).toBeUndefined();
  });
});
