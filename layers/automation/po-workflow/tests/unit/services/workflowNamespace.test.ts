import { existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { sanitizeTelemetryAttributes } from '@agimon-ai/po-core/telemetry';
import type { PoWorkflowChildrenSession } from '@agimon-ai/po-core/workflow';
import { Schema as S } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WORKFLOW_SKELETONS } from '../../../src/constants/workflowSkeleton';
import {
  WorkflowPauseInputSchema,
  WorkflowResumeInputSchema,
  WorkflowSteerInputSchema,
  WorkflowStopInputSchema,
} from '../../../src/schemas/workflowTools';
import { secretRedactor } from '../../../src/services/StepRunnerService';
import { createWorkflowChildTools, createWorkflowNamespace } from '../../../src/services/workflowNamespace';
import { createWorkflowOperations } from '../../../src/services/workflowOperations';
import type { WorkflowOperationsOptions } from '../../../src/services/workflowOperations/type';
import type { WorkflowRegistryService } from '../../../src/services/WorkflowRegistryService';
import type { ParsedWorkflowRun } from '../../../src/services/workflowRuns';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const WORKFLOW_PATH = 'test.workflow.yml';
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture(
  overrides: Partial<WorkflowOperationsOptions> = {},
  children?: PoWorkflowChildrenSession,
  stored?: 'org' | 'personal' | 'host',
) {
  const cwd = mkdtempSync(join(tmpdir(), 'workflow-namespace-'));
  directories.push(cwd);
  writeFileSync(join(cwd, WORKFLOW_PATH), 'name: Test\njobs: {}\n');
  const baseRuntime = createTestWorkflowRuntime({
    cwd,
    homeDirectory: cwd,
    temporaryDirectory: cwd,
    baseEnvironment: {},
  });
  const library = join(cwd, 'stored');
  if (stored) mkdirSync(library);
  const runtime = stored ? { ...baseRuntime, library: [{ source: stored, directory: library }] } : baseRuntime;
  const view: ParsedWorkflowRun = {
    piSessionId: 'owner',
    view: {
      runKey: 'run',
      runId: 'generation',
      workspace: 'default',
      displayName: 'Test',
      workflowPath: WORKFLOW_PATH,
      stage: 'running',
      startedAt: '2026-01-01T00:00:00Z',
      jobs: [],
    },
  };
  const control = {
    pause: vi.fn(async () => ({ runId: 'generation', schemaVersion: 1 as const, requestedAt: 'now' })),
    resume: vi.fn(async () => ({ runId: 'generation', schemaVersion: 1 as const, requestedAt: 'now' })),
    stop: vi.fn(async () => ({ runId: 'generation', schemaVersion: 1 as const, requestedAt: 'now' })),
    on: vi.fn(),
    refresh: vi.fn(),
    start: vi.fn(),
    dispose: vi.fn(),
  };
  const options: WorkflowOperationsOptions = {
    runtime,
    sessionId: 'owner',
    dispatcher: false,
    assertAvailable: vi.fn(),
    waitForReadiness: vi.fn(async () => undefined),
    snapshot: vi.fn(async () => [view]),
    controls: new Map([['legacy', control]]),
    ownHome: 'legacy',
    registries: vi.fn(async () => new Map()),
    isLiveOwner: () => false,
    holdsRun: () => false,
    launch: vi.fn(async () => ({
      message: 'launched',
      run: { runId: 'generation', runKey: 'run', ownerSessionId: 'owner', registryWorkspace: 'default' },
    })),
    recover: vi.fn(async () => ({ message: 'recovered' })),
    abandon: vi.fn(async () => undefined),
    evidenceRequested: vi.fn(),
    ...overrides,
  };
  const operations = createWorkflowOperations(options);
  const namespace = createWorkflowNamespace({
    sessionId: 'owner',
    cwd,
    operations,
    children,
    storedDefinitions: stored !== undefined,
    assertAvailable: options.assertAvailable,
    ...(options.isHelpActive === undefined ? {} : { isHelpActive: options.isHelpActive }),
  });
  const abort = new AbortController();
  const cleanups: (() => void | Promise<void>)[] = [];
  const run: PoCodemodeRun = {
    sessionId: 'owner',
    caller: 'main',
    signal: abort.signal,
    onDispose: (cleanup) => {
      cleanups.push(cleanup);
    },
  };
  const members = namespace.bind(run) as Record<string, (input?: unknown) => Promise<unknown>>;
  return {
    cwd,
    view,
    options,
    namespace,
    members,
    run,
    abort,
    operations,
    control,
    dispose: async () => {
      for (const cleanup of cleanups) await cleanup();
    },
  };
}

