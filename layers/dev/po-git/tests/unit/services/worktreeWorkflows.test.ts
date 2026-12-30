import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type {
  PoWorkflowAdmission,
  PoWorkflowAdmissionOverrides,
  PoWorkflowAdmissionsService,
  PoWorkflowRunRef,
  PoWorkflowRunState,
  PoWorkflowRunsService,
} from '@agimon-ai/po-core/workflow';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PoGitExpectedError } from '../../../src/dataTypes/gitErrors';
import { registryFile } from '../../../src/services/paths';
import { createWorktreeNamespace } from '../../../src/services/worktreeNamespace';
import { createWorktreeOperations, type WorktreeOperations } from '../../../src/services/worktreeOperations';
import { createWorktreeRegistry } from '../../../src/services/worktreeRegistry';
import { createWorktreeWorkflows } from '../../../src/services/worktreeWorkflows';
import {
  WORKTREE_RECORD_VERSION,
  type WorktreeRecord,
  type WorktreeWorkflow,
  type WorktreeWorkflowAttempt,
} from '../../../src/types/worktreeRegistry';
import { createTestGitHost } from '../../support/gitSandbox';

const testHost = createTestGitHost();
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});
const definition = { source: 'repo', key: 'verify.workflow.yaml' };
const input = { attemptId: 'attempt', definition };
const run: PoWorkflowRunRef = {
  runId: 'run',
  runKey: 'verify',
  ownerSessionId: 'child',
  registryWorkspace: 'workspace',
};
const registered: PoWorkflowAdmission = { attemptId: 'attempt', admissionId: 'admission', state: 'registered', run };
const state = (overrides: Partial<PoWorkflowRunState> = {}): PoWorkflowRunState => ({
  run,
  stage: 'completed',
  outcome: 'success',
  jobs: [],
  ...overrides,
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-workflows-'));
  directories.push(root);
  const registry = createWorktreeRegistry(path.join(root, 'registry.json'), { host: testHost });
  const controller = new AbortController();
  const receipts = new Map<string, PoWorkflowAdmission>();
  const listeners = new Set<(value: PoWorkflowRunState) => void>();
  const stop = vi.fn();
  const admissions: PoWorkflowAdmissionsService = {
    validate: vi.fn(async () => ({ errors: [], warnings: [], deferred: [] })),
    launch: vi.fn(async (attemptId: string, _definition, _overrides?: PoWorkflowAdmissionOverrides) => {
      const receipt = { ...registered, attemptId };
      receipts.set(attemptId, receipt);
      return receipt;
    }),
    read: vi.fn(async (attemptId) => receipts.get(attemptId)),
    recover: vi.fn(),
    registerPolicy: () => ({ dispose() {} }),
  };
  const runs: PoWorkflowRunsService = {
    readConfig: vi.fn(),
    readState: vi.fn(),
    subscribe: (_runId, listener) => {
      listeners.add(listener);
      return () => {
        stop();
        listeners.delete(listener);
      };
    },
  };
  const record = (workflow: WorktreeWorkflow): WorktreeRecord => ({
    version: WORKTREE_RECORD_VERSION,
    id: 'worktree',
    path: path.join(root, 'checkout'),
    branch: 'wf/verify.workflow/attempt',
    baseRef: 'origin/main',
    baseCommit: 'base-sha',
    repositoryRoot: root,
    parentSessionId: 'parent',
    sessionId: 'child',
    status: 'running',
    createdAt: new Date().toISOString(),
    workflow,
  });
  const operations: WorktreeOperations = {
    workspaceHistory: vi.fn(),
    workspaceStatus: vi.fn(),
    profiles: vi.fn(),
    expand: vi.fn(),
    reapply: vi.fn(),
    merge: vi.fn(),
    prune: vi.fn(),
    inspectClose: vi.fn(),
    previewPrune: vi.fn(),
    send: vi.fn(),
    messages: vi.fn(),
    list: vi.fn(() => registry.list()),
    status: vi.fn(async () => ({ record: (await registry.list())[0]!, dirtyFiles: [] })),
    spawn: vi.fn(async (_context, _request, options) => {
      // This assertion runs before the first simulated checkout/session effect.
      expect(await registry.workflowAttempts()).toMatchObject([{ state: 'reserved', attemptId: 'attempt' }]);
      const created = record({ ...options!.workflow!, state: 'spawned' });
      await registry.transaction(() => registry.replace([created]));
      return created;
    }),
    linkWorkflow: vi.fn(async (_context, id, workflow) =>
      registry.transaction(async () => {
        const records = await registry.list();
        const updated = { ...records.find((entry) => entry.id === id)!, workflow };
        await registry.replace(records.map((entry) => (entry.id === id ? updated : entry)));
        return updated;
      }),
    ),
    close: vi.fn(async (_context, id, _force, expected) =>
      registry.transaction(async () => {
        const records = await registry.list();
        const current = records.find((entry) => entry.id === id)!;
        if (expected) {
          const { sessionId, path: checkoutPath, head: _head, ...workflow } = expected;
          expect(current.sessionId).toBe(sessionId);
          expect(current.path).toBe(checkoutPath);
          expect(current.workflow).toEqual(workflow);
        }
        await registry.replace(records.filter((entry) => entry.id !== id));
        return current;
      }),
    ),
  };
  const git = {
    repositoryRoot: vi.fn(async (cwd: string): Promise<string | undefined> => cwd),
    currentBranch: vi.fn(async () => 'wf/verify.workflow/attempt'),
    listWorktreePaths: vi.fn(async () => [path.join(root, 'checkout')]),
    dirtyFiles: vi.fn(async (): Promise<string[]> => []),
    remoteBaseRef: vi.fn(async (): Promise<string | undefined> => 'origin/main'),
    revision: vi.fn(async () => 'base-sha'),
    remoteBranchHead: vi.fn(async (): Promise<string | undefined> => undefined),
  };
  const options = {
    sessionId: 'parent',
    cwd: root,
    homeDirectory: root,
    environment: { PO_HOME: root },
    signal: controller.signal,
    operations,
    git,
    registry: async () => registry,
    admissions: () => admissions,
    runs: () => runs,
    host: testHost,
    onError: vi.fn(),
  };
  const service = createWorktreeWorkflows(options);
  const emit = (value: PoWorkflowRunState) => {
    for (const listener of listeners) listener(value);
  };
  return {
    root,
    registry,
    controller,
    receipts,
    admissions,
    runs,
    operations,
    git,
    options,
    service,
    emit,
    stop,
    record,
  };
}

describe('durable worktree workflow coordination', () => {
  it('skips automatic reconciliation outside a checkout but rejects explicit starts', async () => {
    const test = fixture();
    test.git.repositoryRoot.mockResolvedValue(undefined);
    await test.service.reconcile();
    expect(test.operations.list).not.toHaveBeenCalled();
    expect(test.options.onError).not.toHaveBeenCalled();
    await expect(test.service.start(input)).rejects.toMatchObject({ code: 'not_started' });
  });

  it('retries a busy registry list once and surfaces persistent contention', async () => {
    const test = fixture();
    const busy = new PoGitExpectedError({ code: 'registry_busy', retryable: true, detail: 'busy', recovery: 'retry' });
    const list = vi.mocked(test.operations.list);
    list.mockRejectedValueOnce(busy);
    await test.service.reconcile();
    expect(list).toHaveBeenCalledTimes(2);
    list.mockRejectedValue(busy);
    await expect(test.service.reconcile()).rejects.toBe(busy);
    expect(list).toHaveBeenCalledTimes(4);
    expect(test.admissions.launch).not.toHaveBeenCalled();
  });

  it('reserves durably before effects, deduplicates concurrent identical starts, and preserves legacy environment names', async () => {
    const test = fixture();
    const [first, second] = await Promise.all([test.service.start(input), test.service.start(input)]);
    expect(second).toEqual(first);
    expect(test.operations.spawn).toHaveBeenCalledOnce();
    expect(test.admissions.launch).toHaveBeenCalledExactlyOnceWith(
      'attempt',
      definition,
      expect.objectContaining({
        targetSessionId: 'child',
        env: expect.objectContaining({
          SPARO_BASE_REMOTE: 'origin',
          SPARO_BASE_BRANCH: 'main',
          SPARO_BASE_SHA: 'base-sha',
          SPARO_BRANCH: first.branch,
          PO_GIT_BRANCH: first.branch,
        }),
      }),
    );
    expect((await test.registry.workflowAttempts())[0]).toMatchObject({
      state: 'admitted',
      sessionId: 'child',
      admission: registered,
    });
  });

  it('refuses before any checkout when the repository has no remote base', async () => {
    const test = fixture();
    test.git.remoteBaseRef.mockResolvedValueOnce(undefined);
    await expect(test.service.start(input)).rejects.toMatchObject({
      code: 'not_started',
      message: expect.stringContaining('No checkout was created'),
    });
    expect(test.operations.spawn).not.toHaveBeenCalled();
    expect((await test.registry.workflowAttempts())[0]!.state).toBe('rejected');
  });

  it('keeps validation rejection distinct from an uncertain launch across remount', async () => {
    const test = fixture();
    vi.mocked(test.admissions.validate).mockRejectedValueOnce(new Error('validation unavailable'));
    await expect(test.service.start(input)).rejects.toMatchObject({ code: 'not_started' });
    expect((await test.registry.workflowAttempts())[0]!.state).toBe('rejected');
    await expect(createWorktreeWorkflows(test.options).start(input)).rejects.toMatchObject({ code: 'not_started' });
    expect(test.operations.spawn).not.toHaveBeenCalled();
    expect(test.admissions.launch).not.toHaveBeenCalled();
  });

  it.each([
    [{ errors: [{ message: 'unknown job field' }] }, 'The workflow is not valid: unknown job field'],
    [{ errors: [], allocation: { writer: 'a' } }, 'needs an allocation prepared before the checkout'],
  ])('names why validation refused a launch before any checkout', async (report, reason) => {
    const test = fixture();
    vi.mocked(test.admissions.validate).mockResolvedValueOnce({ warnings: [], deferred: [], ...report } as never);
    await expect(test.service.start(input)).rejects.toThrow(reason);
    expect(test.operations.spawn).not.toHaveBeenCalled();
  });

  it('never spawns again from a saved reservation after a crash, and still rejects changed arguments', async () => {
    const test = fixture();
    vi.mocked(test.operations.spawn).mockRejectedValueOnce(new Error('crash at spawn boundary'));
    await expect(test.service.start(input)).rejects.toMatchObject({ code: 'unknown' });
    const restarted = createWorktreeWorkflows(test.options);
    await expect(restarted.start(input)).rejects.toMatchObject({ code: 'unknown' });
    await expect(restarted.start({ ...input, branch: 'different' })).rejects.toMatchObject({
      code: 'attempt_conflict',
    });
    expect(test.operations.spawn).toHaveBeenCalledOnce();
    expect(test.admissions.launch).not.toHaveBeenCalled();
  });

  it('does not race a second coordinator into the reserved checkout', async () => {
    const test = fixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const spawn = vi.mocked(test.operations.spawn).getMockImplementation()!;
    vi.mocked(test.operations.spawn).mockImplementationOnce(async (...args) => {
      await gate;
      return spawn(...args);
    });
    // Use the durable intent, not timing, to observe the reserved-before-effects boundary.
    const starting = test.service.start(input);
    await vi.waitFor(async () => expect(await test.registry.workflowAttempts()).toHaveLength(1));
    await expect(createWorktreeWorkflows(test.options).start(input)).rejects.toMatchObject({ code: 'unknown' });
    release();
    await starting;
    expect(test.operations.spawn).toHaveBeenCalledOnce();
    expect(test.admissions.launch).toHaveBeenCalledOnce();
  });

  it('retains an attempt tombstone and conflict checks after an ordinary close and restart', async () => {
    const test = fixture();
    const receipt = await test.service.start(input);
    await test.operations.close({ cwd: test.root, sessionId: 'parent' }, receipt.worktreeId, false);
    const restarted = createWorktreeWorkflows(test.options);
    await expect(restarted.start(input)).rejects.toMatchObject({ code: 'unknown' });
    await expect(restarted.start({ ...input, overrides: { inputs: { changed: 'true' } } })).rejects.toMatchObject({
      code: 'attempt_conflict',
    });
    expect(test.operations.spawn).toHaveBeenCalledOnce();
  });

  it('reconciles pending admissions after remount without another spawn or launch', async () => {
    const test = fixture();
    vi.mocked(test.admissions.launch).mockImplementationOnce(async () => {
      const pending = { attemptId: 'attempt', admissionId: 'admission', state: 'pending' as const };
      test.receipts.set('attempt', pending);
      return pending;
    });
    expect((await test.service.start(input)).admission.state).toBe('pending');
    test.controller.abort();
    test.receipts.set('attempt', registered);
    const restarted = createWorktreeWorkflows({ ...test.options, signal: new AbortController().signal });
    const failure = new Error('admission lookup unavailable');
    vi.mocked(test.admissions.read).mockRejectedValueOnce(failure);
    await restarted.reconcile();
    expect(test.options.onError).toHaveBeenCalledExactlyOnceWith(failure, 'reconcile');
    expect(test.operations.close).not.toHaveBeenCalled();
    await restarted.reconcile();
    test.emit(state());
    await vi.waitFor(async () => expect((await test.registry.workflowAttempts())[0]!.state).toBe('closed'));
    expect(test.operations.close).toHaveBeenCalledWith(
      expect.anything(),
      'worktree',
      false,
      expect.objectContaining({ admissionId: 'admission', runId: 'run' }),
    );
    expect(test.operations.spawn).toHaveBeenCalledOnce();
    expect(test.admissions.launch).toHaveBeenCalledOnce();
    expect((await restarted.start(input)).admission).toEqual(registered);
  });

  it('recovers authoritative registration after the launch response was lost', async () => {
    const test = fixture();
    vi.mocked(test.admissions.launch).mockImplementationOnce(async () => {
      test.receipts.set('attempt', registered);
      throw new Error('lost response');
    });
    await expect(test.service.start(input)).rejects.toMatchObject({ code: 'unknown' });
    await createWorktreeWorkflows(test.options).reconcile();
    expect((await test.registry.workflowAttempts())[0]).toMatchObject({ state: 'admitted', admission: registered });
    expect(test.operations.spawn).toHaveBeenCalledOnce();
  });

  it('keeps orphaned work and never admits it as a fresh run', async () => {
    const test = fixture();
    await test.service.start(input);
    await test.registry.transaction(async () =>
      test.registry.replace((await test.registry.list()).map((record) => ({ ...record, status: 'orphaned' }))),
    );
    await expect(createWorktreeWorkflows(test.options).start(input)).rejects.toMatchObject({ code: 'unknown' });
    await test.service.reconcile();
    expect(test.operations.spawn).toHaveBeenCalledOnce();
    expect(test.admissions.launch).toHaveBeenCalledOnce();
    expect(test.operations.close).not.toHaveBeenCalled();
  });

  it.each(['failed', 'dirty', 'undelivered', 'wrong-checkout'] as const)(
    'keeps %s work after terminal notification',
    async (reason) => {
      const test = fixture();
      await test.service.start(input);
      if (reason === 'dirty') test.git.dirtyFiles.mockResolvedValue(['changed.txt']);
      if (reason === 'undelivered') test.git.revision.mockResolvedValue('unpublished-sha');
      if (reason === 'wrong-checkout') test.git.currentBranch.mockResolvedValue('other-branch');
      test.emit(state(reason === 'failed' ? { stage: 'error', outcome: 'failed' } : {}));
      await vi.waitFor(async () => expect((await test.registry.workflowAttempts())[0]!.state).toBe('retained'));
      expect(test.operations.close).not.toHaveBeenCalled();
      expect(await test.registry.list()).toHaveLength(1);
    },
  );

  it('ignores unrelated run/session evidence, then closes only a clean successful delivered checkout', async () => {
    const test = fixture();
    await test.service.start(input);
    test.git.revision.mockResolvedValue('delivered-sha');
    test.git.remoteBranchHead.mockResolvedValue('delivered-sha');
    for (const runChange of [{ ownerSessionId: 'other' }, { runKey: 'reused' }, { registryWorkspace: 'other' }])
      test.emit(state({ run: { ...run, ...runChange } }));
    expect(test.operations.close).not.toHaveBeenCalled();
    test.emit(state());
    await vi.waitFor(async () => expect((await test.registry.workflowAttempts())[0]!.state).toBe('closed'));
    expect(test.git.remoteBranchHead).toHaveBeenCalledWith(
      path.join(test.root, 'checkout'),
      'origin',
      'wf/verify.workflow/attempt',
      expect.objectContaining({ env: test.options.environment, signal: expect.any(AbortSignal) }),
    );
    expect(test.operations.close).toHaveBeenCalledOnce();
    expect(test.stop).toHaveBeenCalledOnce();
  });

  it('adopts imported workflow identity using the fork profile digest and retains it across replacement', async () => {
    const test = fixture();
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          branch: 'wf/verify.workflow/attempt',
          definition: { key: definition.key, source: 'repo' },
          profile: 'dev',
        }),
      )
      .digest('hex');
    await test.registry.replace([test.record({ attemptId: 'attempt', fingerprint, state: 'spawned' })]);
    test.receipts.set('attempt', registered);
    await test.service.start({ ...input, sparseProfile: 'dev' });
    expect(test.operations.spawn).not.toHaveBeenCalled();
    expect(test.admissions.launch).not.toHaveBeenCalled();
    await test.registry.replace([]);
    expect((await test.registry.workflowAttempts())[0]).toMatchObject({ attemptId: 'attempt', fingerprint });
  });

  it('reconciles imported admitted records without a ledger and refuses changed receipt identities', async () => {
    const test = fixture();
    await test.service.start(input);
    const record = (await test.registry.list())[0]!;
    // Simulate the exact imported fork shape: a linked record, but no top-level ledger.
    await test.registry.replaceWorkflowAttempts([]);
    test.controller.abort();
    const restarted = createWorktreeWorkflows({ ...test.options, signal: new AbortController().signal });
    await restarted.reconcile();
    expect((await test.registry.workflowAttempts())[0]).toMatchObject({ worktreeId: record.id, admission: registered });
    test.receipts.set('attempt', {
      ...registered,
      admissionId: 'foreign-admission',
      run: { ...run, runId: 'foreign-run' },
    });
    await expect(restarted.start(input)).rejects.toMatchObject({ code: 'unknown' });
    expect((await test.registry.list())[0]!.workflow).toEqual(record.workflow);
    expect(test.operations.spawn).toHaveBeenCalledOnce();
    expect(test.admissions.launch).toHaveBeenCalledOnce();
    expect(test.operations.close).not.toHaveBeenCalled();
  });

  it('fences admission/run identities and retained state again inside the locked operation', async () => {
    const test = fixture();
    const workflow: WorktreeWorkflow = {
      attemptId: 'attempt',
      fingerprint: 'digest',
      state: 'admitted',
      admissionId: 'admission',
      runId: 'run',
    };
    const record = test.record(workflow);
    const canonical = createWorktreeRegistry(
      await registryFile(test.root, test.root, test.options.environment, testHost),
      { host: testHost },
    );
    await canonical.replace([record]);
    const operations = createWorktreeOperations({
      host: testHost,
      homeDir: test.root,
      environment: test.options.environment,
      git: {
        ...test.git,
        addWorktree: vi.fn(),
        addExistingWorktree: vi.fn(),
        listBranches: vi.fn(),
        removeWorktree: vi.fn(),
        deleteBranch: vi.fn(),
        pruneWorktrees: vi.fn(),
        remoteBaseRef: vi.fn(),
        mergeBranch: vi.fn(),
      },
    });
    const context = { cwd: test.root, sessionId: 'parent' };
    for (const changed of [
      { ...workflow, admissionId: 'other' },
      { ...workflow, runId: 'other' },
    ])
      await expect(operations.linkWorkflow(context, record.id, changed)).rejects.toMatchObject({
        code: 'invalid_request',
      });
    await operations.linkWorkflow(context, record.id, { ...workflow, state: 'retained' });
    await expect(operations.linkWorkflow(context, record.id, workflow)).rejects.toMatchObject({
      code: 'invalid_request',
    });
    expect((await canonical.list())[0]!.workflow?.state).toBe('retained');
  });

  it('never reactivates deliberately retained terminal work on retries', async () => {
    const test = fixture();
    await test.service.start(input);
    test.emit(state({ stage: 'error', outcome: 'failed' }));
    await vi.waitFor(async () => expect((await test.registry.workflowAttempts())[0]!.state).toBe('retained'));
    vi.mocked(test.operations.linkWorkflow).mockClear();
    expect((await test.service.start(input)).admission).toEqual(registered);
    expect(test.operations.linkWorkflow).not.toHaveBeenCalled();
    expect((await test.registry.list())[0]!.workflow?.state).toBe('retained');
    test.emit(state());
    expect(test.operations.close).not.toHaveBeenCalled();
  });

  it('exposes only repository keys and inputs to code mode, not trusted overrides or allocation', async () => {
    const test = fixture();
    const namespace = createWorktreeNamespace({
      operations: test.operations,
      workflows: () => test.service,
      execution: { cwd: test.root, sessionId: 'parent' },
      assertAvailable() {},
    });
    const members = namespace.bind({
      sessionId: 'parent',
      caller: 'main',
      signal: test.controller.signal,
      onDispose() {},
    });
    const launch = members.startWorkflow as (request: unknown) => Promise<unknown>;
    for (const extra of [{ allocation: {} }, { overrides: {} }, { source: 'network' }, { targetSessionId: 'foreign' }])
      await expect(launch({ key: definition.key, attemptId: 'attempt', ...extra })).rejects.toThrow();
    expect(test.operations.spawn).not.toHaveBeenCalled();
    expect(await launch({ key: definition.key, attemptId: 'attempt' })).toEqual({
      attemptId: 'attempt',
      worktreeId: 'worktree',
      sessionId: 'child',
      branch: 'wf/verify.workflow/attempt',
      admission: 'registered',
      runId: 'run',
    });
  });

  it('fails closed for malformed stored intents, non-repository sources and unsafe branch/profile names', async () => {
    const test = fixture();
    for (const bad of [
      { ...input, definition: { source: 'network', key: 'job.yaml' } },
      { ...input, branch: '--unsafe' },
      { ...input, sparseProfile: '../bad' },
    ])
      await expect(test.service.start(bad)).rejects.toMatchObject({ code: 'not_started' });
    expect(test.operations.spawn).not.toHaveBeenCalled();
    expect(await test.registry.workflowAttempts()).toEqual([]);
    const malformed = { attemptId: 'attempt' } as WorktreeWorkflowAttempt;
    await expect(test.registry.replaceWorkflowAttempts([malformed])).rejects.toMatchObject({
      code: 'registry_read_failed',
    });
  });

  it('spawns worktree sessions with sessionName > report.name > definitionKeyStem while keeping branch stem and overrides.name intact', async () => {
    const runCase = async (
      attemptId: string,
      reportName: string | undefined,
      overrides?: PoWorkflowAdmissionOverrides,
    ) => {
      const test = fixture();
      vi.mocked(test.admissions.validate).mockResolvedValueOnce({
        errors: [],
        warnings: [],
        deferred: [],
        ...(reportName !== undefined ? { name: reportName } : {}),
      });
      vi.mocked(test.operations.spawn).mockImplementationOnce(async (_context, request, options) => {
        const created = test.record({ ...options!.workflow!, state: 'spawned' });
        await test.registry.transaction(() => test.registry.replace([created]));
        return { ...created, branch: request.branch };
      });
      await test.service.start({
        attemptId,
        definition: { source: 'repo', key: '.po/workflows/dev-full.workflow.yaml' },
        ...(overrides ? { overrides } : {}),
      });
      const spawnCall = vi.mocked(test.operations.spawn).mock.calls[0]!;
      const launchCall = vi.mocked(test.admissions.launch).mock.calls[0]!;
      return { spawnRequest: spawnCall[1], launchOverrides: launchCall[2] };
    };

    const explicit = await runCase('a1', 'Dev Full', { sessionName: 'Custom Session', name: 'Run Label' });
    expect(explicit.spawnRequest).toMatchObject({ name: 'Custom Session', branch: 'wf/dev-full.workflow/a1' });
    expect(explicit.launchOverrides).toMatchObject({ name: 'Run Label', sessionName: 'Custom Session' });

    const declared = await runCase('a2', 'Dev Full', { name: 'Run Label Only' });
    expect(declared.spawnRequest).toMatchObject({ name: 'Dev Full', branch: 'wf/dev-full.workflow/a2' });
    expect(declared.launchOverrides).toMatchObject({ name: 'Run Label Only' });

    const fallback = await runCase('a3', undefined);
    expect(fallback.spawnRequest).toMatchObject({ name: 'dev-full', branch: 'wf/dev-full.workflow/a3' });
  });
});

it('releases the workflow observer once when the owning generation closes', async () => {
  const test = fixture();
  await test.service.start(input);
  test.controller.abort();
  await vi.waitFor(() => expect(test.stop).toHaveBeenCalledOnce());
  test.emit(state());
  expect(test.operations.close).not.toHaveBeenCalled();
});
