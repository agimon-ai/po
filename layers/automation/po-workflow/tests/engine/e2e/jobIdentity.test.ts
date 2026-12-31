/**
 * Covers per-job identity: a job declaring `identity.roles` is admitted to one
 * explicitly assigned profile before its first step, and every step of it
 * runs as that profile. Jobs without roles in an allocated workflow run with no
 * profile, and a profile set anywhere else cannot override the binding.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import type {
  PoWorkflowAllocation,
  PoWorkflowAllocationRequest,
  PoWorkflowExpectedIdentity,
} from '@agimon-ai/po-core/workflow';
import { Schema as S, SchemaIssue } from 'effect';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { WorkflowSchema } from '../../../src/schemas/workflowEngine';
import * as identity from '../../../src/services/jobIdentity';
import { RecoverWorkflowService } from '../../../src/services/RecoverWorkflowService';
import { createEmbeddedRunWorkflowService } from '../../../src/services/RunWorkflowService';
import type {
  CommandStepRequest,
  JobIdentityBinding,
  JobIdentityResolver,
  StepExecutor,
} from '../../../src/services/workflowEngine/type';
import { WorkflowRegistryService } from '../../../src/services/WorkflowRegistryService';
import { createTestWorkflowRuntime, patchRunState } from '../../helpers/workflowRuntime';

const HOME = mkdtempSync(resolve(tmpdir(), 'workflow-identity-'));
const WORKSPACE = 'identity-tests';
const TEST_TIMEOUT_MS = 30_000;
const ALLOCATION_WORKSPACE_ID = 'workspace-1';
const WRITER_REF = 'stable-writer';

afterAll(() => rmSync(HOME, { recursive: true, force: true }));

let runtime: ReturnType<typeof createTestWorkflowRuntime> | undefined;

/** One runtime, so every service in the file shares one workflow store. */
function createRuntime() {
  runtime ??= createTestWorkflowRuntime({
    cwd: HOME,
    homeDirectory: HOME,
    temporaryDirectory: tmpdir(),
    baseEnvironment: { HOME, WORKFLOW_MCP_HOME: HOME, PATH: process.env.PATH },
  });
  return runtime;
}

function writeWorkflow(name: string, workflow: unknown): string {
  const path = resolve(HOME, `${name}.json`);
  writeFileSync(path, JSON.stringify(workflow));
  return path;
}

function binding(team: string, roles: readonly string[], profile: string): JobIdentityBinding {
  return {
    team,
    teamRevision: `${team}-r1`,
    roles: [...roles],
    ref: `ref-${profile}`,
    profile,
    contentDigest: `content-${profile}`,
    policyDigest: `policy-${team}`,
  };
}

/** A team where each role belongs to one member; resolve and revalidate are counted. */
function teamResolver(members: Record<string, string>) {
  const calls = { resolve: [] as { team: string; roles: string[] }[], revalidate: [] as JobIdentityBinding[] };
  const resolver: JobIdentityResolver = {
    resolve: async ({ team, roles }) => {
      calls.resolve.push({ team, roles: [...roles] });
      const profiles = new Set<string | undefined>(roles.map((role) => members[role]));
      if (profiles.has(undefined)) throw new Error(`No member of team "${team}" holds roles ${roles.join(', ')}.`);
      if (profiles.size !== 1) throw new Error(`Roles ${roles.join(', ')} resolve to different members.`);
      return binding(team, roles, [...profiles][0]!);
    },
    revalidate: async (saved) => {
      calls.revalidate.push(saved);
      return saved;
    },
  };
  return { resolver, calls };
}

/** Records the runConfig each step ran with, keyed by job and step command. */
function recordingExecutor(
  fail: (command: string, attempt: number, request: CommandStepRequest) => boolean = () => false,
) {
  const runs: {
    job: string;
    command: string;
    runConfig: Record<string, unknown>;
    identity?: PoWorkflowExpectedIdentity;
  }[] = [];
  const attempts = new Map<string, number>();
  const executor: StepExecutor = {
    command: async (request) => {
      const command = request.command ?? '';
      const attempt = (attempts.get(command) ?? 0) + 1;
      attempts.set(command, attempt);
      runs.push({
        job: request.env.WORKFLOW_JOB_NAME ?? '',
        command,
        runConfig: JSON.parse(request.env.WORKFLOW_RUN_CONFIG ?? '{}') as Record<string, unknown>,
        identity: request.identity,
      });
      return {
        completion: Promise.resolve({ exitCode: fail(command, attempt, request) ? 1 : 0 }),
        stop: async () => undefined,
      };
    },
  };
  return { executor, runs };
}