describe('workflow namespace', () => {
  it.each(['org', 'personal', 'host'] as const)('deletes only the named definition in the %s set', async (source) => {
    const test = fixture({ isHelpActive: () => true }, undefined, source);
    const target = join(test.cwd, 'stored', WORKFLOW_PATH);
    const neighbor = join(test.cwd, 'stored', 'neighbor.workflow.yaml');
    const directory = join(test.cwd, 'stored', 'folder.workflow.yml');
    writeFileSync(target, 'name: Stored\njobs: {}\n');
    writeFileSync(neighbor, 'name: Neighbor\njobs: {}\n');
    mkdirSync(directory);
    const input = { source, key: WORKFLOW_PATH };
    const remove = test.members.deleteDefinition!;
    expect(test.namespace.declarations).toContain('deleteDefinition(');
    expect(test.namespace.approval?.deleteDefinition).toMatchObject({ requirement: 'human' });
    expect(test.namespace.approval?.deleteDefinition?.describe(input)).toMatchObject({
      source: 'Workflow',
      title: `Delete stored workflow ${WORKFLOW_PATH}`,
      details: [
        { label: 'Source', value: source },
        { label: 'Definition', value: WORKFLOW_PATH },
        { label: 'Recovery', value: 'This operation removes the file without creating a backup or providing an undo.' },
      ],
    });
    await expect(remove({ ...input, source: 'repo' })).rejects.toThrow();
    await expect(remove({ ...input, source: 'unknown' })).rejects.toThrow();
    await expect(remove({ ...input, source: source === 'org' ? 'personal' : 'org' })).rejects.toThrow('not available');
    await expect(remove({ ...input, recursive: true })).rejects.toThrow();
    for (const key of ['../test.workflow.yml', 'a/test.workflow.yml', 'a\\test.workflow.yml', '.workflow.yml'])
      await expect(remove({ ...input, key })).rejects.toThrow('plain');
    await expect(remove({ ...input, key: 'folder.workflow.yml' })).rejects.toThrow();
    expect(existsSync(directory)).toBe(true);
    expect(existsSync(target)).toBe(true);
    expect(await remove(input)).toEqual({ ...input, deleted: true });
    expect(existsSync(target)).toBe(false);
    expect(existsSync(neighbor)).toBe(true);
    expect(existsSync(join(test.cwd, WORKFLOW_PATH))).toBe(true);
    expect(test.options.registries).not.toHaveBeenCalled();
    expect(fixture().members.deleteDefinition).toBeUndefined();
  });

  it('refuses a stored delete after the binding is disposed or from a dispatcher', async () => {
    const input = { source: 'org', key: WORKFLOW_PATH };
    const dispatcher = fixture({ dispatcher: true }, undefined, 'org');
    await expect(dispatcher.members.deleteDefinition!(input)).rejects.toThrow(/Dispatcher/);
    const test = fixture({}, undefined, 'org');
    const target = join(test.cwd, 'stored', WORKFLOW_PATH);
    writeFileSync(target, 'name: Stored\njobs: {}\n');
    await test.dispose();
    await expect(test.members.deleteDefinition!(input)).rejects.toThrow('disposed');
    expect(existsSync(target)).toBe(true);
  });
  it.each([undefined, { writer: 'one', narrator: 'two' }, { writer: 'one', narrator: 'one', extra: 'one' }])(
    'requires exact, consistent assignments during ordinary validation: %j',
    async (assignments) => {
      const test = fixture();
      writeFileSync(
        join(test.cwd, WORKFLOW_PATH),
        JSON.stringify({
          team: 'must-not-fill-assignments',
          jobs: {
            draft: { identity: { roles: ['writer', 'narrator'] }, steps: [] },
          },
        }),
      );
      const report = (await test.members.validate({ workflowPath: WORKFLOW_PATH, assignments })) as {
        valid: boolean;
        diagnostics: { code: string }[];
      };
      expect(report.valid).toBe(false);
      expect(report.diagnostics.some(({ code }) => code === 'workflow-allocation')).toBe(true);
      expect(test.options.launch).not.toHaveBeenCalled();
      expect(test.options.registries).not.toHaveBeenCalled();
    },
  );
  it('names the repository and stored sets when an assigned workflow lives outside both', async () => {
    const test = fixture();
    const outside = mkdtempSync(join(tmpdir(), 'workflow-outside-'));
    const path = join(outside, 'test-workflow.yaml');
    writeFileSync(path, JSON.stringify({ jobs: { draft: { steps: [{ run: 'echo ok' }] } } }));
    try {
      const report = (await test.members.validate({ workflowPath: path, assignments: { writer: 'one' } })) as {
        valid: boolean;
        diagnostics: { code: string; message: string }[];
      };
      expect(report.valid).toBe(false);
      expect(report.diagnostics.find(({ code }) => code === 'workflow-allocation')?.message).toMatch(
        /must live in this session repository/,
      );
      // Role-less and unassigned, it was already refused; now the reason says where it must live.
      expect(await test.members.validate({ workflowPath: path })).toMatchObject({
        valid: false,
        diagnostics: [
          expect.objectContaining({ message: expect.stringMatching(/must live in this session repository/) }),
        ],
      });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
  it('preserves explicit assignments through the strict launch transport', async () => {
    const test = fixture();
    const assignments = { writer: 'stable-writer', narrator: 'stable-writer' };
    await test.members.launch!({ workflowPath: WORKFLOW_PATH, assignments });
    expect(test.options.launch).toHaveBeenCalledWith(expect.objectContaining({ assignments }), test.cwd, undefined, {
      helpActive: undefined,
    });
    expect(test.namespace.declarations).toContain('assignments?: Record<string, string>');
  });
  it('discovers required roles and safe candidates without assignments, a selected profile or launch effects', async () => {
    const discovery = {
      scope: { workspaceId: 'workspace-1', product: 'agiflow', revision: 'scope-revision' },
      candidates: [{ ref: 'stable-writer', label: 'Writer', roles: ['writer', 'narrator'], voiceConfigured: true }],
    };
    const discoverIdentity = vi.fn(async () => discovery);
    const test = fixture({ workspaceId: 'workspace-1', discoverIdentity });
    writeFileSync(
      join(test.cwd, WORKFLOW_PATH),
      JSON.stringify({
        jobs: {
          draft: { identity: { roles: ['writer', 'narrator'] }, steps: [] },
        },
      }),
    );
    const report = await test.members.requirements({ workflowPath: WORKFLOW_PATH });
    expect(report).toEqual({
      requirements: {
        definition: { source: 'repo', key: WORKFLOW_PATH },
        revision: expect.stringMatching(/^[a-f0-9]{64}$/),
        roles: ['narrator', 'writer'],
        groups: [{ kind: 'job', job: 'draft', roles: ['writer', 'narrator'] }],
      },
      identity: discovery,
    });
    expect(discoverIdentity).toHaveBeenCalledOnce();
    expect(test.namespace.declarations).toContain('requirements(');
    expect(test.options.launch).not.toHaveBeenCalled();
    expect(test.options.registries).not.toHaveBeenCalled();
    expect(test.options.snapshot).not.toHaveBeenCalled();
    (report as { identity: typeof discovery }).identity.candidates[0]!.label = 'changed';
    expect(discovery.candidates[0]!.label).toBe('Writer');
  });

  it('discovers only selected jobs and dependencies, and changes revision when the definition changes', async () => {
    const test = fixture({
      workspaceId: 'workspace-1',
      discoverIdentity: async () => ({
        scope: { workspaceId: 'workspace-1', product: 'agiflow', revision: 'scope-revision' },
        candidates: [],
      }),
    });
    const definition = {
      jobs: {
        draft: { identity: { roles: ['writer'] }, steps: [] },
        review: { needs: 'draft', identity: { roles: ['reviewer'] }, steps: [] },
        other: { identity: { roles: ['narrator'] }, steps: [] },
      },
    };
    writeFileSync(join(test.cwd, WORKFLOW_PATH), JSON.stringify(definition));
    const first = (await test.members.requirements({ workflowPath: WORKFLOW_PATH, job: 'review' })) as {
      requirements: { revision: string; roles: string[]; groups: { job: string }[] };
    };
    expect(first.requirements.roles).toEqual(['reviewer', 'writer']);
    expect(first.requirements.groups.map((group) => group.job)).toEqual(['draft', 'review']);
    writeFileSync(
      join(test.cwd, WORKFLOW_PATH),
      JSON.stringify({
        ...definition,
        jobs: {
          ...definition.jobs,
          review: { ...definition.jobs.review, steps: [{ run: 'changed' }] },
        },
      }),
    );
    const second = (await test.members.requirements({ workflowPath: WORKFLOW_PATH, job: 'review' })) as typeof first;
    expect(second.requirements.revision).not.toBe(first.requirements.revision);
  });

  it('keeps role-less discovery available without a product scope or identity provider', async () => {
    const test = fixture({ dispatcher: true });
    writeFileSync(join(test.cwd, WORKFLOW_PATH), JSON.stringify({ jobs: { build: { steps: [] } } }));
    const report = await test.members.requirements({ workflowPath: WORKFLOW_PATH });
    expect(report).toMatchObject({ requirements: { roles: [], groups: [] } });
    expect(report).not.toHaveProperty('identity');
    expect(test.options.launch).not.toHaveBeenCalled();
  });

  it('blocks role-bound discovery without a workspace or allocation-aware provider', async () => {
    for (const options of [{}, { workspaceId: 'workspace-1' }]) {
      const test = fixture(options);
      writeFileSync(
        join(test.cwd, WORKFLOW_PATH),
        JSON.stringify({ jobs: { draft: { identity: { roles: ['writer'] }, steps: [] } } }),
      );
      await expect(test.members.requirements({ workflowPath: WORKFLOW_PATH })).rejects.toThrow(
        /workspace|identity provider/i,
      );
      expect(test.options.launch).not.toHaveBeenCalled();
      expect(test.options.registries).not.toHaveBeenCalled();
    }
  });

  it.each([
    { scope: { workspaceId: 'other', product: 'agiflow', revision: 'scope-revision' }, candidates: [] },
    {
      scope: { workspaceId: 'workspace-1', product: 'agiflow', revision: 'scope-revision' },
      candidates: [
        { ref: 'ref', label: 'Writer', roles: ['writer'], voiceConfigured: false, env: { TOKEN: 'private' } },
      ],
    },
  ])('rejects wrong-workspace or unsafe candidate projections', async (discovery) => {
    const test = fixture({ workspaceId: 'workspace-1', discoverIdentity: async () => discovery });
    writeFileSync(
      join(test.cwd, WORKFLOW_PATH),
      JSON.stringify({ jobs: { draft: { identity: { roles: ['writer'] }, steps: [] } } }),
    );
    await expect(test.members.requirements({ workflowPath: WORKFLOW_PATH })).rejects.toThrow(/identity|workspace/i);
    expect(test.options.launch).not.toHaveBeenCalled();
  });

  it('refuses scope overrides, assignment inputs and repository escapes before provider discovery', async () => {
    const discoverIdentity = vi.fn(async () => ({
      scope: { workspaceId: 'workspace-1', product: 'agiflow', revision: 'r' },
      candidates: [],
    }));
    const test = fixture({ workspaceId: 'workspace-1', discoverIdentity });
    for (const extra of [
      { assignments: { writer: 'ref' } },
      { product: 'other' },
      { workspace: 'other' },
      { profile: 'default' },
      { team: 'legacy' },
    ]) {
      await expect(test.members.requirements({ workflowPath: WORKFLOW_PATH, ...extra })).rejects.toThrow();
    }
    await expect(test.members.requirements({ workflowPath: '../outside.yml' })).rejects.toThrow(/repository/i);
    expect(discoverIdentity).not.toHaveBeenCalled();
    expect(test.options.launch).not.toHaveBeenCalled();
  });

  it.each(['dag', 'child-review', 'dynamic-fanout'] as const)(
    'validates the generated %s definition without launching',
    async (preset) => {
      const test = fixture();
      writeFileSync(join(test.cwd, WORKFLOW_PATH), WORKFLOW_SKELETONS[preset]);
      const spawn = vi.fn(() => {
        throw new Error('Validation must not spawn commands');
      });
      test.options.runtime = { ...test.options.runtime, workflowHost: { ...test.options.runtime.workflowHost, spawn } };
      const report = (await test.members.validate({ workflowPath: WORKFLOW_PATH })) as {
        valid: boolean;
        diagnostics: unknown[];
        deferred: unknown[];
      };
      expect(report.valid).toBe(true);
      expect(report.deferred.length).toBeGreaterThan(0);
      expect(test.options.launch).not.toHaveBeenCalled();
      expect(test.options.registries).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it('reports and repairs missing injected launch values, defers runtime values, and redacts bindings in call records', async () => {
    const test = fixture();
    writeFileSync(
      join(test.cwd, WORKFLOW_PATH),
      `name: Bound
on:
  workflow_dispatch:
    inputs:
      target: { required: true, options: [staging, production] }
commands:
  pi: { inProcess: true, run: "pi --model {{ model | shell }} {{ prompt | shell }}" }
choices:
  default: { model: valid-model }
runConfig: { preset: copilot }
jobs:
  build:
    context: context.md
    steps:
      - name: Build
        prompt: 'Use \${{ inputs.target }} \${{ env.TOKEN }} \${{ env.WORKFLOW_RUN_DIR }} \${{ env.JOB_SYSTEM_PROMPT }} \${{ env.WORKFLOW_CONTEXT }}'
        interactiveRun: [{ command: pi }]
`,
    );
    const before = (await test.members.validate({ workflowPath: WORKFLOW_PATH })) as {
      valid: boolean;
      diagnostics: { code: string }[];
    };
    expect(before.valid).toBe(false);
    expect(before.diagnostics.map((entry) => entry.code)).toEqual(
      expect.arrayContaining(['missing-input', 'missing-binding']),
    );
    writeFileSync(join(test.cwd, 'context.md'), 'Context');
    const record = vi.fn();
    const members = test.namespace.bind({ ...test.run, record }) as typeof test.members;
    const report = (await members.validate({
      workflowPath: WORKFLOW_PATH,
      inputs: { target: 'staging' },
      env: { TOKEN: 'private-injected-token' },
    })) as { valid: boolean; deferred: { reference: string }[] };
    expect(report.valid).toBe(true);
    expect(report.deferred.map((entry) => entry.reference)).toEqual(
      expect.arrayContaining([
        'env.WORKFLOW_RUN_DIR',
        'env.JOB_SYSTEM_PROMPT',
        'env.WORKFLOW_CONTEXT',
        'host.selection',
      ]),
    );
    expect(JSON.stringify(report)).not.toContain('private-injected-token');
    expect(JSON.stringify(record.mock.calls)).not.toContain('private-injected-token');
    expect(record.mock.calls[0][0].args).toEqual({
      workflowPath: WORKFLOW_PATH,
      inputKeys: ['target'],
      envKeys: ['TOKEN'],
    });
    expect(test.options.launch).not.toHaveBeenCalled();
  });

  it.each([
    ['unknown: [', 'invalid-workflow'],
    ['jobs:\n  build:\n    needs: missing\n    steps: [{ run: echo ok }]', 'unknown-job'],
    ['jobs:\n  build:\n    steps: [{ run: "echo ${{ env.WORKFLOW_RUN_DRI }}" }]', 'missing-binding'],
    [
      'jobs:\n  build:\n    env: { EARLY: "${{ env.JOB_SYSTEM_PROMPT }}" }\n    steps: [{ run: echo ok }]',
      'missing-binding',
    ],
    ['jobs:\n  build:\n    steps: [{ run: "echo ${{ env.constructor }}" }]', 'invalid-binding-type'],
    ['jobs:\n  build:\n    steps: [{ run: "echo ${{ env.ONLY_STEP }}", env: { ONLY_STEP: yes } }]', 'missing-binding'],
    ['jobs:\n  build:\n    steps: [{ customRun: { prompt: Build }, runConfig: { preset: "" } }]', 'invalid-run-config'],
    [
      'jobs:\n  build:\n    steps: [{ customRun: { prompt: "${{ env.WORKFLOW_CONTEXT }}" }, runConfig: { preset: copilot } }]',
      'missing-binding',
    ],
  ])('gives constructive diagnostics for invalid definitions or binding phases: %s', async (source, code) => {
    const test = fixture();
    writeFileSync(join(test.cwd, WORKFLOW_PATH), source);
    const result = (await test.members.validate({ workflowPath: WORKFLOW_PATH })) as {
      valid: boolean;
      diagnostics: { code: string; message: string }[];
    };
    expect(result.valid).toBe(false);
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([expect.objectContaining({ code, level: 'error', message: expect.any(String) })]),
    );
    expect(test.options.launch).not.toHaveBeenCalled();
  });

  it('catches missing Liquid values and invalid launch selection, and accepts choice-provided values', async () => {
    const test = fixture();
    writeFileSync(
      join(test.cwd, WORKFLOW_PATH),
      `commands:
  pi: { inProcess: true, run: "pi --model {{ model | shell }} {{ prompt | shell }}" }
choices:
  complete: { model: available-model }
runConfig: { preset: copilot }
jobs:
  build:
    steps: [{ prompt: Build, interactiveRun: [{ command: pi }] }]
`,
    );
    expect(await test.members.validate({ workflowPath: WORKFLOW_PATH })).toMatchObject({
      valid: false,
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'command-bindings' })]),
    });
    expect(
      await test.members.validate({ workflowPath: WORKFLOW_PATH, command: 'missing', choice: 'missing' }),
    ).toMatchObject({ valid: false });
    expect(await test.members.validate({ workflowPath: WORKFLOW_PATH, choice: 'complete' })).toMatchObject({
      valid: true,
    });
  });

  it('reports declared checkout isolation without acting on it', async () => {
    const test = fixture();
    const source = 'jobs:\n  build:\n    steps: [{ run: echo ok }]\n';
    writeFileSync(join(test.cwd, WORKFLOW_PATH), `isolation: checkout\n${source}`);
    expect(await test.members.validate({ workflowPath: WORKFLOW_PATH })).toMatchObject({
      valid: true,
      isolation: 'checkout',
    });
    writeFileSync(join(test.cwd, WORKFLOW_PATH), source);
    expect(await test.members.validate({ workflowPath: WORKFLOW_PATH })).not.toHaveProperty('isolation');
    expect(test.options.launch).not.toHaveBeenCalled();
  });
  it('checks actual declared input values and all matrix entries, preserving empty optional bindings', async () => {
    const test = fixture();
    writeFileSync(
      join(test.cwd, WORKFLOW_PATH),
      `on:
  workflow_dispatch:
    inputs:
      flag: { type: boolean }
      count: { type: number }
      target: { options: [one, two] }
jobs:
  build:
    strategy: { matrix: { include: [{ item: first }, { other: second }] } }
    steps: [{ run: 'echo \${{ matrix.item }} \${{ inputs.target }} \${{ env.OPTIONAL }}' }]
`,
    );
    const bad = (await test.members.validate({
      workflowPath: WORKFLOW_PATH,
      inputs: { flag: 'no', count: 'NaN', target: 'three' },
      env: { OPTIONAL: '' },
    })) as { valid: boolean; diagnostics: { code: string; message: string }[] };
    expect(bad.valid).toBe(false);
    expect(bad.diagnostics.map((row) => row.code)).toEqual(
      expect.arrayContaining(['invalid-input-type', 'invalid-input-option', 'missing-binding']),
    );
    expect(bad.diagnostics.some((row) => row.message.includes('env.OPTIONAL'))).toBe(false);
  });

  it('keeps shell-local or quoted variables unverified rather than declaring shell text invalid', async () => {
    const test = fixture();
    writeFileSync(join(test.cwd, WORKFLOW_PATH), `jobs:\n  build:\n    steps: [{ run: "echo '$WORKFLOW_LOCAL'" }]`);
    expect(await test.members.validate({ workflowPath: WORKFLOW_PATH })).toMatchObject({
      valid: true,
      diagnostics: expect.arrayContaining([
        expect.objectContaining({ code: 'unknown-host-injection', level: 'warning' }),
      ]),
    });
  });

  it('never includes YAML source snippets in parser diagnostics and masks overlapping values once', async () => {
    const test = fixture();
    writeFileSync(join(test.cwd, WORKFLOW_PATH), 'env:\n  TOKEN: private-inline-token\njobs: [');
    const result = await test.members.validate({ workflowPath: WORKFLOW_PATH });
    expect(result).toMatchObject({ valid: false });
    expect(JSON.stringify(result)).not.toContain('private-inline-token');
    expect(secretRedactor(['private', 'a'])('private a')).toBe('[redacted] [redacted]');
  });

  it('rechecks abort after readiness and does not start validation reads after cancellation', async () => {
    const test = fixture();
    test.options.waitForReadiness = vi.fn(async () => {
      test.abort.abort(new Error('cancel during readiness'));
    });
    await expect(test.members.validate({ workflowPath: WORKFLOW_PATH })).rejects.toThrow('cancel during readiness');
    expect(test.options.launch).not.toHaveBeenCalled();
  });

  it('validates input types and honours abort, disposal and dispatcher validation without effects', async () => {
    const test = fixture({ dispatcher: true });
    writeFileSync(join(test.cwd, WORKFLOW_PATH), 'jobs:\n  build:\n    steps: [{ run: echo ok }]');
    for (const input of [
      {},
      { workflowPath: '' },
      { workflowPath: WORKFLOW_PATH, env: { KEY: 4 } },
      { workflowPath: WORKFLOW_PATH, dryRun: true },
    ]) {
      await expect(test.members.validate(input)).rejects.toThrow();
    }
    expect(await test.members.validate({ workflowPath: WORKFLOW_PATH })).toMatchObject({ valid: true });
    test.abort.abort(new Error('cancel validation'));
    await expect(test.members.validate({ workflowPath: WORKFLOW_PATH })).rejects.toThrow('cancel validation');
    const disposed = fixture();
    await disposed.dispose();
    await expect(disposed.members.validate({ workflowPath: WORKFLOW_PATH })).rejects.toThrow('disposed');
    expect(test.options.launch).not.toHaveBeenCalled();
    expect(test.options.snapshot).not.toHaveBeenCalled();
  });

  it('offers only role-authorised child methods and keeps child input/result bodies out of records', async () => {
    const spawnChild = vi.fn(async () => ({ invocationId: 'child-1', state: 'running', private: 'secret result' }));
    const test = fixture({}, { role: 'lead', spawnChild } as unknown as PoWorkflowChildrenSession);
    const record = vi.fn();
    const members = test.namespace.bind({ ...test.run, record }) as Record<
      string,
      (input?: unknown) => Promise<unknown>
    >;
    expect(members.reportCriteria).toBeUndefined();
    expect(test.namespace.declarations).toContain('spawnChild(');
    expect(test.namespace.declarations).not.toContain('reportCriteria(');
    const input = { job: 'review', prompt: 'secret assignment', inputs: { focus: 'secret input' } };
    expect(await members.spawnChild(input)).toHaveProperty('private', 'secret result');
    expect(spawnChild).toHaveBeenCalledWith(input);
    const call = record.mock.calls[0][0];
    expect(call.args).toEqual({ job: 'review', inputKeys: ['focus'] });
    expect(JSON.stringify(call)).not.toContain('secret');
    await expect(members.spawnChild({ ...input, runConfig: { preset: 'admin' } })).rejects.toThrow();
    expect(spawnChild).toHaveBeenCalledOnce();
    const child = fixture(
      {},
      {
        role: 'child',
        reportCriteria: vi.fn(async () => undefined),
        reviewArtifacts: vi.fn(async () => ({ revision: 'rev', artifacts: { 'BRIEFS.md': 'private body' } })),
      },
    );
    const childRecord = vi.fn();
    const childMembers = child.namespace.bind({ ...child.run, record: childRecord }) as Record<
      string,
      (input?: unknown) => Promise<unknown>
    >;
    expect(childMembers.spawnChild).toBeUndefined();
    await expect(childMembers.reportCriteria({ results: { accuracy: { status: 'checked' } } })).resolves.toBeNull();
    expect(await childMembers.reviewArtifacts()).toEqual({
      revision: 'rev',
      artifacts: { 'BRIEFS.md': 'private body' },
    });
    expect(JSON.stringify(childRecord.mock.calls)).not.toContain('private body');
  });

  it('uses the same validated implementation for main-agent-only direct child tools', async () => {
    const reportCriteria = vi.fn(async () => undefined);
    const tools = createWorkflowChildTools({
      sessionId: 'owner',
      capability: { role: 'child', reportCriteria },
      assertAvailable: () => {},
    });
    expect(tools.map((tool) => [tool.name, tool.mainAgentOnly])).toEqual([['workflow_report_criteria', true]]);
    const tool = tools[0];
    const context = { sessionId: 'owner' } as PoHeadlessExecutionContext;
    const input = { results: { accuracy: { status: 'not-met', feedback: 'needs evidence' } } };
    expect(await tool.execute('call', input, undefined, undefined, context)).toMatchObject({ details: null });
    expect(reportCriteria).toHaveBeenCalledWith(input);
    await expect(
      tool.execute('call', input, undefined, undefined, { ...context, sessionId: 'foreign' }),
    ).rejects.toThrow('another session');
    const cancelled = new AbortController();
    cancelled.abort(new Error('cancelled'));
    await expect(tool.execute('call', input, cancelled.signal, undefined, context)).rejects.toThrow('cancelled');
    expect(reportCriteria).toHaveBeenCalledOnce();
    expect(
      createWorkflowChildTools({ sessionId: 'owner', capability: { role: 'consumer' }, assertAvailable: () => {} }),
    ).toEqual([]);
  });
  it('reports a dead run as interrupted without changing its persisted snapshot', async () => {
    const test = fixture();
    test.view.view.stale = true;
    test.view.view.staleReason = 'Workflow process is no longer running: pid 999999';
    const before = structuredClone(test.view);
    const expected = {
      stage: 'error',
      outcome: 'interrupted',
      stale: true,
      staleReason: test.view.view.staleReason,
      errorMessage: test.view.view.staleReason,
    };
    expect(await test.members.status!({ runKey: 'run' })).toMatchObject(expected);
    expect(await test.operations.runAction({ action: 'status', runKey: 'run' })).toMatchObject(expected);
    expect(test.view).toEqual(before);
    // Child status reads the store, never registry folders, and status makes no control mutation.
    expect(test.options.registries).not.toHaveBeenCalled();
    expect(test.control.stop).not.toHaveBeenCalled();
    expect(test.control.pause).not.toHaveBeenCalled();
    expect(test.control.resume).not.toHaveBeenCalled();
  });

  it('reports each call to exec under the workflow tool card that takes the same input', async () => {
    const test = fixture();
    const record = vi.fn();
    const members = test.namespace.bind({ ...test.run, record }) as Record<
      string,
      (input?: unknown) => Promise<unknown>
    >;
    await members.status!({ runKey: 'run' });
    await members.launch!({ workflowPath: WORKFLOW_PATH });
    await expect(members.pause!({ runKey: 'missing' })).rejects.toThrow();
    const calls = record.mock.calls.map(([call]) => call);
    expect(calls.map((call) => [call.name, call.tool, call.args, call.ok])).toEqual([
      ['workflow.status', 'workflow_run', { runKey: 'run', action: 'status' }, true],
      ['workflow.launch', 'launch_workflow', { workflowPath: WORKFLOW_PATH }, true],
      ['workflow.pause', 'workflow_run', { runKey: 'missing', action: 'pause' }, false],
    ]);
    expect(calls[1].result.content).toEqual([{ type: 'text', text: 'launched' }]);
    expect(JSON.parse(calls[2].result.content[0].text)).toHaveProperty('error');
  });
  it('stops only the selected dead generation through its owning registry', async () => {
    const test = fixture();
    test.view.view.stale = true;
    const requestStaleStop = vi.fn(async () => ({ runId: 'generation', schemaVersion: 1, requestedAt: 'now' }));
    const registry = { requestStaleStop } as unknown as WorkflowRegistryService;
    vi.mocked(test.options.registries).mockResolvedValue(new Map([[registry, 'legacy']]));
    expect(
      await test.members.stop!({ runKey: 'run', expectedRunId: 'generation', reason: 'person stopped' }),
    ).toMatchObject({ runId: 'generation' });
    expect(requestStaleStop).toHaveBeenCalledWith('default', 'run', 'person stopped', 'generation', 'owner');
    expect(test.control.stop).not.toHaveBeenCalled();
  });

  it('refuses to reconcile a dead record while this server still holds its launcher', async () => {
    const test = fixture({ holdsRun: () => true });
    test.view.view.stale = true;
    await expect(test.members.stop!({ runKey: 'run', expectedRunId: 'generation' })).rejects.toThrow(
      'still held by this server',
    );
    expect(test.options.registries).not.toHaveBeenCalled();
    expect(test.control.stop).not.toHaveBeenCalled();
  });

  it('has nineteen typed members and returns real discovery, structured launch and generation-checked control results', async () => {
    const test = fixture();
    expect(Object.getPrototypeOf(test.members)).toBeNull();
    expect(Object.keys(test.members)).toEqual([
      'list',
      'requirements',
      'validate',
      'launch',
      'status',
      'pause',
      'resume',
      'stop',
      'steer',
      'listFailed',
      'listRuns',
      'inspectDefinition',
      'recoveryEvidence',
      'recover',
      'abandon',
      'inspectRun',
      'inspectStep',
      'repairRun',
      'helpRepair',
    ]);
    for (const member of Object.keys(test.members)) expect(test.namespace.declarations).toContain(`${member}(`);
    expect(await test.members.list!()).toMatchObject({ workflows: [{ name: 'Test', path: WORKFLOW_PATH }] });
    const result = await test.members.launch!({ workflowPath: WORKFLOW_PATH });
    expect(result).toMatchObject({ message: 'launched', run: { runId: 'generation' } });
    expect(test.options.launch).toHaveBeenCalledWith(
      expect.objectContaining({ workflowPath: join(test.cwd, WORKFLOW_PATH) }),
      test.cwd,
      undefined,
      { helpActive: undefined },
    );
    const status = (await test.members.status!({ runKey: 'run' })) as { jobs: unknown[] };
    status.jobs.push('detached');
    expect(test.view.view.jobs).toEqual([]);
    await test.members.pause!({ runKey: 'run', expectedRunId: 'generation', reason: 'requested' });
    expect(test.control.pause).toHaveBeenCalledWith('run', 'generation', undefined, 'requested');
    expect(await test.operations.runAction({ action: 'status', runKey: 'run' })).toEqual(test.view.view);
  });

  it('shows exact fix content, empty replacements and explicit removals without clipping', async () => {
    const policy = fixture().namespace.approval!.repairRun!;
    const base = { runKey: 'run', workspace: 'default', stage: 'error', revision: 'r', reason: 'test' };
    for (const fix of ['', '  # Fix\n\n' + '😀'.repeat(1000) + '\n', 'x'.repeat(65_536)]) {
      const [resolved] = await policy.resolve!([{ ...base, fix }]);
      expect(await policy.describe(resolved)).toMatchObject({
        source: 'Workflow',
        title: 'Repair workflow run run',
        content: fix,
        details: expect.arrayContaining([{ label: 'fix.md', value: 'Replace with the exact content below' }]),
      });
    }
    expect(await policy.describe({ ...base, fix: null, remove: ['proceed.md'], force: true })).toMatchObject({
      details: expect.arrayContaining([
        { label: 'fix.md', value: 'Remove' },
        { label: 'proceed.md', value: 'Remove' },
        { label: 'Force', value: 'Allow repair even if the run process is still alive.' },
      ]),
    });
    await expect(policy.describe({ ...base, fix: '😀'.repeat(32_769) })).rejects.toThrow('content limit');
    await expect(policy.describe({ ...base, fix: 'text', remove: ['fix.md'] })).rejects.toThrow('both');
    await expect(policy.describe({ ...base, workspace: 'x'.repeat(301) })).rejects.toThrow('safely');
    await expect(policy.describe({})).rejects.toThrow();
  });

  it('lists each replacement record change and refuses unsafe or stale comparisons', async () => {
    const before = {
      stage: 'error',
      job: 'old',
      continueOnError: true,
      env: { large: 'x'.repeat(400) },
      displayName: 'Run',
      dryRun: false,
      runKey: 'run',
      workspace: 'default',
      startedAt: 'now',
      workflowPath: 'test.yml',
    };
    const state = { stage: 'error', revision: 'r', files: { 'run.json': JSON.stringify(before) } };
    const registry = { inspectRunState: vi.fn(async () => [state]) } as unknown as WorkflowRegistryService;
    const test = fixture({ registries: vi.fn(async () => new Map([[registry, 'legacy']])) });
    const policy = test.namespace.approval!.repairRun!;
    const base = { runKey: 'run', workspace: 'default', stage: 'error', revision: 'r', reason: 'test' };
    const { continueOnError: _removed, ...kept } = before;
    const record = { ...kept, stage: 'completed', job: 'new', exitCode: 1 };
    expect((await policy.resolve!([{ ...base, record: { ...record, ignored: 'not stored' } }]))[0]).toMatchObject({
      record,
    });
    expect(await policy.describe({ ...base, record })).toMatchObject({
      details: [
        { label: 'Run', value: 'run' },
        { label: 'Workspace', value: 'default' },
        { label: 'Stage', value: 'error' },
        { label: 'Reason', value: 'test' },
        { label: 'stage', value: '"error" → "completed"' },
        { label: 'job', value: '"old" → "new"' },
        { label: 'continueOnError', value: 'true → (not set)' },
        { label: 'exitCode', value: '(not set) → 1' },
      ],
    });
    for (const unsafe of [
      { ...before, job: 'x'.repeat(301) },
      { ...before, job: undefined },
      {
        ...before,
        cliAgent: 'a',
        errorMessage: 'a',
        failedJob: 'a',
        finishedAt: 'a',
        prompt: 'a',
        runner: 'a',
        command: 'a',
        choice: 'a',
        profile: 'a',
      },
    ])
      await expect(policy.describe({ ...base, record: unsafe })).rejects.toThrow();
    await expect(policy.describe({ ...base, record, revision: 'stale' })).rejects.toThrow('changed');
    state.files['run.json'] = 'broken';
    await expect(policy.describe({ ...base, record })).rejects.toThrow();
  });

  it('resolves abandonment to the failed run workspace and shows its affected job', async () => {
    const record = { runKey: 'run', workspace: 'actual', stage: 'error', failedJob: 'build', job: 'selected' };
    const registry = {
      listRuns: vi.fn(async (workspace?: string) => (!workspace || workspace === record.workspace ? [record] : [])),
    } as unknown as WorkflowRegistryService;
    const test = fixture({ registries: vi.fn(async () => new Map([[registry, 'legacy']])) });
    const policy = test.namespace.approval!.abandon!;
    const resolved = await policy.resolve!([{ runKey: 'run' }]);
    expect(resolved).toEqual([{ runKey: 'run', workspace: 'actual' }]);
    expect(await policy.describe(resolved[0])).toMatchObject({
      source: 'Workflow',
      title: 'Abandon workflow run run',
      details: [
        { label: 'Run', value: 'run' },
        { label: 'Workspace', value: 'actual' },
        { label: 'Job', value: 'build' },
        { label: 'Last error', value: 'No cause recorded' },
        { label: 'Lock held', value: 'No' },
      ],
    });
    expect(registry.listRuns).toHaveBeenLastCalledWith('actual');
    vi.mocked(registry.listRuns).mockResolvedValue([record, { ...record, workspace: 'other' }] as never);
    await expect(policy.resolve!([{ runKey: 'run' }])).rejects.toThrow('more than one workspace');
    vi.mocked(registry.listRuns).mockResolvedValue([]);
    await expect(policy.resolve!([{ runKey: 'missing' }])).rejects.toThrow('No failed');
  });

  it('skips repairRun approval only while Help mode is on and the record leaves identity alone', async () => {
    let help = true;
    const test = fixture({ isHelpActive: () => help });
    const applies = test.namespace.approval!.repairRun!.applies!;
    const base = { runKey: 'run', workspace: 'default', stage: 'error', revision: 'r', reason: 'test' };
    expect(await applies({ ...base, fix: 'retry' })).toBe(false);
    expect(await applies({ ...base, record: { stage: 'error', fixLoopCycle: 0 } })).toBe(false);
    for (const key of ['allocation', 'admission', 'identities'])
      expect(await applies({ ...base, record: { stage: 'error', [key]: {} } })).toBe(true);
    help = false;
    expect(await applies({ ...base, fix: 'retry' })).toBe(true);
    expect(await fixture().namespace.approval!.repairRun!.applies!({ ...base, fix: 'retry' })).toBe(true);
    expect(test.namespace.approval!.abandon!.applies).toBeUndefined();
  });

  it('asks the person from the fourth recovery, also in Help mode, but never for a dry run', async () => {
    const record = {
      runKey: 'run',
      workspace: 'actual',
      stage: 'error',
      failedJob: 'build',
      errorMessage: 'boom',
      recoveries: 2,
    };
    const registry = { listRuns: vi.fn(async () => [record]) } as unknown as WorkflowRegistryService;
    const test = fixture({
      isHelpActive: () => true,
      registries: vi.fn(async () => new Map([[registry, 'legacy']])),
    });
    const policy = test.namespace.approval!.recover!;
    expect(await policy.applies!({ runKey: 'run' })).toBe(false);
    record.recoveries = 3;
    expect(await policy.applies!({ runKey: 'run' })).toBe(true);
    expect(await policy.applies!({ runKey: 'run', dryRun: true })).toBe(false);
    expect(await policy.resolve!([{ runKey: 'run' }])).toEqual([{ runKey: 'run', workspace: 'actual' }]);
    expect(await policy.describe({ runKey: 'run', workspace: 'actual' })).toMatchObject({
      title: 'Recover workflow run run again',
      summary: expect.stringContaining('recovered 3 times'),
      details: expect.arrayContaining([{ label: 'Last error', value: 'boom' }]),
    });
  });

  it('binds a recovery to the attempt it checked, so neither a race nor a stale approval spends an unapproved one', async () => {
    const record: Record<string, unknown> = { runKey: 'run', workspace: 'default', stage: 'error', runId: 'a' };
    const registry = { listRuns: vi.fn(async () => [record]) } as unknown as WorkflowRegistryService;
    const test = fixture({ registries: vi.fn(async () => new Map([[registry, 'legacy']])) });
    const policy = test.namespace.approval!.recover!;

    // A free recovery still forwards the attempt it checked, for the service's checks around its claim.
    await test.members.recover!({ runKey: 'run' });
    expect(test.options.recover).toHaveBeenLastCalledWith(
      'legacy',
      { runKey: 'run', workspace: 'default', expectedRunId: 'a' },
      expect.any(Object),
    );

    // Gated at count 2, but another recovery reached 3 first: refused, nothing ran.
    record.recoveries = 2;
    expect(await policy.applies!({ runKey: 'run' })).toBe(false);
    Object.assign(record, { runId: 'b', recoveries: 3 });
    vi.mocked(test.options.recover).mockClear();
    await expect(test.members.recover!({ runKey: 'run' })).rejects.toThrow("needs the person's approval");

    // The approval pins the attempt the person saw; it recovers that one and no later one.
    const [pinned] = await policy.resolve!([{ runKey: 'run' }]);
    expect(pinned).toEqual({ runKey: 'run', workspace: 'default', expectedRunId: 'b' });
    expect(await policy.describe(pinned)).toMatchObject({
      details: expect.arrayContaining([{ label: 'Attempt', value: 'b' }]),
    });
    record.runId = 'c';
    await expect(test.members.recover!(pinned)).rejects.toThrow('attempt changed');
    expect(test.options.recover).not.toHaveBeenCalled();
    record.runId = 'b';
    await test.members.recover!(pinned);
    expect(test.options.recover).toHaveBeenCalledWith(
      'legacy',
      { runKey: 'run', workspace: 'default', expectedRunId: 'b' },
      expect.any(Object),
    );

    // A dry run, asked for or recorded, is never held back.
    await test.members.recover!({ runKey: 'run', dryRun: true });
    record.dryRun = true;
    expect(await policy.applies!({ runKey: 'run' })).toBe(false);
    await test.members.recover!({ runKey: 'run' });
  });

  it('refuses a recovery that cannot run before any approval card', async () => {
    const record: Record<string, unknown> = {
      runKey: 'run',
      workspace: 'default',
      stage: 'error',
      runId: 'a',
      recoveries: 3,
    };
    const registry = { listRuns: vi.fn(async () => [record]) } as unknown as WorkflowRegistryService;
    let pending = true;
    const test = fixture({
      registries: vi.fn(async () => new Map([[registry, 'legacy']])),
      isLiveOwner: (owner) => owner === 'other',
      approvals: () =>
        ({ unsettled: async () => (pending ? [{ state: 'pending' }] : []) }) as unknown as ReturnType<
          NonNullable<WorkflowOperationsOptions['approvals']>
        >,
    });
    const applies = test.namespace.approval!.recover!.applies!;
    expect(await applies({ runKey: 'run' })).toBe(true);

    record.wait = { job: 'build', entries: [{ sessionId: 'step', stepName: 'deploy' }] };
    await expect(applies({ runKey: 'run' })).rejects.toThrow("waits for the person's approval");
    pending = false;
    expect(await applies({ runKey: 'run' })).toBe(true);

    record.admission = { ownerSessionId: 'other', launcherSessionId: 'other' };
    await expect(applies({ runKey: 'run' })).rejects.toThrow('live workflow session other');

    record.admission = { ownerSessionId: 'owner', launcherSessionId: 'owner', settlement: { outcome: 'abandoned' } };
    await expect(applies({ runKey: 'run' })).rejects.toThrow('abandoned');
    await expect(test.members.recover!({ runKey: 'run', expectedRunId: 'a' })).rejects.toThrow('abandoned');
    expect(test.options.recover).not.toHaveBeenCalled();
  });
  it('forwards the live Help getter to launch and recover as a host-only option', async () => {
    const isHelpActive = () => true;
    const registry = {
      listRuns: vi.fn(async () => [{ runKey: 'run', workspace: 'default', stage: 'error', env: {} }]),
    } as unknown as WorkflowRegistryService;
    const test = fixture({ isHelpActive, registries: vi.fn(async () => new Map([[registry, 'legacy']])) });
    await test.members.launch!({ workflowPath: WORKFLOW_PATH });
    expect(test.options.launch).toHaveBeenCalledWith(expect.any(Object), test.cwd, undefined, {
      helpActive: isHelpActive,
    });
    expect(vi.mocked(test.options.launch).mock.calls[0]![0]).not.toHaveProperty('helpActive');
    await test.members.recover!({ runKey: 'run', workspace: 'default' });
    expect(test.options.recover).toHaveBeenCalledWith(
      'legacy',
      { runKey: 'run', workspace: 'default' },
      { helpActive: isHelpActive },
    );
  });

  it('refuses another session, invalid inputs, aborted or disposed bindings and an unavailable runtime before effects', async () => {
    const test = fixture();
    expect(() => test.namespace.bind({ ...test.run, sessionId: 'foreign' })).toThrow('another session');
    await expect(test.members.pause!({ runKey: 'run' })).rejects.toThrow('expectedRunId');
    await expect(test.members.status!({ runKey: '', extra: true })).rejects.toThrow();
    await expect(test.members.launch!({ workflowPath: 'a', unexpected: true })).rejects.toThrow();
    expect(test.options.launch).not.toHaveBeenCalled();
    test.abort.abort();
    await expect(test.members.launch!({ workflowPath: 'a' })).rejects.toThrow();
    const disposed = fixture();
    await disposed.dispose();
    await expect(disposed.members.launch!({ workflowPath: 'a' })).rejects.toThrow('disposed');
    const unavailable = fixture({
      assertAvailable: () => {
        throw new Error('unavailable');
      },
    });
    await expect(unavailable.members.launch!({ workflowPath: 'a' })).rejects.toThrow('unavailable');
    expect(unavailable.options.launch).not.toHaveBeenCalled();
  });

  it('shares the serial mutation queue with direct operations and survives rejected predecessors', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: string[] = [];
    const test = fixture({
      launch: vi.fn(async (input) => {
        calls.push(input.workflowPath);
        if (calls.length === 1) {
          await blocked;
          throw new Error('first launch refused');
        }
        return { message: 'launched' };
      }),
    });
    const first = test.members.launch!({ workflowPath: 'first' });
    const failure = expect(first).rejects.toThrow('first launch refused');
    const second = test.operations.launch({ workflowPath: 'second' }, test.cwd);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    release();
    await failure;
    await expect(second).resolves.toEqual({ message: 'launched' });
    expect(calls).toEqual([join(test.cwd, 'first'), join(test.cwd, 'second')]);
  });

  it('rechecks cancellation when a queued call starts and does not undo a committed launch at exec disposal', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const launch = vi.fn(async () => {
      await blocked;
      return { message: 'committed' };
    });
    const test = fixture({ launch });
    const first = test.operations.launch({ workflowPath: 'first' }, test.cwd);
    const second = test.members.launch!({ workflowPath: 'second' });
    const cancelled = expect(second).rejects.toThrow('disposed');
    await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
    await test.dispose();
    release();
    await expect(first).resolves.toEqual({ message: 'committed' });
    await cancelled;
    expect(launch).toHaveBeenCalledOnce();
  });

  it('fences every dispatcher inspection/control/recovery method before accessing state', async () => {
    const test = fixture({ dispatcher: true });
    const parameters = { runKey: 'run', expectedRunId: 'generation' };
    for (const name of ['status', 'pause', 'resume', 'stop', 'listFailed', 'listRuns', 'recoveryEvidence', 'recover']) {
      const input = ['pause', 'resume', 'stop'].includes(name) ? parameters : { runKey: 'run' };
      await expect(test.members[name]!(input)).rejects.toThrow(
        'Dispatcher sessions can only list, discover requirements, validate, inspect definitions or launch',
      );
    }
    expect(test.options.snapshot).not.toHaveBeenCalled();
    expect(test.options.registries).not.toHaveBeenCalled();
    expect(test.options.waitForReadiness).not.toHaveBeenCalled();
    await expect(test.members.list!()).resolves.toMatchObject({ workflows: [{ name: 'Test' }] });
    await expect(test.members.inspectDefinition!({ path: WORKFLOW_PATH, template: true })).resolves.toMatchObject({
      template: true,
      definition: { name: 'Test' },
      jobOrder: [],
    });
    await expect(test.members.launch!({ workflowPath: WORKFLOW_PATH })).resolves.toMatchObject({
      message: 'launched',
    });
  });

  it('lists run summaries in every stage, filtered by stage, workspace and run key', async () => {
    const record = (runKey: string, stage: string, extra: Record<string, unknown> = {}) => ({
      runKey,
      workspace: 'default',
      displayName: runKey,
      stage,
      startedAt: '2026-01-01T00:00:00Z',
      env: { SECRET: 'hidden' },
      ...extra,
    });
    const listRuns = vi.fn(async () => [
      record('a', 'running'),
      record('b', 'completed', { outcome: 'success', finishedAt: '2026-01-02T00:00:00Z' }),
      record('c', 'error', { outcome: 'failed', failedJob: 'build' }),
    ]);
    const registry = { listRuns } as unknown as WorkflowRegistryService;
    const test = fixture({ registries: vi.fn(async () => new Map([[registry, 'legacy']])) });
    const all = (await test.members.listRuns!()) as Record<string, unknown>[];
    expect(all.map((run) => run.stage)).toEqual(['running', 'completed', 'error']);
    expect(all[1]).toEqual({
      runKey: 'b',
      workspace: 'default',
      displayName: 'b',
      stage: 'completed',
      outcome: 'success',
      startedAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-02T00:00:00Z',
    });
    expect(JSON.stringify(all)).not.toContain('hidden');
    expect(await test.members.listRuns!({ stage: 'error' })).toEqual([
      expect.objectContaining({ runKey: 'c', failedJob: 'build' }),
    ]);
    expect(await test.members.listRuns!({ runKey: 'a' })).toEqual([expect.objectContaining({ stage: 'running' })]);
    await test.members.listRuns!({ workspace: 'other' });
    expect(listRuns).toHaveBeenLastCalledWith('other');
    await expect(test.members.listRuns!({ stage: 'unknown' })).rejects.toThrow();
  });

  it('inspects a definition through the shared parser, narrowing job order and accepting templates', async () => {
    const test = fixture();
    writeFileSync(
      join(test.cwd, 'two.workflow.yml'),
      'name: Two\njobs:\n  a:\n    steps:\n      - run: echo a\n  b:\n    needs: [a]\n    steps:\n      - run: echo b\n',
    );
    expect(await test.members.inspectDefinition!({ path: 'two.workflow.yml' })).toMatchObject({
      template: false,
      jobOrder: ['a', 'b'],
    });
    expect(await test.members.inspectDefinition!({ path: 'two.workflow.yml', job: 'a' })).toMatchObject({
      jobOrder: ['a'],
    });
    await expect(test.members.inspectDefinition!({ path: '' })).rejects.toThrow();
    expect(test.options.launch).not.toHaveBeenCalled();
  });

  it('refuses all 14 mutating workflow members for subagents while keeping read-only members open', async () => {
    const leadSession = {
      role: 'lead' as const,
      spawnChild: vi.fn(async () => ({ childRunKey: 'child-1', status: 'running' })),
      childStatus: vi.fn(async () => ({ childRunKey: 'child-1', status: 'running' })),
      children: vi.fn(async () => []),
    } as unknown as PoWorkflowChildrenSession;
    const childSession = {
      role: 'child' as const,
      reportCriteria: vi.fn(async () => undefined),
      reviewArtifacts: vi.fn(async () => ({ artifacts: [] })),
      assignment: vi.fn(async () => ({ job: 'build', step: 'run' })),
    } as unknown as PoWorkflowChildrenSession;
    const outcome = {
      context: vi.fn(async () => ({ brief: 'check' })),
      record: vi.fn(async () => ({ recorded: true })),
    } as never;
    const test = fixture({ isHelpActive: () => true }, undefined, 'personal');
    const leadNamespace = createWorkflowNamespace({
      sessionId: 'owner',
      cwd: test.cwd,
      operations: test.operations,
      children: leadSession,
      outcome,
      storedDefinitions: true,
      assertAvailable: test.options.assertAvailable,
      isHelpActive: () => true,
    });
    const leadSubagent = leadNamespace.bind({ ...test.run, caller: 'child' }) as Record<
      string,
      (input?: unknown) => Promise<unknown>
    >;
    const leadMutating = [
      'launch',
      'pause',
      'resume',
      'stop',
      'steer',
      'recover',
      'abandon',
      'repairRun',
      'helpRepair',
      'deleteDefinition',
      'spawnChild',
      'complete',
      'fail',
      'fix',
    ] as const;
    for (const member of leadMutating) {
      await expect(leadSubagent[member]!({})).rejects.toThrow(`workflow.${member} needs the main agent.`);
    }
    const childNamespace = createWorkflowNamespace({
      sessionId: 'owner',
      cwd: test.cwd,
      operations: test.operations,
      children: childSession,
      storedDefinitions: true,
      assertAvailable: test.options.assertAvailable,
      isHelpActive: () => true,
    });
    for (const namespace of [fixture().namespace, test.namespace, leadNamespace, childNamespace]) {
      assertCodemodeContract({ namespace, run: test.run });
    }
    const childSubagent = childNamespace.bind({ ...test.run, caller: 'child' }) as Record<
      string,
      (input?: unknown) => Promise<unknown>
    >;
    await expect(childSubagent.reportCriteria!({})).rejects.toThrow('workflow.reportCriteria needs the main agent.');
    // Read-only members remain callable by subagents.
    await expect(leadSubagent.list!()).resolves.toMatchObject({ workflows: [{ name: 'Test' }] });
    await expect(leadSubagent.status!({ runKey: 'run' })).resolves.toMatchObject({ runKey: 'run' });
    await expect(leadSubagent.children!()).resolves.toEqual([]);
    await expect(leadSubagent.context!()).resolves.toEqual({ brief: 'check' });
    await expect(childSubagent.assignment!()).resolves.toEqual({ job: 'build', step: 'run' });
    await expect(childSubagent.reviewArtifacts!()).resolves.toEqual({ artifacts: [] });
  });

  it('requires human approval for repairRun when delegated or forced even in Help mode', async () => {
    const test = fixture({ isHelpActive: () => true });
    const policy = test.namespace.approval!.repairRun!;
    const baseInput = { runKey: 'run', workspace: 'default', stage: 'error', revision: 'rev', reason: 'fix' };
    expect(await policy.applies!(baseInput, { arguments: [baseInput], delegated: false })).toBe(false);
    expect(await policy.applies!(baseInput, { arguments: [baseInput], delegated: true })).toBe(true);
    expect(await policy.applies!({ ...baseInput, force: true }, { arguments: [{ ...baseInput, force: true }] })).toBe(
      true,
    );
  });

  it('keeps recoveryEvidence and recoverTarget read-only for stale runs, reconciles only inside recover, and discloses ownership transfer', async () => {
    const staleRecord = {
      runKey: 'stale-run',
      runId: 'gen-stale',
      workspace: 'default',
      displayName: 'Stale',
      workflowPath: WORKFLOW_PATH,
      stage: 'running' as const,
      stale: true,
      staleReason: 'Workflow process is no longer running: pid 99999',
      pid: 99999,
      startedAt: '2026-01-01T00:00:00Z',
      env: { PO_SESSION_ID: 'dead-owner' },
    };
    const reconcileStaleRun = vi.fn(async () => ({
      ...staleRecord,
      stage: 'error' as const,
      outcome: 'interrupted' as const,
    }));
    const registry = {
      listRuns: vi.fn(async () => [staleRecord]),
      runDirectoryFor: vi.fn(async () => '/nonexistent'),
      readProgress: vi.fn(async () => []),
      reconcileStaleRun,
    } as unknown as WorkflowRegistryService;
    const test = fixture({
      registries: vi.fn(async () => new Map([[registry, 'legacy']])),
      isLiveOwner: () => false,
      holdsRun: () => false,
    });
    const evidence = await test.members.recoveryEvidence!({ runKey: 'stale-run' });
    expect(evidence).toMatchObject({ runKey: 'stale-run', workspace: 'default' });
    const target = await test.operations.recoverTarget({ runKey: 'stale-run' });
    expect(target).toMatchObject({ runKey: 'stale-run', runId: 'gen-stale', previousOwnerSessionId: 'dead-owner' });
    expect(reconcileStaleRun).not.toHaveBeenCalled();

    const ack = (await test.members.recover!({ runKey: 'stale-run' })) as { message: string };
    expect(reconcileStaleRun).toHaveBeenCalledWith(staleRecord, 'dead-owner');
    expect(ack.message).toContain('Ownership transferred from dead session dead-owner to owner.');

    // Admitted stale run still refuses recovery outside its original owner session.
    const admittedRecord = {
      ...staleRecord,
      runKey: 'admitted-stale',
      admission: { ownerSessionId: 'dead-owner', allocationId: 'alloc-1', admittedAt: '2026-01-01T00:00:00Z' },
    };
    const admittedRegistry = {
      listRuns: vi.fn(async () => [admittedRecord]),
      runDirectoryFor: vi.fn(async () => '/nonexistent'),
      readProgress: vi.fn(async () => []),
      reconcileStaleRun,
    } as unknown as WorkflowRegistryService;
    const admittedTest = fixture({
      registries: vi.fn(async () => new Map([[admittedRegistry, 'legacy']])),
      isLiveOwner: () => false,
      holdsRun: () => false,
    });
    await expect(admittedTest.members.recover!({ runKey: 'admitted-stale' })).rejects.toThrow('original owner session');
  });

  it('lets a launcher stop waiting, live, and stale dead-owner runs without controls.get(home) while keeping pause/resume owner-only', async () => {
    const handedView: ParsedWorkflowRun = {
      piSessionId: 'wf-owner',
      launcherSessionId: 'owner',
      registryHome: 'child-home',
      view: {
        runKey: 'handed',
        runId: 'gen-1',
        workspace: 'default',
        displayName: 'Handed',
        workflowPath: WORKFLOW_PATH,
        stage: 'running',
        startedAt: '2026-01-01T00:00:00Z',
        ownerSessionId: 'wf-owner',
        launcherSessionId: 'owner',
        jobs: [],
      },
    };
    const requestStop = vi.fn(async () => ({ runId: 'gen-1', schemaVersion: 1 as const, requestedAt: 'now' }));
    const requestLauncherStaleStop = vi.fn(async () => ({
      runId: 'gen-1',
      schemaVersion: 1 as const,
      requestedAt: 'now',
    }));
    const clearWait = vi.fn(async () => undefined);
    const readRunByKey = vi.fn(async () => ({
      runKey: 'handed',
      runId: 'gen-1',
      workspace: 'default',
      stage: 'error',
      wait: { entries: [{ stepName: 'Gate', sessionId: 'step-1', approvalIds: ['ap-1'] }] },
    }));
    const registry = {
      requestStop,
      requestLauncherStaleStop,
      clearWait,
      readRunByKey,
    } as unknown as WorkflowRegistryService;

    // Live run: launcher stops via registry.requestStop with empty controls map.
    const liveTest = fixture({
      snapshot: vi.fn(async () => [handedView]),
      controls: new Map(),
      registries: vi.fn(async () => new Map([[registry, 'child-home']])),
      isLiveOwner: () => true,
    });
    await expect(liveTest.members.pause!({ runKey: 'handed', expectedRunId: 'gen-1' })).rejects.toThrow(
      'belongs to workflow session wf-owner',
    );
    await expect(liveTest.members.resume!({ runKey: 'handed', expectedRunId: 'gen-1' })).rejects.toThrow(
      'belongs to workflow session wf-owner',
    );
    await expect(
      liveTest.members.stop!({ runKey: 'handed', expectedRunId: 'gen-1', reason: 'cancel' }),
    ).resolves.toMatchObject({
      runId: 'gen-1',
    });
    expect(requestStop).toHaveBeenCalledWith('default', 'handed', 'cancel', 'gen-1');

    // Waiting run: launcher stops via releaseWait.
    const waitingTest = fixture({
      snapshot: vi.fn(async () => [{ ...handedView, waiting: true as const }]),
      controls: new Map(),
      registries: vi.fn(async () => new Map([[registry, 'child-home']])),
      isLiveOwner: () => true,
    });
    await expect(waitingTest.members.stop!({ runKey: 'handed', expectedRunId: 'gen-1' })).resolves.toMatchObject({
      runId: 'gen-1',
    });
    expect(clearWait).toHaveBeenCalledOnce();

    // Stale dead-owner run: launcher stops via requestLauncherStaleStop; live owner is refused.
    const staleView: ParsedWorkflowRun = { ...handedView, view: { ...handedView.view, stale: true } };
    const staleLiveOwnerTest = fixture({
      snapshot: vi.fn(async () => [staleView]),
      controls: new Map(),
      registries: vi.fn(async () => new Map([[registry, 'child-home']])),
      isLiveOwner: () => true,
    });
    await expect(staleLiveOwnerTest.members.stop!({ runKey: 'handed', expectedRunId: 'gen-1' })).rejects.toThrow(
      'belongs to live workflow session wf-owner',
    );

    const staleDeadOwnerTest = fixture({
      snapshot: vi.fn(async () => [staleView]),
      controls: new Map(),
      registries: vi.fn(async () => new Map([[registry, 'child-home']])),
      isLiveOwner: () => false,
    });
    await expect(staleDeadOwnerTest.members.stop!({ runKey: 'handed', expectedRunId: 'gen-1' })).resolves.toMatchObject(
      {
        runId: 'gen-1',
      },
    );
    expect(requestLauncherStaleStop).toHaveBeenCalledWith('default', 'handed', undefined, 'gen-1', 'owner');
  });

  it('pins abandon to runId, checks live owner in abandonTarget, and shows error and lock status on card', async () => {
    const record: Record<string, unknown> = {
      runKey: 'run',
      workspace: 'actual',
      runId: 'gen-1',
      stage: 'error',
      failedJob: 'build',
      errorMessage: 'compile failed',
      admission: { ownerSessionId: 'owner', launcherSessionId: 'launcher' },
    };
    const registry = {
      listRuns: vi.fn(async () => [record]),
      runRef: vi.fn(() => ({ runId: 'gen-1', workspace: 'actual', runKey: 'run' })),
      readRunByKey: vi.fn(async () => record),
    } as unknown as WorkflowRegistryService;
    const test = fixture({
      registries: vi.fn(async () => new Map([[registry, 'legacy']])),
      isLiveOwner: (owner) => owner === 'live-other',
    });
    const policy = test.namespace.approval!.abandon!;

    // Pins expectedRunId and describes Last error + Lock held.
    const [resolved] = await policy.resolve!([{ runKey: 'run' }]);
    expect(resolved).toEqual({ runKey: 'run', workspace: 'actual', expectedRunId: 'gen-1' });
    expect(await policy.describe(resolved)).toMatchObject({
      source: 'Workflow',
      title: 'Abandon workflow run run',
      details: [
        { label: 'Run', value: 'run' },
        { label: 'Workspace', value: 'actual' },
        { label: 'Job', value: 'build' },
        { label: 'Last error', value: 'compile failed' },
        { label: 'Lock held', value: 'Yes (coordinator will be asked to release it)' },
      ],
    });

    // Rejects mismatched expectedRunId both in abandonTarget and abandon.
    await expect(policy.resolve!([{ runKey: 'run', expectedRunId: 'stale' }])).rejects.toThrow(
      'This workflow attempt changed',
    );
    await expect(test.members.abandon!({ runKey: 'run', workspace: 'actual', expectedRunId: 'stale' })).rejects.toThrow(
      'This workflow attempt changed',
    );

    // Rejects live other-owner run inside abandonTarget before raising a card.
    record.admission = { ownerSessionId: 'live-other', launcherSessionId: 'launcher' };
    await expect(policy.resolve!([{ runKey: 'run' }])).rejects.toThrow('belongs to live workflow session live-other');
    await expect(policy.describe({ runKey: 'run' })).rejects.toThrow('belongs to live workflow session live-other');
  });

  it('does not remove a replacement written while the approved bytes are being hashed', async () => {
    const test = fixture({}, undefined, 'host');
    const target = join(test.cwd, 'stored', WORKFLOW_PATH);
    writeFileSync(target, 'one');
    const [pinned] = await test.namespace.approval!.deleteDefinition!.resolve!([
      { source: 'host', key: WORKFLOW_PATH },
    ]);
    test.options.runtime = {
      ...test.options.runtime,
      sha256Hex: async () => {
        writeFileSync(target, 'two');
        return '7692c3ad3540bb803c020b3aee66cd8887123234ea0c6e7143c0add73ff431ed';
      },
    };
    await expect(test.members.deleteDefinition!(pinned)).rejects.toThrow('changed since approval');
    expect(existsSync(target)).toBe(true);
  });

  it('pins deleteDefinition to file sha256 and refuses if content changed since approval', async () => {
    const test = fixture({}, undefined, 'host');
    const target = join(test.cwd, 'stored', WORKFLOW_PATH);
    writeFileSync(target, Uint8Array.of(0, 255, 128));
    const policy = test.namespace.approval!.deleteDefinition!;
    const [pinned] = await policy.resolve!([{ source: 'host', key: WORKFLOW_PATH }]);
    expect(pinned).toMatchObject({
      source: 'host',
      key: WORKFLOW_PATH,
      expectedSha256: 'f742b965f156c10374bc23aea96e3a8aff8facd6fc079defeaa30219ad86f211',
    });
    expect(policy.describe(pinned)).toMatchObject({
      source: 'Workflow',
      title: `Delete stored workflow ${WORKFLOW_PATH}`,
      details: expect.arrayContaining([
        { label: 'Source', value: 'host' },
        { label: 'Definition', value: WORKFLOW_PATH },
        { label: 'SHA-256', value: (pinned as { expectedSha256: string }).expectedSha256 },
      ]),
    });

    // Mutate file after approval: delete refuses and leaves file untouched.
    writeFileSync(target, 'name: Modified\njobs: {}\n');
    await expect(test.members.deleteDefinition!(pinned)).rejects.toThrow('changed since approval');
    expect(existsSync(target)).toBe(true);

    // Re-pin matches and deletes cleanly.
    const [rePinned] = await policy.resolve!([{ source: 'host', key: WORKFLOW_PATH }]);
    expect(await test.members.deleteDefinition!(rePinned)).toEqual({
      source: 'host',
      key: WORKFLOW_PATH,
      deleted: true,
    });
    expect(existsSync(target)).toBe(false);
  });

  it('pre-rejects non-Help budget lowering in repairRun.describe before emitting a card', async () => {
    let help = false;
    const baseRecord = {
      runKey: 'run',
      workspace: 'default',
      stage: 'error',
      displayName: 'Run',
      workflowPath: '/tmp/test.workflow.yml',
      dryRun: false,
      startedAt: '2026-01-01T00:00:00.000Z',
    };
    const state = {
      workspace: 'default',
      runKey: 'run',
      stage: 'error' as const,
      revision: 'rev-1',
      files: {
        'run.json': JSON.stringify({
          ...baseRecord,
          fixLoopCycle: 3,
          recoveries: 2,
        }),
      },
    };
    const registry = {
      inspectRunState: vi.fn(async () => [state]),
    } as unknown as WorkflowRegistryService;
    const test = fixture({
      isHelpActive: () => help,
      registries: vi.fn(async () => new Map([[registry, 'legacy']])),
    });
    const policy = test.namespace.approval!.repairRun!;
    const base = { runKey: 'run', workspace: 'default', stage: 'error', revision: 'rev-1', reason: 'lower budget' };

    await expect(policy.describe({ ...base, record: { ...baseRecord, fixLoopCycle: 1 } })).rejects.toThrow(
      'Lowering a workflow budget needs Help mode.',
    );

    help = true;
    await expect(policy.describe({ ...base, record: { ...baseRecord, fixLoopCycle: 1 } })).resolves.toMatchObject({
      source: 'Workflow',
      title: 'Repair workflow run run',
    });
  });

  it('shows runner, dry run, Help YAML adoption, and dead-owner transfer on the recover card', async () => {
    const record = {
      runKey: 'run',
      workspace: 'actual',
      runId: 'gen-4',
      stage: 'error',
      failedJob: 'build',
      errorMessage: 'timeout',
      runner: 'claude',
      recoveries: 3,
      env: { PO_SESSION_ID: 'dead-owner' },
    };
    const registry = { listRuns: vi.fn(async () => [record]) } as unknown as WorkflowRegistryService;
    const test = fixture({
      isHelpActive: () => true,
      isLiveOwner: () => false,
      registries: vi.fn(async () => new Map([[registry, 'legacy']])),
    });
    const policy = test.namespace.approval!.recover!;
    const card = await policy.describe({ runKey: 'run', workspace: 'actual' });
    expect(card).toMatchObject({
      source: 'Workflow',
      title: 'Recover workflow run run again',
      details: expect.arrayContaining([
        { label: 'Runner', value: 'claude' },
        { label: 'Dry run', value: 'No' },
        { label: 'YAML edits', value: 'Help mode is active; workflow YAML edits will be adopted.' },
        { label: 'Ownership', value: 'Transfers PO_SESSION_ID from dead session dead-owner to this session' },
      ]),
    });
    expect(card.details!.length).toBeLessThanOrEqual(12);
  });

  it('inspectStep reads bounded live messages, artifacts, and ledger for owned non-restricted agent steps', async () => {
    const runDir = mkdtempSync(join(tmpdir(), 'po-workflow-inspect-step-'));
    directories.push(runDir);
    writeFileSync(join(runDir, 'notes.md'), '# hello\n', 'utf8');
    const record = {
      runKey: 'run',
      workspace: 'default',
      runId: 'run-live-1',
      stage: 'running' as const,
      displayName: 'Run',
      workflowPath: '/tmp/test.workflow.yml',
      dryRun: false,
      startedAt: '2026-01-01T00:00:00.000Z',
      env: { PO_SESSION_ID: 'owner' },
      runDirectory: {
        description: 'Run output',
        entries: [{ path: 'notes.md', kind: 'file' as const, description: 'Notes', 'produced-by': ['build'] }],
      },
    };
    const registry = {
      readRunByKey: vi.fn(async () => record),
      readProgress: vi.fn(async () => [
        {
          type: 'step',
          status: 'running',
          job: 'build',
          step: 'agent-step',
          ref: { kind: 'session', id: 'step-sess-1', label: 'agent-step' },
        },
      ]),
      runDirectoryFor: vi.fn(async () => runDir),
    } as unknown as WorkflowRegistryService;
    const readStepMessages = vi.fn(async () => [
      { role: 'assistant', text: 'newest' },
      { role: 'user', text: 'x'.repeat(200) },
    ]);
    const test = fixture({
      registries: vi.fn(async () => new Map([[registry, 'legacy']])),
      isLiveOwner: (id) => id === 'step-sess-1',
      readStepMessages,
    });

    const result = (await test.members.inspectStep!({
      runKey: 'run',
      tailBytes: 80,
      messageLimit: 5,
    })) as Record<string, unknown>;

    expect(readStepMessages).toHaveBeenCalledWith('step-sess-1', 5);
    expect(result).toMatchObject({
      runKey: 'run',
      workspace: 'default',
      step: 'agent-step',
      ref: { kind: 'session', id: 'step-sess-1', label: 'agent-step' },
      messagesState: 'live',
      screenUnavailableReason: 'agent_session_step',
      messages: [{ role: 'assistant', text: 'newest' }],
      artifacts: [{ name: 'notes.md', versions: [] }],
    });
  });

  it('inspectStep returns released for dormant/released agent steps and other_owner for non-owner launcher', async () => {
    const runDir = mkdtempSync(join(tmpdir(), 'po-workflow-inspect-released-'));
    directories.push(runDir);
    const baseRecord = {
      runKey: 'run',
      workspace: 'default',
      runId: 'run-rel-1',
      stage: 'error' as const,
      displayName: 'Run',
      workflowPath: '/tmp/test.workflow.yml',
      dryRun: false,
      startedAt: '2026-01-01T00:00:00.000Z',
    };
    const progress = [
      {
        type: 'step',
        status: 'failed',
        job: 'build',
        step: 'agent-step',
        ref: { kind: 'session', id: 'step-sess-2', label: 'agent-step' },
      },
    ];
    const registry = {
      readRunByKey: vi.fn(async () => baseRecord),
      readProgress: vi.fn(async () => progress),
      runDirectoryFor: vi.fn(async () => runDir),
    } as unknown as WorkflowRegistryService;

    // Released (isLiveOwner returns false) on errored run
    const releasedTest = fixture({
      registries: vi.fn(async () => new Map([[registry, 'legacy']])),
      isLiveOwner: () => false,
      readStepMessages: vi.fn(async () => []),
      snapshot: vi.fn(async () => [
        {
          registryHome: 'legacy',
          piSessionId: 'owner',
          view: {
            runKey: 'run',
            workspace: 'default',
            displayName: 'Run',
            workflowPath: '/tmp/test.workflow.yml',
            stage: 'error' as const,
            startedAt: '2026-01-01T00:00:00.000Z',
            jobs: [],
          },
        },
      ]),
    });
    const released = (await releasedTest.members.inspectStep!({ runKey: 'run' })) as Record<string, unknown>;
    expect(released.messagesState).toBe('released');
    expect(String(released.messagesUnavailableReason)).toContain('recoveryEvidence');

    for (const message of [
      'Session step-sess-2 is not live.',
      'Cannot read parent directory',
      'Missing owner metadata',
    ]) {
      const raceTest = fixture({
        registries: vi.fn(async () => new Map([[registry, 'legacy']])),
        isLiveOwner: () => true,
        readStepMessages: vi.fn(async () => {
          throw new Error(message);
        }),
      });
      const raced = (await raceTest.members.inspectStep!({ runKey: 'run' })) as Record<string, unknown>;
      expect(raced.messagesState).toBe('released');
      expect(raced.messages).toBeUndefined();
    }

    // Non-owner launcher inspecting a handed-off run
    const readStepMessages = vi.fn(async () => []);
    const otherOwnerTest = fixture({
      sessionId: 'launcher',
      registries: vi.fn(async () => new Map([[registry, 'legacy']])),
      isLiveOwner: () => true,
      readStepMessages,
      snapshot: vi.fn(async () => [
        {
          registryHome: 'legacy',
          piSessionId: 'workflow-owner',
          launcherSessionId: 'launcher',
          view: {
            runKey: 'run',
            workspace: 'default',
            displayName: 'Run',
            workflowPath: '/tmp/test.workflow.yml',
            stage: 'running' as const,
            startedAt: '2026-01-01T00:00:00.000Z',
            jobs: [],
          },
        },
      ]),
    });
    const otherOwner = (await otherOwnerTest.members.inspectStep!({ runKey: 'run' })) as Record<string, unknown>;
    expect(otherOwner).toMatchObject({
      messagesState: 'other_owner',
      messagesUnavailableReason: 'owned_by_another_session',
    });
    expect(readStepMessages).not.toHaveBeenCalled();
  });

  it('inspectStep restricts both agent messages and CLI screenTail on identity/secret-bound runs, and captures CLI screen on unrestricted runs', async () => {
    const runDir = mkdtempSync(join(tmpdir(), 'po-workflow-inspect-restrict-'));
    directories.push(runDir);
    const triggers: Record<string, unknown>[] = [
      { admission: { ownerSessionId: 'owner', launcherSessionId: 'owner' } },
      { allocation: { roles: { dev: 'member-1' } } },
      { identities: { 'build#0': { role: 'dev', member: 'member-1' } } },
      { profile: 'prod' },
      { secretFile: '/tmp/secrets.env' },
    ];
    for (const extra of triggers) {
      for (const kind of ['session', 'pane'] as const) {
        const record = {
          runKey: 'run',
          workspace: 'default',
          runId: 'run-r-1',
          stage: 'running' as const,
          displayName: 'Run',
          workflowPath: '/tmp/test.workflow.yml',
          dryRun: false,
          startedAt: '2026-01-01T00:00:00.000Z',
          ...extra,
        };
        const registry = {
          readRunByKey: vi.fn(async () => record),
          readProgress: vi.fn(async () => [
            { type: 'step', status: 'running', job: 'build', step: 's1', ref: { kind, id: 'ref-1' } },
          ]),
          runDirectoryFor: vi.fn(async () => runDir),
        } as unknown as WorkflowRegistryService;
        const readStepMessages = vi.fn(async () => [{ role: 'assistant', text: 'secret' }]);
        const readStepScreen = vi.fn(async () => 'SECRET_TOKEN=123');
        const test = fixture({
          registries: vi.fn(async () => new Map([[registry, 'legacy']])),
          isLiveOwner: () => true,
          readStepMessages,
          readStepScreen,
        });
        const inspected = (await test.members.inspectStep!({ runKey: 'run' })) as Record<string, unknown>;
        if (kind === 'session') {
          expect(inspected.messagesState).toBe('restricted');
          expect(inspected.messagesUnavailableReason).toBe('identity_or_secret_bound_run');
          expect(inspected.messages).toBeUndefined();
          expect(readStepMessages).not.toHaveBeenCalled();
        } else {
          expect(inspected.screenTail).toBeUndefined();
          expect(inspected.screenUnavailableReason).toBe('identity_or_secret_bound_run');
          expect(readStepScreen).not.toHaveBeenCalled();
        }
      }
    }

    // Unrestricted CLI/pane step returns bounded screenTail
    const cliRecord = {
      runKey: 'run',
      workspace: 'default',
      runId: 'run-cli-1',
      stage: 'running' as const,
      displayName: 'Run',
      workflowPath: '/tmp/test.workflow.yml',
      dryRun: false,
      startedAt: '2026-01-01T00:00:00.000Z',
    };
    const cliRegistry = {
      readRunByKey: vi.fn(async () => cliRecord),
      readProgress: vi.fn(async () => [
        { type: 'step', status: 'running', job: 'build', step: 'compile', ref: { kind: 'pane', id: 'pane-1' } },
      ]),
      runDirectoryFor: vi.fn(async () => runDir),
    } as unknown as WorkflowRegistryService;
    const cliTest = fixture({
      registries: vi.fn(async () => new Map([[cliRegistry, 'legacy']])),
      readStepScreen: vi.fn(async () => 'line1\nline2\nline3\n'),
    });
    const cliResult = (await cliTest.members.inspectStep!({ runKey: 'run', tailBytes: 12 })) as Record<string, unknown>;
    expect(cliResult).toMatchObject({
      step: 'compile',
      ref: { kind: 'pane', id: 'pane-1' },
      messagesState: 'not_agent_step',
      screenTail: 'line2\nline3\n',
    });
  });

  it('includes flattened waitingEntries with approval titles in status and inspectRun', async () => {
    const waitEntries = [
      { slot: 's1', stepName: 'deploy', sessionId: 'step-a', approvalIds: ['app-1', 'app-2'] },
      { slot: 's2', stepName: 'verify', sessionId: 'step-b', approvalIds: ['app-3'] },
    ];
    const approvals = {
      unsettled: vi.fn(async (sessionId: string) =>
        sessionId === 'step-a'
          ? [
              { id: 'app-1', state: 'pending', description: { title: 'Approve deploy' } },
              { id: 'app-2', state: 'pending', description: { title: 'Approve secrets' } },
            ]
          : [],
      ),
      detachIfPending: vi.fn(async () => false),
      abandon: vi.fn(async () => 0),
    };
    const state = {
      stage: 'error' as const,
      runDir: '/tmp/run',
      revision: 'rev-wait',
      files: {},
      record: {
        runKey: 'run',
        workspace: 'default',
        stage: 'error' as const,
        displayName: 'Run',
        workflowPath: '/tmp/test.workflow.yml',
        dryRun: false,
        startedAt: '2026-01-01T00:00:00.000Z',
        wait: { entries: waitEntries },
      },
    };
    const registry = {
      inspectRunState: vi.fn(async () => [state]),
    } as unknown as WorkflowRegistryService;
    const test = fixture({
      approvals: () => approvals,
      registries: vi.fn(async () => new Map([[registry, 'legacy']])),
      snapshot: vi.fn(async () => [
        {
          registryHome: 'legacy',
          piSessionId: 'owner',
          waiting: true as const,
          waitEntries,
          view: {
            runKey: 'run',
            workspace: 'default',
            displayName: 'Run',
            workflowPath: '/tmp/test.workflow.yml',
            stage: 'error' as const,
            waiting: true as const,
            startedAt: '2026-01-01T00:00:00.000Z',
            jobs: [],
          },
        },
      ]),
    });

    const expected = [
      { stepName: 'deploy', approvalId: 'app-1', title: 'Approve deploy' },
      { stepName: 'deploy', approvalId: 'app-2', title: 'Approve secrets' },
      { stepName: 'verify', approvalId: 'app-3' },
    ];
    const status = (await test.members.status!({ runKey: 'run' })) as Record<string, unknown>;
    expect(status.waiting).toBe(true);
    expect(status.waitingEntries).toEqual(expected);

    const inspected = (await test.members.inspectRun!({ runKey: 'run', workspace: 'default' })) as Record<
      string,
      unknown
    >[];
    expect(inspected[0]!.waitingEntries).toEqual(expected);
  });

  it('steers a live non-identity/secret-bound agent step in Help mode via workflow.steer and workflow_run without invoking control.stop', async () => {
    // Positional options[1..3] remain intact, options[4] is steer
    expect(S.decodeUnknownSync(WorkflowPauseInputSchema)({ runKey: 'r', expectedRunId: 'gen', reason: 'p' })).toEqual({
      runKey: 'r',
      expectedRunId: 'gen',
      reason: 'p',
    });
    expect(S.decodeUnknownSync(WorkflowResumeInputSchema)({ runKey: 'r', expectedRunId: 'gen' })).toEqual({
      runKey: 'r',
      expectedRunId: 'gen',
    });
    expect(S.decodeUnknownSync(WorkflowStopInputSchema)({ runKey: 'r', expectedRunId: 'gen', reason: 's' })).toEqual({
      runKey: 'r',
      expectedRunId: 'gen',
      reason: 's',
    });
    expect(
      S.decodeUnknownSync(WorkflowSteerInputSchema)({ runKey: 'r', expectedRunId: 'gen', message: 'check logs' }),
    ).toEqual({
      runKey: 'r',
      expectedRunId: 'gen',
      message: 'check logs',
    });

    const baseRecord = {
      runKey: 'run',
      workspace: 'default',
      runId: 'gen-1',
      stage: 'running' as const,
      displayName: 'Run',
      workflowPath: '/tmp/test.workflow.yml',
      dryRun: false,
      startedAt: '2026-01-01T00:00:00.000Z',
    };
    const agentProgress = [
      {
        type: 'step',
        status: 'running',
        job: 'build',
        step: 'implement',
        ref: { kind: 'session', id: 'step-sess-1', label: 'implement' },
      },
    ];
    let help = true;
    const steerStepSession = vi.fn(async () => undefined);
    const registry = {
      readRunByKey: vi.fn(async () => baseRecord),
      readProgress: vi.fn(async () => agentProgress),
    } as unknown as WorkflowRegistryService;
    const test = fixture({
      isHelpActive: () => help,
      registries: vi.fn(async () => new Map([[registry, 'legacy']])),
      steerStepSession,
    });

    // Direct workflow_run { action: 'steer' } works and never invokes control.stop
    const direct = await test.operations.runAction({
      action: 'steer',
      runKey: 'run',
      expectedRunId: 'gen-1',
      message: 'focus on failing test',
    });
    expect(direct).toEqual({ delivered: true, runId: 'gen-1', stepSessionId: 'step-sess-1', step: 'implement' });
    expect(steerStepSession).toHaveBeenCalledWith(
      'step-sess-1',
      '[Guidance from owner agent (Help mode)] focus on failing test',
    );
    expect(test.control.stop).not.toHaveBeenCalled();

    // Namespace workflow.steer also works
    await expect(
      test.members.steer!({ runKey: 'run', expectedRunId: 'gen-1', step: 'step-sess-1', message: 'second nudge' }),
    ).resolves.toEqual({ delivered: true, runId: 'gen-1', stepSessionId: 'step-sess-1', step: 'implement' });

    // Refused outside Help mode without trusted approval
    help = false;
    await expect(test.members.steer!({ runKey: 'run', expectedRunId: 'gen-1', message: 'nope' })).rejects.toThrow(
      'Help mode is not active',
    );
    const input = { runKey: 'run', expectedRunId: 'gen-1', message: 'review', reason: 'ignores the failing test' };
    const policy = test.namespace.approval!.steer!;
    const pinned = { ...input, workspace: 'default', expectedStepSessionId: 'step-sess-1' };
    expect(await policy.resolve!([input])).toEqual([pinned]);
    await expect(policy.resolve!([{ ...input, reason: undefined }])).rejects.toThrow('pass reason');
    expect(await policy.describe(pinned)).toMatchObject({ content: 'review' });
    await expect(policy.resolve!([{ ...input, message: 'x'.repeat(4001) }])).rejects.toThrow();
    const approved = test.namespace.bind({ ...test.run, approvedCall: { approvalId: 'steer' } }) as typeof test.members;
    await expect(approved.steer!(input)).rejects.toThrow('requires human approval');
    await approved.steer!(pinned);
    expect(steerStepSession).toHaveBeenLastCalledWith(
      'step-sess-1',
      '[Guidance from owner assistant (approved)] review',
    );
    const action = { ...pinned, action: 'steer' };
    const context = { source: 'direct-tool' as const, approvedCall: true };
    await test.operations.runAction(action, undefined, context);
    await expect(test.operations.runAction(action)).rejects.toThrow('requires human approval');
    await expect(test.operations.runAction({ ...action, expectedRunId: 'other' }, undefined, context)).rejects.toThrow(
      'ownership changed',
    );
    agentProgress[0]!.ref.id = 'changed';
    await expect(approved.steer!(pinned)).rejects.toThrow('step session changed');
    agentProgress[0]!.ref.id = 'step-sess-1';
    help = true;
    await expect(test.operations.runAction(action, undefined, { source: 'mounted-admission' })).rejects.toThrow(
      'Remote steering',
    );

    // Refused for non-owners (including launcher)
    const launcherTest = fixture({
      sessionId: 'launcher',
      isHelpActive: () => true,
      registries: vi.fn(async () => new Map([[registry, 'legacy']])),
      steerStepSession,
      snapshot: vi.fn(async () => [
        {
          registryHome: 'legacy',
          piSessionId: 'owner',
          launcherSessionId: 'launcher',
          view: {
            runKey: 'run',
            workspace: 'default',
            displayName: 'Run',
            workflowPath: '/tmp/test.workflow.yml',
            stage: 'running' as const,
            startedAt: '2026-01-01T00:00:00.000Z',
            jobs: [],
          },
        },
      ]),
    });
    await expect(
      launcherTest.members.steer!({ runKey: 'run', expectedRunId: 'gen-1', message: 'nope' }),
    ).rejects.toThrow('belongs to workflow session');

    // Refused for non-running runs
    const erroredTest = fixture({
      isHelpActive: () => true,
      registries: vi.fn(async () => new Map([[registry, 'legacy']])),
      steerStepSession,
      snapshot: vi.fn(async () => [
        {
          registryHome: 'legacy',
          piSessionId: 'owner',
          view: {
            runKey: 'run',
            workspace: 'default',
            displayName: 'Run',
            workflowPath: '/tmp/test.workflow.yml',
            stage: 'error' as const,
            startedAt: '2026-01-01T00:00:00.000Z',
            jobs: [],
          },
        },
      ]),
    });
    await expect(
      erroredTest.members.steer!({ runKey: 'run', expectedRunId: 'gen-1', message: 'nope' }),
    ).rejects.toThrow('Only a running workflow can be steered.');

    // Refused for CLI/pane steps
    const cliRegistry = {
      readRunByKey: vi.fn(async () => baseRecord),
      readProgress: vi.fn(async () => [
        { type: 'step', status: 'running', job: 'build', step: 'sh', ref: { kind: 'pane', id: 'pane-1' } },
      ]),
    } as unknown as WorkflowRegistryService;
    const cliTest = fixture({
      isHelpActive: () => true,
      registries: vi.fn(async () => new Map([[cliRegistry, 'legacy']])),
      steerStepSession,
    });
    await expect(cliTest.members.steer!({ runKey: 'run', expectedRunId: 'gen-1', message: 'nope' })).rejects.toThrow(
      'The running step is not an agent session.',
    );

    // Refused on identity- or secret-bound runs
    const triggers: Record<string, unknown>[] = [
      { admission: { ownerSessionId: 'owner', launcherSessionId: 'owner' } },
      { allocation: { roles: { dev: 'm1' } } },
      { identities: { 'build#0': { role: 'dev', member: 'm1' } } },
      { profile: 'prod' },
      { secretFile: '/tmp/secret.env' },
    ];
    for (const extra of triggers) {
      const boundRegistry = {
        readRunByKey: vi.fn(async () => ({ ...baseRecord, ...extra })),
        readProgress: vi.fn(async () => agentProgress),
      } as unknown as WorkflowRegistryService;
      const boundTest = fixture({
        isHelpActive: () => true,
        registries: vi.fn(async () => new Map([[boundRegistry, 'legacy']])),
        steerStepSession,
      });
      await expect(
        boundTest.members.steer!({ runKey: 'run', expectedRunId: 'gen-1', message: 'nope' }),
      ).rejects.toThrow('Steering is not permitted on identity- or secret-bound workflow runs.');
    }
  });

  it('supports human-approved recover({ restartFrom }), enforces all rewind refusals, and shows Restart from on the 4th+ card', async () => {
    const workflowSnapshot = {
      name: 'Pipeline',
      jobs: {
        build: { steps: [{ name: 'compile', run: 'echo build' }] },
        test: { needs: ['build'], steps: [{ name: 'unit', run: 'echo test' }] },
      },
    };
    const baseRecord = {
      runKey: 'run',
      workspace: 'default',
      runId: 'gen-4',
      stage: 'error' as const,
      displayName: 'Pipeline',
      workflowPath: '/tmp/pipeline.workflow.yml',
      dryRun: false,
      failedJob: 'test',
      errorMessage: 'tests failed',
      startedAt: '2026-01-01T00:00:00.000Z',
      configuration: { revision: 'rev-1', workflow: workflowSnapshot },
    };

    // Allowed in Help mode with a valid job
    const okRegistry = { listRuns: vi.fn(async () => [baseRecord]) } as unknown as WorkflowRegistryService;
    const okTest = fixture({
      isHelpActive: () => true,
      registries: vi.fn(async () => new Map([[okRegistry, 'legacy']])),
    });
    await expect(
      okTest.members.recover!({ runKey: 'run', restartFrom: 'build', expectedRunId: 'gen-4' }),
    ).resolves.toMatchObject({
      message: 'recovered',
    });
    expect(okTest.options.recover).toHaveBeenCalledWith(
      'legacy',
      expect.objectContaining({ runKey: 'run', workspace: 'default', expectedRunId: 'gen-4', restartFrom: 'build' }),
      { helpActive: expect.any(Function) },
    );

    // 4th+ recovery card displays Restart from and pins it in resolve
    const fourthRegistry = {
      listRuns: vi.fn(async () => [{ ...baseRecord, recoveries: 3 }]),
    } as unknown as WorkflowRegistryService;
    const fourthTest = fixture({
      isHelpActive: () => true,
      registries: vi.fn(async () => new Map([[fourthRegistry, 'legacy']])),
    });
    const policy = fourthTest.namespace.approval!.recover!;
    const card = await policy.describe({ runKey: 'run', restartFrom: 'build' });
    expect(card.details).toEqual(expect.arrayContaining([{ label: 'Restart from', value: 'build' }]));
    const resolved = await policy.resolve!([{ runKey: 'run', restartFrom: 'build' }]);
    expect(resolved).toEqual([
      expect.objectContaining({ runKey: 'run', workspace: 'default', expectedRunId: 'gen-4', restartFrom: 'build' }),
    ]);

    // Even the first rewind requires approval without Help mode.
    const nonHelpTest = fixture({
      isHelpActive: () => false,
      registries: vi.fn(async () => new Map([[okRegistry, 'legacy']])),
    });
    const rewind = { runKey: 'run', restartFrom: 'build' };
    const approval = nonHelpTest.namespace.approval!.recover!;
    expect(await approval.applies!(rewind)).toBe(true);
    expect(await approval.applies!({ ...rewind, dryRun: true })).toBe(false);
    const [approved] = await approval.resolve!([rewind]);
    await expect(nonHelpTest.members.recover!(approved)).resolves.toMatchObject({ message: 'recovered' });
    expect(nonHelpTest.namespace.approval!.helpRepair!.requirement).toBe('human');

    // Refused on pinned durable hosts
    const pinnedTest = fixture({
      isHelpActive: () => true,
      registries: vi.fn(async () => new Map([[okRegistry, 'legacy']])),
      runtime: {
        ...okTest.options.runtime,
        workflowHost: {
          ...okTest.options.runtime.workflowHost,
          durable: { registerLaunchAuthority: vi.fn() } as never,
        },
      },
    });
    await expect(pinnedTest.operations.recoverTarget({ runKey: 'run', restartFrom: 'build' })).rejects.toThrow(
      'not supported on pinned durable hosts',
    );
    await expect(pinnedTest.members.recover!({ runKey: 'run', restartFrom: 'build' })).rejects.toThrow(
      'not supported on pinned durable hosts',
    );

    // Refused on parked runs
    const parkedRegistry = {
      listRuns: vi.fn(async () => [
        {
          ...baseRecord,
          wait: { job: 'test', entries: [{ slot: 's1', stepName: 'unit', sessionId: 's1', approvalIds: ['a1'] }] },
        },
      ]),
    } as unknown as WorkflowRegistryService;
    const parkedTest = fixture({
      isHelpActive: () => true,
      registries: vi.fn(async () => new Map([[parkedRegistry, 'legacy']])),
    });
    await expect(parkedTest.operations.recoverTarget({ runKey: 'run', restartFrom: 'build' })).rejects.toThrow(
      'parked on approval',
    );
    await expect(parkedTest.members.recover!({ runKey: 'run', restartFrom: 'build' })).rejects.toThrow(
      'parked on approval',
    );

    // Refused when activeRepairId is set
    const repairRegistry = {
      listRuns: vi.fn(async () => [{ ...baseRecord, activeRepairId: '1' }]),
    } as unknown as WorkflowRegistryService;
    const repairTest = fixture({
      isHelpActive: () => true,
      registries: vi.fn(async () => new Map([[repairRegistry, 'legacy']])),
    });
    await expect(repairTest.operations.recoverTarget({ runKey: 'run', restartFrom: 'build' })).rejects.toThrow(
      'active repair',
    );
    await expect(repairTest.members.recover!({ runKey: 'run', restartFrom: 'build' })).rejects.toThrow('active repair');

    // Refused for unknown jobs
    await expect(okTest.operations.recoverTarget({ runKey: 'run', restartFrom: 'nonexistent' })).rejects.toThrow(
      'Job "nonexistent" is not in workflow',
    );
    await expect(okTest.members.recover!({ runKey: 'run', restartFrom: 'nonexistent' })).rejects.toThrow(
      'Job "nonexistent" is not in workflow',
    );
  });

  it('emits workflow action telemetry and passes payloads through real sanitizeTelemetryAttributes', async () => {
    const events: { name: string; attributes: Record<string, unknown> }[] = [];
    const recordEvent = (name: string, attributes: Readonly<Record<string, unknown>> = {}) => {
      events.push({ name, attributes: { ...attributes } });
    };
    const runningRecord = {
      runKey: 'run',
      workspace: 'default',
      runId: 'run-tel-1',
      stage: 'running' as const,
      displayName: 'Run',
      workflowPath: '/tmp/test.workflow.yml',
      dryRun: false,
      startedAt: '2026-01-01T00:00:00.000Z',
    };
    const failedRecord = {
      ...runningRecord,
      stage: 'error' as const,
      failedJob: 'build',
      errorMessage: 'failed',
    };
    const registry = {
      listRuns: vi.fn(async () => [failedRecord]),
      readRunByKey: vi.fn(async () => runningRecord),
      readProgress: vi.fn(async () => [
        {
          type: 'step',
          status: 'running',
          job: 'build',
          step: 'agent',
          ref: { kind: 'session', id: 'step-tel-1', label: 'agent' },
        },
      ]),
      runDirectoryFor: vi.fn(async () => '/tmp/nonexistent-dir-for-telemetry-test'),
    } as unknown as WorkflowRegistryService;
    const test = fixture({
      isHelpActive: () => true,
      registries: vi.fn(async () => new Map([[registry, 'legacy']])),
      steerStepSession: vi.fn(async () => undefined),
      recordEvent,
      evidenceRequested: (run) => {
        recordEvent('po_workflow.recovery_evidence_requested', {
          outcome: 'requested',
          ...(run?.runId ? { 'workflow.run.id': run.runId } : {}),
          ...(run?.runKey ? { 'workflow.run.key': run.runKey } : {}),
          ...(run?.workspace ? { 'workflow.workspace': run.workspace } : {}),
        });
      },
    });

    await test.members.pause!({ runKey: 'run', expectedRunId: 'run-tel-1', reason: 'check' });
    await test.members.steer!({ runKey: 'run', expectedRunId: 'run-tel-1', message: 'nudge' });
    await test.members.recoveryEvidence!({ runKey: 'run' });
    await test.members.recover!({ runKey: 'run' });
    // Trigger an error outcome too
    const nonHelpTest = fixture({
      isHelpActive: () => false,
      registries: vi.fn(async () => new Map([[registry, 'legacy']])),
      recordEvent,
    });
    await expect(
      nonHelpTest.members.steer!({ runKey: 'run', expectedRunId: 'run-tel-1', message: 'blocked' }),
    ).rejects.toThrow('Help mode is not active');

    // Include launch_requested and run_transition payload shapes as emitted by serverLaunch / serverRuntime
    const allPayloads = [
      ...events,
      {
        name: 'po_workflow.launch_requested',
        attributes: {
          outcome: 'requested',
          'workflow.run.id': 'run-tel-1',
          'workflow.run.key': 'run',
          'workflow.workspace': 'default',
        },
      },
      {
        name: 'po_workflow.run_transition',
        attributes: {
          outcome: 'completed',
          'workflow.run.id': 'run-tel-1',
          'workflow.run.key': 'run',
          'workflow.workspace': 'default',
        },
      },
    ];

    expect(allPayloads.map((e) => e.name)).toEqual([
      'po_workflow.control_action',
      'po_workflow.steer_action',
      'po_workflow.recovery_evidence_requested',
      'po_workflow.recover_action',
      'po_workflow.steer_action',
      'po_workflow.launch_requested',
      'po_workflow.run_transition',
    ]);

    for (const entry of allPayloads) {
      const sanitized = sanitizeTelemetryAttributes(entry.attributes);
      expect(sanitized.outcome).toBe(entry.attributes.outcome);
      if ('action' in entry.attributes) expect(sanitized.action).toBe(entry.attributes.action);
      // workflow.run.id is hashed (not raw), and arbitrary string keys (key/workspace) are stripped by po-core filter
      expect(typeof sanitized['workflow.run.id']).toBe('string');
      expect(sanitized['workflow.run.id']).not.toBe(entry.attributes['workflow.run.id']);
      expect(sanitized['workflow.run.key']).toBeUndefined();
      expect(sanitized['workflow.workspace']).toBeUndefined();
    }
  });
});