async function readRunRecord(runKey: string): Promise<Record<string, unknown>> {
  const runs = await new WorkflowRegistryService(createRuntime()).listRuns(WORKSPACE);
  const record = runs.find((run) => run.runKey === runKey);
  if (!record) throw new Error(`No run record for ${runKey}`);
  return record;
}

const TEAM_WORKFLOW = {
  name: 'Team content',
  team: 'content',
  jobs: {
    setup: { steps: [{ run: 'setup' }] },
    draft: { needs: 'setup', identity: { roles: ['writer'] }, steps: [{ run: 'draft' }] },
    narrate: {
      needs: 'draft',
      identity: { roles: ['writer', 'narrator'] },
      preJob: { steps: [{ run: 'narrate-pre' }] },
      steps: [{ run: 'narrate' }],
    },
  },
};

function allocation({ requirements, assignments }: PoWorkflowAllocationRequest): PoWorkflowAllocation {
  return {
    version: 1,
    requirements: structuredClone(requirements),
    assignments: { ...assignments },
    scope: { workspaceId: ALLOCATION_WORKSPACE_ID, revision: 'workspace-revision' },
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
  };
}

function allocationFixture() {
  const requirements = identity.workflowIdentityRequirements(S.decodeUnknownSync(WorkflowSchema)(TEAM_WORKFLOW), {
    source: 'repo',
    key: 'content.yml',
  });
  const assignments = { writer: WRITER_REF, narrator: WRITER_REF };
  const legacy = teamResolver({}).resolver;
  const resolver: JobIdentityResolver = {
    ...legacy,
    allocate: vi.fn(async (request: PoWorkflowAllocationRequest) => allocation(request)),
    revalidateAllocation: vi.fn(async (saved: PoWorkflowAllocation) => saved),
  };
  return { requirements, assignments, workspaceId: ALLOCATION_WORKSPACE_ID, resolver };
}

describe('explicit workflow allocation admission', () => {
  it('admits exactly the explicit references without any saved-team resolution', async () => {
    const test = allocationFixture();
    const result = await identity.admitWorkflowAllocation(test);
    expect(result).toEqual(allocation({ requirements: test.requirements, assignments: test.assignments }));
    expect(test.resolver.allocate).toHaveBeenCalledOnce();
    result!.profiles[0]!.provider.mailboxId = 'changed';
    expect(await identity.admitWorkflowAllocation(test)).not.toEqual(result);
  });

  it.each([
    undefined,
    { writer: WRITER_REF },
    { writer: 'a', narrator: 'b' },
    { writer: WRITER_REF, narrator: WRITER_REF, unknown: 'ref' },
  ])('refuses incomplete, extra or conflicting assignments before provider admission: %j', async (assignments) => {
    const test = allocationFixture();
    await expect(identity.admitWorkflowAllocation({ ...test, assignments })).rejects.toThrow(/Assign|Role/i);
    expect(test.resolver.allocate).not.toHaveBeenCalled();
  });

  it('requires admitted workspace and allocation-aware provider capabilities', async () => {
    const test = allocationFixture();
    await expect(identity.admitWorkflowAllocation({ ...test, workspaceId: undefined })).rejects.toThrow(/workspace/i);
    await expect(identity.admitWorkflowAllocation({ ...test, resolver: teamResolver({}).resolver })).rejects.toThrow(
      /allocation|upgrade/i,
    );
    expect(test.resolver.allocate).not.toHaveBeenCalled();
  });

  it.each(['allocate', 'revalidateAllocation'] as const)(
    'wraps a failing provider %s with a value-free message and keeps the cause',
    async (method) => {
      const secret = 'credential-super-secret';
      const test = allocationFixture();
      const fail = async (): Promise<PoWorkflowAllocation> => {
        throw new Error(`provider rejected ${secret}`);
      };
      if (method === 'allocate') test.resolver.allocate = fail;
      else test.resolver.revalidateAllocation = fail;
      const expected = method === 'allocate' ? undefined : allocation(test);
      const failure: unknown = await identity.admitWorkflowAllocation({ ...test, expected }).catch((error) => error);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toMatch(/identity provider/i);
      expect((failure as Error).message).not.toContain(secret);
      expect(((failure as Error).cause as Error).message).toContain(secret);
    },
  );

  it('reports a failed workflow check before a role-free research child starts', async () => {
    const test = allocationFixture();
    test.resolver.revalidateAllocation = async () => {
      throw new DOMException('private provider details', 'TimeoutError');
    };
    const admit = identity.createJobIdentityAdmission({ ...test, allocation: allocation(test) });
    await expect(admit({ job: 'research', matrixIndex: 0, roles: undefined })).rejects.toMatchObject({
      message: 'The identity provider could not revalidate the workflow allocation. The check timed out.',
    });
    expect(test.resolver.allocate).not.toHaveBeenCalled();
  });

  it.each(['workspace', 'revision', 'assignment'] as const)('rejects provider substitution of %s', async (field) => {
    const test = allocationFixture();
    test.resolver.allocate = async (request) => {
      const value = allocation(request);
      if (field === 'workspace') value.scope.workspaceId = 'other';
      if (field === 'revision') value.requirements.revision = 'changed';
      if (field === 'assignment') {
        value.assignments.writer = 'replacement';
        value.assignments.narrator = 'replacement';
        value.profiles[0]!.ref = 'replacement';
      }
      return value;
    };
    await expect(identity.admitWorkflowAllocation(test)).rejects.toThrow(/scope|requirements|assignments/i);
  });

  it('revalidates pinned evidence exactly and rejects digest drift without reallocating', async () => {
    const test = allocationFixture();
    const expected = allocation(test);
    expect(await identity.admitWorkflowAllocation({ ...test, expected })).toEqual(expected);
    expect(test.resolver.allocate).not.toHaveBeenCalled();
    expect(test.resolver.revalidateAllocation).toHaveBeenCalledOnce();
    test.resolver.revalidateAllocation = async (saved) => ({
      ...saved,
      profiles: saved.profiles.map((profile) => ({ ...profile, contentDigest: '3'.repeat(64) })),
    });
    await expect(identity.admitWorkflowAllocation({ ...test, expected })).rejects.toThrow(/changed|evidence|drift/i);
    expect(test.resolver.allocate).not.toHaveBeenCalled();
  });

  it('preserves roleless behavior without consulting a provider and refuses surplus role assignments', async () => {
    const test = allocationFixture();
    const requirements = identity.workflowIdentityRequirements(
      S.decodeUnknownSync(WorkflowSchema)({ jobs: { build: { steps: [] } } }),
      { source: 'repo', key: 'build.yml' },
    );
    expect(
      await identity.admitWorkflowAllocation({ ...test, requirements, assignments: undefined, workspaceId: undefined }),
    ).toBeUndefined();
    await expect(identity.admitWorkflowAllocation({ ...test, requirements })).rejects.toThrow(/not required|unknown/i);
    expect(test.resolver.allocate).not.toHaveBeenCalled();
  });
});