describe('workflow namespace access', () => {
  it('declares member effects', () => {
    const access = fixture().namespace.access;
    expect(access?.effect).toBe('write');
    expect(access?.members?.status?.effect).toBe('read');
    expect(access?.members?.inspectStep?.effect).toBe('read');
  });
});

it('offers explicit workflow placement only to the main caller and refuses unrelated controls', async () => {
  const f = fixture();
  expect(f.members.place).toBeUndefined();
  const remote = {
    probe: vi.fn(),
    admit: vi.fn().mockResolvedValue({ state: 'pending', attemptId: 'one' }),
    read: vi.fn().mockResolvedValue({ attemptId: 'one', state: 'registered', ref: { kind: 'child' } }),
    control: vi.fn(),
    observe: vi.fn(),
  };
  const ns = createWorkflowNamespace({
    sessionId: 'owner',
    cwd: f.cwd,
    operations: f.operations,
    assertAvailable: f.options.assertAvailable,
    remote,
  });
  const bind = (caller: PoCodemodeRun['caller']) =>
    ns.bind({ ...f.run, caller }) as Record<string, (input: unknown) => Promise<unknown>>;
  const input = {
    attemptId: 'one',
    workspaceId: 'w',
    placement: { mode: 'auto' },
    definition: { source: 'repo', key: WORKFLOW_PATH },
    revision: 'v',
  };
  await expect(bind('child').place(input)).rejects.toThrow('main agent');
  const main = bind('main');
  expect(await main.place(input)).toMatchObject({ state: 'pending' });
  expect(remote.admit).toHaveBeenCalledWith({ ...input, kind: 'workflow' });
  await expect(main.remoteControl({ attemptId: 'one' })).rejects.toThrow('unavailable');
  const control = { attemptId: 'one', generation: 3, action: 'pause', controlId: 'pause' };
  remote.read.mockResolvedValue({ attemptId: 'one', state: 'registered', generation: 3, ref: { kind: 'workflow' } });
  await expect(main.remoteControl({ ...control, generation: 2 })).rejects.toThrow('unavailable');
  expect(remote.control).not.toHaveBeenCalled();
  const pending = main.remoteControl(control);
  control.attemptId = 'other';
  await pending;
  expect(remote.control).toHaveBeenCalledWith({ ...control, attemptId: 'one' });
  const observation = { attemptId: 'one', cursor: 'opaque', limit: 2 };
  const page = { events: ['progress'], cursor: 'next' };
  remote.observe.mockResolvedValue(page);
  expect(await main.remoteObserve(observation)).toEqual(page);
  expect(remote.observe).toHaveBeenCalledWith(observation);
  remote.read.mockResolvedValue(undefined);
  expect(await main.remoteReceipt('one')).toBeNull();
  await expect(main.remoteObserve(observation)).rejects.toThrow('unavailable');
  expect(remote.observe).toHaveBeenCalledTimes(1);
  expect(remote.admit).toHaveBeenCalledTimes(1);
});