describe('allocation pre-effects execution', () => {
  it('refuses missing assignments before roleless setup, pre and post steps or run registration', async () => {
    const test = allocationFixture();
    const { executor, runs } = recordingExecutor();
    const workflow = { ...TEAM_WORKFLOW, pre: { steps: [{ run: 'pre' }] }, post: { steps: [{ run: 'post' }] } };
    await expect(
      createEmbeddedRunWorkflowService({
        runtime: createRuntime(),
        stepExecutor: executor,
        resolveIdentity: test.resolver,
        identityWorkspaceId: test.workspaceId,
      }).run({
        workflowPath: writeWorkflow('missing-explicit', workflow),
        name: 'missing-explicit',
        workspace: WORKSPACE,
      }),
    ).rejects.toThrow(/assign/i);
    expect(runs).toEqual([]);
    await expect(readRunRecord('missing-explicit')).rejects.toThrow();
    expect(test.resolver.allocate).not.toHaveBeenCalled();
  });

  it.each(['help', 'external'] as const)('refuses %s execution before any pre-step or registration', async (kind) => {
    const test = allocationFixture();
    const { executor, runs } = recordingExecutor();
    const workflow = {
      ...TEAM_WORKFLOW,
      pre: { steps: [{ run: 'pre' }] },
      ...(kind === 'help' ? { runConfig: { modes: ['help'] } } : {}),
      jobs: {
        ...TEAM_WORKFLOW.jobs,
        draft: {
          ...TEAM_WORKFLOW.jobs.draft,
          ...(kind === 'external' ? { steps: [{ interactiveRun: 'external-agent' }] } : {}),
        },
      },
    };
    await expect(
      createEmbeddedRunWorkflowService({
        runtime: createRuntime(),
        stepExecutor: executor,
        resolveIdentity: test.resolver,
        identityWorkspaceId: test.workspaceId,
      }).run({
        workflowPath: writeWorkflow(`unsafe-${kind}`, workflow),
        name: `unsafe-${kind}`,
        workspace: WORKSPACE,
        assignments: test.assignments,
      }),
    ).rejects.toThrow(/Help|in-process/i);
    expect(runs).toEqual([]);
    await expect(readRunRecord(`unsafe-${kind}`)).rejects.toThrow();
  });
  it(
    'revalidates persisted evidence before taking a recovery claim or cleaning up processes',
    async () => {
      const test = allocationFixture();
      const runtime = createRuntime();
      const registry = new WorkflowRegistryService(runtime);
      const { executor } = recordingExecutor((command) => command === 'draft');
      const runner = createEmbeddedRunWorkflowService({
        runtime,
        registry,
        stepExecutor: executor,
        resolveIdentity: test.resolver,
        identityWorkspaceId: test.workspaceId,
      });
      await runner.run({
        workflowPath: writeWorkflow('recovery-drift', {
          ...TEAM_WORKFLOW,
          env: { MAX_RETRIES: '1', MAX_FIX_CYCLES: '0' },
        }),
        name: 'recovery-drift',
        workspace: WORKSPACE,
        assignments: test.assignments,
      });
      const claim = vi.spyOn(registry, 'claimRunRecovery');
      test.resolver.revalidateAllocation = vi.fn(async (saved: PoWorkflowAllocation) => ({
        ...saved,
        profiles: saved.profiles.map((profile) => ({ ...profile, contentDigest: '3'.repeat(64) })),
      }));
      await expect(
        new RecoverWorkflowService(runtime, registry, runner).recover({
          runKey: 'recovery-drift',
          workspace: WORKSPACE,
        }),
      ).rejects.toThrow(/evidence changed/i);
      expect(claim).not.toHaveBeenCalled();
      expect(test.resolver.allocate).toHaveBeenCalledOnce();
    },
    TEST_TIMEOUT_MS,
  );
  it(
    'recovers with the exact persisted allocation and never reallocates',
    async () => {
      const test = allocationFixture();
      const runtime = createRuntime();
      const registry = new WorkflowRegistryService(runtime);
      const failed = recordingExecutor((command) => command === 'draft');
      const runner = (executor: StepExecutor) =>
        createEmbeddedRunWorkflowService({
          runtime,
          registry,
          stepExecutor: executor,
          resolveIdentity: test.resolver,
          identityWorkspaceId: test.workspaceId,
        });
      await runner(failed.executor).run({
        workflowPath: writeWorkflow('recovery-exact', {
          ...TEAM_WORKFLOW,
          env: { MAX_RETRIES: '1', MAX_FIX_CYCLES: '0' },
        }),
        name: 'recovery-exact',
        workspace: WORKSPACE,
        assignments: test.assignments,
      });
      const before = await readRunRecord('recovery-exact');
      const replay = recordingExecutor();
      const result = await new RecoverWorkflowService(runtime, registry, runner(replay.executor)).recover({
        runKey: 'recovery-exact',
        workspace: WORKSPACE,
      });
      expect(result.exitCode).toBe(0);
      const after = await readRunRecord('recovery-exact');
      expect(after.runId).not.toBe(before.runId);
      expect(after.allocation).toEqual(before.allocation);
      expect(replay.runs.map(({ runConfig }) => runConfig.profile)).toEqual([
        `local-${WRITER_REF}`,
        `local-${WRITER_REF}`,
        `local-${WRITER_REF}`,
      ]);
      expect(test.resolver.allocate).toHaveBeenCalledOnce();
    },
    TEST_TIMEOUT_MS,
  );
});

describe('job identity admission', () => {
  it(
    'carries the same full binding through every matrix execution',
    async () => {
      const test = allocationFixture();
      const { executor, runs } = recordingExecutor();
      const result = await service(test, executor).run({
        workflowPath: writeWorkflow('matrix-allocation', {
          ...TEAM_WORKFLOW,
          jobs: {
            ...TEAM_WORKFLOW.jobs,
            draft: {
              ...TEAM_WORKFLOW.jobs.draft,
              strategy: { matrix: { target: ['one', 'two'] } },
              steps: [{ run: 'draft-${{ matrix.target }}' }],
            },
          },
        }),
        name: 'matrix-allocation',
        workspace: WORKSPACE,
        assignments: test.assignments,
      });
      expect(result.exitCode).toBe(0);
      const drafts = runs.filter(({ command }) => command.startsWith('draft-'));
      expect(drafts.map(({ command }) => command)).toEqual(['draft-one', 'draft-two']);
      for (const draft of drafts)
        expect(draft.identity).toMatchObject({
          kind: 'profile',
          ref: WRITER_REF,
          profile: `local-${WRITER_REF}`,
          roles: ['writer'],
          contentDigest: '1'.repeat(64),
          provider: { credentialRef: `credential-${WRITER_REF}` },
        });
      expect(runs.find(({ command }) => command === 'setup')?.identity).toEqual({ kind: 'none' });
      expect(test.resolver.allocate).toHaveBeenCalledOnce();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'admits repair triage with its own exact assigned binding',
    async () => {
      const test = allocationFixture();
      const { executor, runs } = recordingExecutor((command, attempt, request) => {
        if (command === 'draft' && attempt === 1)
          writeFileSync(
            resolve(request.env.WORKFLOW_RUN_DIR!, 'fix.md'),
            '---\nrestart-from: draft\n---\nRepair requested.\n',
          );
        if (command === 'triage')
          writeFileSync(
            resolve(request.env.WORKFLOW_RUN_DIR!, 'fix.md'),
            '---\nstatus: stop\n---\nDependency unavailable.\n',
          );
        return false;
      });
      const result = await service(test, executor).run({
        workflowPath: writeWorkflow('repair-allocation', {
          ...TEAM_WORKFLOW,
          repair: { identity: { roles: ['repairer'] }, steps: [{ run: 'triage' }] },
        }),
        name: 'repair-allocation',
        workspace: WORKSPACE,
        assignments: { ...test.assignments, repairer: 'stable-repair' },
      });
      expect(result.exitCode).toBe(1);
      expect(runs.find(({ command }) => command === 'triage')?.identity).toMatchObject({
        kind: 'profile',
        ref: 'stable-repair',
        profile: 'local-stable-repair',
        roles: ['repairer'],
      });
      expect(runs.some(({ command }) => command === 'narrate')).toBe(false);
      expect(test.resolver.allocate).toHaveBeenCalledOnce();
    },
    TEST_TIMEOUT_MS,
  );

  it.each(['legacy', 'unassigned-role'] as const)(
    'refuses %s recovery before a claim and leaves evidence unchanged',
    async (kind) => {
      const test = allocationFixture();
      const runtime = createRuntime();
      const registry = new WorkflowRegistryService(runtime);
      const { executor, runs } = recordingExecutor((command) => command === 'draft');
      const runner = createEmbeddedRunWorkflowService({
        runtime,
        registry,
        stepExecutor: executor,
        resolveIdentity: test.resolver,
        identityWorkspaceId: test.workspaceId,
      });
      const name = `recovery-${kind}`;
      const workflow = { ...TEAM_WORKFLOW, env: { MAX_RETRIES: '1', MAX_FIX_CYCLES: '0' } };
      const workflowPath = writeWorkflow(name, workflow);
      await runner.run({ workflowPath, name, workspace: WORKSPACE, assignments: test.assignments });
      const record = await registry.readRunByKey(WORKSPACE, 'error', name);
      const evidence = async () => JSON.stringify(await registry.readRunEvidence(record.runId!));
      if (kind === 'legacy') {
        await patchRunState(registry, record.runId!, (state) => {
          delete state.record.allocation;
        });
      } else
        writeFileSync(
          workflowPath,
          JSON.stringify({
            ...workflow,
            jobs: { ...workflow.jobs, draft: { ...workflow.jobs.draft, identity: { roles: ['editor'] } } },
          }),
        );
      const before = await evidence();
      const claim = vi.spyOn(registry, 'claimRunRecovery');
      const attempts = runs.length;
      // Only Help mode adopts the edit; without it recovery runs the saved definition.
      await expect(
        new RecoverWorkflowService(runtime, registry, runner, undefined, undefined, {
          helpActive: () => kind === 'unassigned-role',
        }).recover({ runKey: name, workspace: WORKSPACE }),
      ).rejects.toThrow(kind === 'legacy' ? /Legacy.*allocation/i : /not launched with.*role editor/i);
      expect(runs).toHaveLength(attempts);
      expect(claim).not.toHaveBeenCalled();
      expect(await evidence()).toBe(before);
      expect(test.resolver.allocate).toHaveBeenCalledOnce();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'recovers a run whose definition was edited after launch in Help mode, on the launch allocation',
    async () => {
      const test = allocationFixture();
      const runtime = createRuntime();
      const registry = new WorkflowRegistryService(runtime);
      const { executor, runs } = recordingExecutor((command) => command === 'draft');
      const runner = createEmbeddedRunWorkflowService({
        runtime,
        registry,
        stepExecutor: executor,
        resolveIdentity: test.resolver,
        identityWorkspaceId: test.workspaceId,
      });
      const name = 'recovery-edited';
      const workflow = { ...TEAM_WORKFLOW, env: { MAX_RETRIES: '1', MAX_FIX_CYCLES: '0' } };
      const workflowPath = writeWorkflow(name, workflow);
      await runner.run({ workflowPath, name, workspace: WORKSPACE, assignments: test.assignments });
      // The fix changes the failing step and the job's roles, both already assigned at launch.
      writeFileSync(
        workflowPath,
        JSON.stringify({
          ...workflow,
          jobs: {
            ...workflow.jobs,
            draft: { ...workflow.jobs.draft, identity: { roles: ['writer', 'narrator'] }, steps: [{ run: 'redraft' }] },
          },
        }),
      );
      await new RecoverWorkflowService(runtime, registry, runner, undefined, undefined, {
        helpActive: () => true,
      }).recover({ runKey: name, workspace: WORKSPACE });
      expect(runs.find(({ command }) => command === 'redraft')?.identity).toMatchObject({
        kind: 'profile',
        ref: WRITER_REF,
        roles: ['writer', 'narrator'],
      });
      expect(test.resolver.allocate).toHaveBeenCalledOnce();
    },
    TEST_TIMEOUT_MS,
  );
  function service(test: ReturnType<typeof allocationFixture>, executor: StepExecutor) {
    return createEmbeddedRunWorkflowService({
      runtime: createRuntime(),
      stepExecutor: executor,
      resolveIdentity: test.resolver,
      identityWorkspaceId: test.workspaceId,
    });
  }

  it(
    'runs role jobs as explicit profiles and roleless jobs with no profile, without consulting teams',
    async () => {
      const test = allocationFixture();
      const workflow = structuredClone(TEAM_WORKFLOW) as typeof TEAM_WORKFLOW & { jobs: Record<string, unknown> };
      workflow.jobs.edit = { needs: 'narrate', identity: { roles: ['editor'] }, steps: [{ run: 'edit' }] };
      const { executor, runs } = recordingExecutor();
      const result = await service(test, executor).run({
        workflowPath: writeWorkflow('distinct', workflow),
        name: 'distinct',
        workspace: WORKSPACE,
        assignments: { ...test.assignments, editor: 'stable-editor' },
      });
      expect(result.exitCode).toBe(0);
      expect(runs.map(({ command, runConfig }) => [command, runConfig.profile])).toEqual([
        ['setup', null],
        ['draft', `local-${WRITER_REF}`],
        ['narrate-pre', `local-${WRITER_REF}`],
        ['narrate', `local-${WRITER_REF}`],
        ['edit', 'local-stable-editor'],
      ]);
      expect((await readRunRecord('distinct')).allocation).toMatchObject({
        assignments: { ...test.assignments, editor: 'stable-editor' },
      });
      expect(test.resolver.allocate).toHaveBeenCalledOnce();
    },
    TEST_TIMEOUT_MS,
  );

  it('rejects a legacy provider before any setup step or registration', async () => {
    const test = allocationFixture();
    test.resolver = teamResolver({ writer: 'alex', narrator: 'alex' }).resolver;
    const { executor, runs } = recordingExecutor();
    await expect(
      service(test, executor).run({
        workflowPath: writeWorkflow('blocked', TEAM_WORKFLOW),
        name: 'blocked',
        workspace: WORKSPACE,
        assignments: test.assignments,
      }),
    ).rejects.toThrow(/upgrade/i);
    expect(runs).toEqual([]);
    await expect(readRunRecord('blocked')).rejects.toThrow();
  });

  it('rejects role execution without an identity provider before any setup step', async () => {
    const { executor, runs } = recordingExecutor();
    await expect(
      createEmbeddedRunWorkflowService({
        runtime: createRuntime(),
        stepExecutor: executor,
        identityWorkspaceId: ALLOCATION_WORKSPACE_ID,
      }).run({
        workflowPath: writeWorkflow('unbound', TEAM_WORKFLOW),
        name: 'unbound',
        workspace: WORKSPACE,
        assignments: allocationFixture().assignments,
      }),
    ).rejects.toThrow(/upgrade/i);
    expect(runs).toEqual([]);
    await expect(readRunRecord('unbound')).rejects.toThrow();
  });

  it(
    'does not require a team when explicit assignments are present',
    async () => {
      const test = allocationFixture();
      const { team: _team, ...teamless } = TEAM_WORKFLOW;
      const { executor } = recordingExecutor();
      const result = await service(test, executor).run({
        workflowPath: writeWorkflow('teamless', teamless),
        name: 'teamless',
        workspace: WORKSPACE,
        assignments: test.assignments,
      });
      expect(result.exitCode).toBe(0);
      expect(test.resolver.allocate).toHaveBeenCalledOnce();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'ignores launch team selection when allocating explicit profiles',
    async () => {
      const test = allocationFixture();
      const { executor } = recordingExecutor();
      const result = await service(test, executor).run({
        workflowPath: writeWorkflow('override', TEAM_WORKFLOW),
        name: 'override',
        workspace: WORKSPACE,
        team: 'launch-team',
        assignments: test.assignments,
      });
      expect(result.exitCode).toBe(0);
      expect(test.resolver.allocate).toHaveBeenCalledWith(expect.objectContaining({ assignments: test.assignments }));
    },
    TEST_TIMEOUT_MS,
  );

  it('refuses a launch profile override before anything runs', async () => {
    const test = allocationFixture();
    const { executor, runs } = recordingExecutor();
    await expect(
      service(test, executor).run({
        workflowPath: writeWorkflow('launch-profile', TEAM_WORKFLOW),
        name: 'launch-profile',
        workspace: WORKSPACE,
        profile: 'someone-else',
        assignments: test.assignments,
      }),
    ).rejects.toThrow(/cannot override explicit/i);
    expect(runs).toEqual([]);
  });

  it(
    'revalidates the captured allocation on retry without reallocating',
    async () => {
      const test = allocationFixture();
      const { executor, runs } = recordingExecutor((command, attempt) => command === 'draft' && attempt === 1);
      const result = await service(test, executor).run({
        workflowPath: writeWorkflow('retry', { ...TEAM_WORKFLOW, env: { MAX_RETRIES: '2' } }),
        name: 'retry',
        workspace: WORKSPACE,
        assignments: test.assignments,
      });
      expect(result.exitCode).toBe(0);
      expect(runs.filter(({ command }) => command === 'draft').map(({ runConfig }) => runConfig.profile)).toEqual([
        `local-${WRITER_REF}`,
        `local-${WRITER_REF}`,
      ]);
      expect(test.resolver.allocate).toHaveBeenCalledOnce();
      expect(test.resolver.revalidateAllocation).toHaveBeenCalled();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'blocks a retry whose revalidated allocation drifts',
    async () => {
      const test = allocationFixture();
      let drift = false;
      test.resolver.revalidateAllocation = vi.fn(async (saved: PoWorkflowAllocation) =>
        drift
          ? { ...saved, profiles: saved.profiles.map((profile) => ({ ...profile, contentDigest: '3'.repeat(64) })) }
          : saved,
      );
      const { executor, runs } = recordingExecutor((command, attempt) => {
        if (command === 'draft' && attempt === 1) {
          drift = true;
          return true;
        }
        return false;
      });
      const result = await service(test, executor).run({
        workflowPath: writeWorkflow('rerouted', { ...TEAM_WORKFLOW, env: { MAX_RETRIES: '2' } }),
        name: 'rerouted',
        workspace: WORKSPACE,
        assignments: test.assignments,
      });
      expect(result.exitCode).not.toBe(0);
      expect(runs.filter(({ command }) => command === 'draft')).toHaveLength(1);
      expect(String((await readRunRecord('rerouted')).failureReason)).toContain('evidence changed');
      expect(test.resolver.allocate).toHaveBeenCalledOnce();
    },
    TEST_TIMEOUT_MS,
  );
});

describe('job identity schema', () => {
  it('accepts declared roles and a workflow team', () => {
    expect(S.decodeUnknownResult(WorkflowSchema)(TEAM_WORKFLOW)._tag === 'Success').toBe(true);
  });

  it('rejects empty, blank or repeated roles', () => {
    for (const roles of [[], [' '], ['writer', 'writer']]) {
      const result = S.decodeUnknownResult(WorkflowSchema)({
        jobs: { draft: { identity: { roles }, steps: [{ run: 'x' }] } },
      });
      expect(result._tag === 'Success').toBe(false);
    }
  });

  it('rejects unknown identity keys', () => {
    const result = S.decodeUnknownResult(WorkflowSchema)({
      jobs: { draft: { identity: { roles: ['writer'], profile: 'alex' }, steps: [] } },
    });
    expect(result._tag === 'Success').toBe(false);
  });

  it('locates a profile set inside a role job', () => {
    const result = S.decodeUnknownResult(WorkflowSchema)({
      jobs: {
        draft: {
          identity: { roles: ['writer'] },
          preJob: { steps: [{ run: 'x', runConfig: { profile: 'alex' } }] },
          steps: [
            {
              parallel: [
                { customRun: { default: { prompt: 'p' } }, runConfig: { profile: 'sam' } },
                { run: 'echo ok' },
              ],
            },
          ],
        },
      },
    });
    expect(result._tag === 'Success').toBe(false);
    const paths = (
      result._tag === 'Failure' ? SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue).issues : []
    )
      .filter((issue) => issue.message.includes('identity.roles'))
      .map((i) => i.path);
    expect(paths).toEqual([
      ['jobs', 'draft', 'preJob', 'steps', 0, 'runConfig', 'profile'],
      ['jobs', 'draft', 'steps', 0, 'parallel', 0, 'runConfig', 'profile'],
    ]);
  });

  it('locates a workflow-wide profile when any job declares roles', () => {
    const result = S.decodeUnknownResult(WorkflowSchema)({ ...TEAM_WORKFLOW, runConfig: { profile: 'alex' } });
    expect(result._tag === 'Success').toBe(false);
    expect(
      (result._tag === 'Failure' ? SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue).issues : []).map(
        (issue) => issue.path,
      ),
    ).toContainEqual(['runConfig', 'profile']);
  });
});
