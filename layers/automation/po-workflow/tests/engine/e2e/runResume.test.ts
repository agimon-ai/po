import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { workflowDefinitionRevision } from '../../../src/services/jobIdentity';
import { RecoverWorkflowService } from '../../../src/services/RecoverWorkflowService';
import { findResumableRuns, resumeRuns, wakeParkedRuns } from '../../../src/services/runResume';
import { RunWorkflowService } from '../../../src/services/RunWorkflowService';
import type { StepExecutor } from '../../../src/services/workflowEngine/type';
import { WorkflowParserService } from '../../../src/services/WorkflowParserService';
import { WorkflowRegistryService } from '../../../src/services/WorkflowRegistryService';
import { createTestWorkflowRuntime, patchRunRecord, patchRunState } from '../../helpers/workflowRuntime';

const TEST_TIMEOUT_MS = 30_000;
const DEAD_PID = 99_999_999;
const OWNER = 'resume-owner';

describe('owner YAML resume', () => {
  let directory: string;
  let runtime: ReturnType<typeof createTestWorkflowRuntime>;
  let registry: WorkflowRegistryService;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'workflow-owner-resume-'));
    runtime = createTestWorkflowRuntime({
      cwd: directory,
      homeDirectory: directory,
      temporaryDirectory: directory,
      baseEnvironment: {},
    });
    registry = new WorkflowRegistryService(runtime, join(directory, 'registry'));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('scopes discovery before reconstruction while checking exact and escaped owners', async () => {
    const list = vi.spyOn(registry, 'listRuns');
    for (const owner of [OWNER, OWNER + '-other', 'escaped"owner', 'foreign']) {
      await registry.createRun({
        displayName: randomUUID(),
        dryRun: false,
        workflowPath: join(directory, 'test.yml'),
        env: { PO_SESSION_ID: owner },
        pid: DEAD_PID,
      });
    }
    for (const owner of [OWNER, 'escaped"owner']) {
      expect(await findResumableRuns(registry, owner)).toHaveLength(1);
      expect(await list.mock.results.at(-1)?.value).toHaveLength(owner === OWNER ? 2 : 4);
      expect(list).toHaveBeenLastCalledWith(undefined, owner);
    }
  });

  it('selects dead runnable PIDs and marked interruptions, but not live, paused, stopped or foreign runs', async () => {
    const create = (name: string, owner = OWNER, pid = DEAD_PID) =>
      registry.createRun({
        displayName: name,
        dryRun: false,
        workflowPath: join(directory, 'test.yml'),
        env: { PO_SESSION_ID: owner },
        pid,
      });
    await create('dead');
    await create('live', OWNER, process.pid);
    const paused = await create('paused');
    await patchRunRecord(registry, paused.runId, { executionState: 'paused' });
    const stopped = await create('stopped');
    await patchRunState(registry, stopped.runId, (state) => {
      state.stop = { schemaVersion: 1, runId: stopped.runId, requestedAt: new Date().toISOString() };
    });
    await create('foreign', 'other-owner');
    const marked = await create('marked', OWNER, process.pid);
    await registry.markResumable(marked, 'host_shutdown');
    await registry.finalizeRun(marked, { stage: 'error', outcome: 'interrupted' });
    const unmarked = await create('unmarked');
    await registry.finalizeRun(unmarked, { stage: 'error', outcome: 'interrupted' });
    const failed = await create('failed');
    await registry.markResumable(failed, 'released');
    await registry.finalizeRun(failed, { stage: 'error', outcome: 'failed' });

    expect((await findResumableRuns(registry, OWNER)).map((run) => run.runKey).sort()).toEqual(['dead', 'marked']);
    const recover = vi.fn().mockResolvedValue({ content: [] });
    await resumeRuns(registry, OWNER, { recover });
    expect(
      recover.mock.calls.map(([target]) => String(target.runKey)).sort((left, right) => left.localeCompare(right)),
    ).toEqual(['dead', 'marked']);
    expect(
      recover.mock.calls.every(
        ([, options]) => options.reason === 'startup' && typeof options.expectedRunId === 'string',
      ),
    ).toBe(true);
    for (const key of ['paused', 'stopped', 'dead']) {
      expect(await registry.readRunByKey('default', 'error', key)).toMatchObject({ outcome: 'interrupted' });
    }
    expect(await registry.readRunByKey('default', 'running', 'foreign')).toMatchObject({ stage: 'running' });
    expect(await registry.readRunByKey('default', 'running', 'live')).toMatchObject({ stage: 'running' });
  });

  it('scans once, bounds stop checks and drains sibling dispatches after a refusal', async () => {
    const handle = await registry.createRun({
      displayName: 'candidate',
      dryRun: false,
      workflowPath: join(directory, 'test.yml'),
      env: { PO_SESSION_ID: OWNER },
      pid: DEAD_PID,
    });
    await registry.markResumable(handle, 'host_shutdown');
    await registry.finalizeRun(handle, { stage: 'error', outcome: 'interrupted' });
    const record = await registry.readRunRecordById(handle.runId);
    const runs = Array.from({ length: 25 }, (_, index) => ({ ...record, runKey: String(index), runId: randomUUID() }));
    const list = vi.spyOn(registry, 'listRuns').mockResolvedValue(runs);
    const stops = vi.spyOn(registry, 'stoppedRunIds');
    const recover = vi.fn().mockRejectedValueOnce(new Error('refused')).mockResolvedValue({ content: [] });
    await expect(resumeRuns(registry, OWNER, { recover })).rejects.toThrow('refused');
    expect(list).toHaveBeenCalledTimes(1);
    expect(stops).toHaveBeenCalledExactlyOnceWith(runs.map((run) => run.runId));
    expect(recover).toHaveBeenCalledTimes(runs.length);
  });

  it('fences targeted reconciliation against another owner and a replaced run', async () => {
    const run = await registry.createRun({
      displayName: 'fenced',
      dryRun: false,
      workflowPath: '/tmp/test.yml',
      pid: DEAD_PID,
      env: { PO_SESSION_ID: OWNER },
    });
    const record = await registry.readRunRecordById(run.runId);
    await registry.reconcileStaleRun(record, 'other-owner');
    expect(await registry.readRunRecordById(run.runId)).toMatchObject({ stage: 'running' });
    // A record read from an earlier generation does not settle the generation that replaced it.
    await registry.reconcileStaleRun({ ...record, runId: randomUUID() }, OWNER);
    expect(await registry.readRunRecordById(run.runId)).toMatchObject({ stage: 'running', runId: run.runId });
  });

  it.each(['crash', 'host_shutdown'] as const)(
    'replays only the cursor job from its first step after %s',
    async (cause) => {
      const workflowPath = join(directory, 'cursor.yml');
      const earlier = join(directory, 'earlier.txt');
      const cursor = join(directory, 'cursor.txt');
      writeFileSync(earlier, 'earlier\n');
      writeFileSync(cursor, 'first\n');
      writeFileSync(
        workflowPath,
        `name: Cursor Resume
on:
  workflow_dispatch:
jobs:
  earlier:
    steps:
      - run: echo earlier >> "${earlier}"
  cursor:
    needs: earlier
    steps:
      - run: echo first >> "${cursor}"
      - run: echo second >> "${cursor}"
`,
      );
      const run = await registry.createRun({
        displayName: 'cursor-resume',
        dryRun: false,
        workflowPath,
        pid: DEAD_PID,
        env: { PO_SESSION_ID: OWNER },
      });
      await registry.updateExecutionCursor(run, { job: 'cursor', stepName: 'second', stepIndex: 1, phase: 'step' });
      await patchRunRecord(registry, run.runId, { failedJob: 'earlier' });
      if (cause === 'host_shutdown') {
        await registry.markResumable(run, cause);
        await registry.finalizeRun(run, { stage: 'error', outcome: 'interrupted', exitCode: 130 });
      }
      const recovery = new RecoverWorkflowService(
        runtime,
        registry,
        new RunWorkflowService(undefined, { runtime, registry }),
      );
      const recover = vi.fn(async (target: { workspace: string; runKey: string }) => {
        expect(await registry.readRunByKey(target.workspace, 'error', target.runKey)).toMatchObject({
          failedJob: 'cursor',
        });
        const result = await recovery.recoverForSession(target, OWNER);
        expect(result.exitCode).toBe(0);
        return { content: [] };
      });
      await resumeRuns(registry, OWNER, { recover });
      expect(recover).toHaveBeenCalledTimes(1);
      expect(readFileSync(earlier, 'utf8')).toBe('earlier\n');
      expect(readFileSync(cursor, 'utf8')).toBe('first\nfirst\nsecond\n');
      expect(await registry.readRunByKey('default', 'completed', 'cursor-resume')).toMatchObject({
        outcome: 'success',
      });
      expect(await findResumableRuns(registry, OWNER)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it.each([
    'valid',
    'missing',
    'mismatch at publication',
    'changed definition',
    'changed inputs',
    'not opted in',
    'uncertain effect',
    'unverified checkpoint',
  ] as const)('runs the named recovery handoff only before dispatch: %s', async (scenario) => {
    const workflowPath = join(directory, 'handoff.yml');
    const yaml = 'name: Handoff\njobs:\n  build:\n    steps:\n      - run: echo ';
    writeFileSync(workflowPath, yaml + 'local');
    let frozen = '';
    const prepareRecoveryAuthority = vi.fn(async (_previousRunId: string, _sessionId: string, fingerprint: string) => {
      if (scenario === 'missing') throw new Error('Missing binding');
      if (fingerprint !== frozen) throw new Error('Launch inputs changed');
      return publish;
    });
    const publish = vi.fn(async (_runId: string, fingerprint: string) => {
      if (scenario === 'mismatch at publication' || fingerprint !== frozen) throw new Error('Binding changed');
    });
    const durable = {
      ...runtime.workflowHost,
      owner: { token: 'owner', generation: 1 },
      assertOwnership() {},
      isOwnerAlive: () => true,
      registerLaunchAuthority: vi.fn(async () => {}),
      prepareRecoveryAuthority,
      interruptionReason: () => (scenario === 'uncertain effect' ? 'Previous effect is uncertain' : undefined),
    };
    runtime = { ...runtime, workflowHost: { ...runtime.workflowHost, durable } };
    registry = new WorkflowRegistryService(runtime, join(directory, 'registry'));
    const beforeDispatch = 'Fixture stopped before dispatch';
    await expect(
      new RunWorkflowService(undefined, { runtime, registry, ownsTerminal: false }).run({
        name: 'handoff',
        workflowPath,
        env: { PO_SESSION_ID: OWNER },
        inputs: { brief: 'original' },
        authorizeRegistration: async (_runId, fingerprint) => {
          frozen = fingerprint;
          throw new Error(beforeDispatch);
        },
      }),
    ).rejects.toThrow(beforeDispatch);
    expect(frozen).toMatch(/^[a-f0-9]{64}$/);
    const predecessor = await registry.readRunByKey('default', 'error', 'handoff');
    const runId = predecessor.runId!;
    await patchRunRecord(registry, runId, { outcome: 'interrupted', failedJob: 'build' });
    // Only the saved definition may run, even if the local YAML has changed.
    writeFileSync(workflowPath, yaml + 'changed');
    if (scenario === 'changed definition') {
      const workflow = await new WorkflowParserService(runtime).parseWorkflowFile(workflowPath);
      await patchRunRecord(registry, runId, {
        configuration: { workflow, revision: workflowDefinitionRevision(workflow) },
      });
    }
    if (scenario === 'changed inputs') await patchRunRecord(registry, runId, { inputs: { brief: 'changed' } });
    const command = vi.fn<NonNullable<StepExecutor['command']>>(async (request) => {
      expect(request.command).toBe('echo local');
      expect(publish).toHaveBeenCalledWith(request.env.WORKFLOW_RUN_ID, frozen);
      return { completion: Promise.resolve({ exitCode: 0 }), stop: async () => {} };
    });
    const onRegistered = vi.fn();
    const recovery = new RecoverWorkflowService(
      runtime,
      registry,
      new RunWorkflowService(undefined, { runtime, registry, stepExecutor: { command }, ownsTerminal: false }),
      undefined,
      undefined,
      {
        expectedRunId: predecessor.runId,
        authorizePinnedCheckpoint:
          scenario === 'not opted in'
            ? undefined
            : (record) =>
                scenario !== 'unverified checkpoint' &&
                record.runId === predecessor.runId &&
                record.outcome === 'interrupted',
        helpActive: () => true,
        byOwner: true,
        onRegistered,
      },
    );
    const replay = recovery.recoverForSession({ workspace: predecessor.workspace, runKey: predecessor.runKey }, OWNER);
    if (scenario === 'valid') {
      expect(await replay).toMatchObject({ exitCode: 0 });
      const successor = await registry.readRunByKey(predecessor.workspace, 'completed', predecessor.runKey);
      expect(successor.runId).not.toBe(predecessor.runId);
      expect(successor.recoveredFrom?.runId).toBe(predecessor.runId);
      expect(publish).toHaveBeenCalledExactlyOnceWith(successor.runId, frozen);
      expect(onRegistered).toHaveBeenCalledOnce();
      expect(command).toHaveBeenCalledOnce();
    } else {
      const refusal =
        scenario === 'missing'
          ? 'Missing binding'
          : scenario === 'mismatch at publication'
            ? 'Binding changed'
            : scenario === 'changed inputs' || scenario === 'changed definition'
              ? 'Launch inputs changed'
              : 'Pinned profile workflow recovery is unavailable.';
      await expect(replay).rejects.toThrow(refusal);
      expect(onRegistered).not.toHaveBeenCalled();
      expect(command).not.toHaveBeenCalled();
      if (scenario !== 'mismatch at publication') {
        expect(publish).not.toHaveBeenCalled();
        expect(await registry.readLineageEvidence(runId)).toHaveLength(1);
      }
    }
    if (scenario === 'not opted in' || scenario === 'uncertain effect' || scenario === 'unverified checkpoint')
      expect(prepareRecoveryAuthority).not.toHaveBeenCalled();
    else
      expect(prepareRecoveryAuthority).toHaveBeenCalledExactlyOnceWith(
        runId,
        OWNER,
        scenario === 'changed inputs' || scenario === 'changed definition' ? expect.not.stringMatching(frozen) : frozen,
        undefined,
      );
    expect(durable.registerLaunchAuthority).not.toHaveBeenCalled();
  });

  /** A workflow whose review job's agent step waits on the person's approval the first time it runs. */
  function parkingWorkflow(after: string, maxWorkflows?: number) {
    const workflowPath = join(directory, 'park.yml');
    const log = join(directory, 'park.log');
    writeFileSync(log, '');
    writeFileSync(
      workflowPath,
      `name: Park Resume
${maxWorkflows === undefined ? '' : `max-workflows: ${maxWorkflows}\n`}on:
  workflow_dispatch:
pre:
  steps:
    - run: echo pre >> "${log}"
post:
  steps:
    - run: echo post >> "${log}"
jobs:
  build:
    steps:
      - run: echo build >> "${log}"
  review:
    needs: build
    steps:
      - run: echo before >> "${log}"
      - name: Group
        parallel:
          - name: Lint
            run: echo lint >> "${log}"
          - name: Review
            runConfig: { preset: dev }
            customRun: { prompt: Review it }
      - run: ${JSON.stringify(after)}
`,
    );
    const calls: { resume?: { sessionId: string }; attempt?: number; attemptId?: string }[] = [];
    const executor: StepExecutor = {
      custom: async (request) => {
        calls.push({
          resume: request.resume,
          attempt: request.attempt,
          attemptId: request.outcome?.attemptId,
        });
        return {
          ref: { kind: 'session', id: 'review-session', label: 'Review' },
          completion: Promise.resolve(
            calls.length === 1 ? { waiting: { sessionId: 'review-session', approvalIds: ['a1'] } } : { exitCode: 0 },
          ),
          stop: async () => undefined,
        };
      },
    };
    const runner = () => new RunWorkflowService(undefined, { runtime, registry, stepExecutor: executor });
    const launch = () => runner().run({ workflowPath, name: 'park-resume', env: { PO_SESSION_ID: OWNER } });
    const recover = () =>
      new RecoverWorkflowService(runtime, registry, runner()).recoverForSession(
        { workspace: 'default', runKey: 'park-resume' },
        OWNER,
      );
    return { log, calls, launch, recover };
  }

  it(
    "parks a job step on the person's approval and resumes it in place, without re-running finished steps",
    async () => {
      const { log, calls, launch, recover } = parkingWorkflow(`echo after >> "${join(directory, 'park.log')}"`);

      // Interrupted, and told apart from any other interruption so a launcher does not report a failure.
      expect(await launch()).toMatchObject({ exitCode: 130, waiting: true });
      const parked = await registry.readRunByKey('default', 'error', 'park-resume');
      expect(parked).toMatchObject({
        outcome: 'interrupted',
        failedJob: 'review',
        wait: {
          job: 'review',
          jobAttempt: 1,
          matrixIndex: 0,
          parkedRunId: parked.runId,
          entries: [
            {
              slot: 'steps/1/1',
              stepName: 'Review',
              sessionId: 'review-session',
              approvalIds: ['a1'],
              timeoutAttempt: 0,
            },
          ],
        },
      });
      expect(parked.wait?.entries[0]?.attemptId).toBe(calls[0]?.attemptId);
      expect(calls[0]?.attemptId).toEqual(expect.any(String));
      expect(parked.errorMessage).toContain("Waiting for the person's approval");
      // post: waits for the run to end, and a parked run is not resumed on its own.
      expect(readFileSync(log, 'utf8')).toBe('pre\nbuild\nbefore\nlint\n');
      expect(await findResumableRuns(registry, OWNER)).toEqual([]);

      expect((await recover()).exitCode).toBe(0);
      // Setup steps, the earlier job and the finished steps of the parked attempt do not run again.
      expect(readFileSync(log, 'utf8')).toBe('pre\nbuild\nbefore\nlint\nafter\npost\n');
      expect(calls).toHaveLength(2);
      expect(calls[1]).toEqual({
        resume: { sessionId: 'review-session' },
        attempt: calls[0]?.attempt,
        attemptId: calls[0]?.attemptId,
      });
      const completed = await registry.readRunByKey('default', 'completed', 'park-resume');
      expect(completed.wait).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'runs a job retry after a resume for real, replaying only the attempt that parked',
    async () => {
      const flag = join(directory, 'after.flag');
      const { log, calls, launch, recover } = parkingWorkflow(
        `test -f "${flag}" || { : > "${flag}"; exit 1; }; echo after >> "${join(directory, 'park.log')}"`,
      );

      expect((await launch()).exitCode).toBe(130);
      expect((await recover()).exitCode).toBe(0);
      // Attempt 1 replays its finished steps and fails on the last; attempt 2 runs every step again.
      expect(readFileSync(log, 'utf8')).toBe('pre\nbuild\nbefore\nlint\nbefore\nlint\nafter\npost\n');
      expect(calls.map((call) => call.resume?.sessionId)).toEqual([undefined, 'review-session', undefined]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'resumes a parked run even when the running limit is reached, since it is the same run',
    async () => {
      const { launch, recover } = parkingWorkflow('true', 1);

      expect((await launch()).exitCode).toBe(130);
      // Another live run now holds the only slot; a fresh launch would be refused.
      await registry.createRun({
        displayName: 'other',
        dryRun: false,
        workflowPath: join(directory, 'park.yml'),
        pid: process.pid,
      });
      expect((await recover()).exitCode).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'resumes the matrix copy that parked, replaying the copies and steps that already finished',
    async () => {
      const workflowPath = join(directory, 'matrix-park.yml');
      const log = join(directory, 'matrix-park.log');
      writeFileSync(log, '');
      writeFileSync(
        workflowPath,
        `name: Matrix Park
on:
  workflow_dispatch:
jobs:
  review:
    strategy:
      matrix:
        target: [one, two]
    steps:
      - run: echo shell-\${{ matrix.target }} >> "${log}"
      - runConfig: { preset: dev }
        customRun:
          prompt: Review \${{ matrix.target }}
`,
      );
      const calls: { matrixIndex?: number; prompt: string; resume?: string }[] = [];
      const executor: StepExecutor = {
        custom: async (request) => {
          calls.push({
            matrixIndex: request.matrixIndex,
            prompt: request.customRun.prompt,
            resume: request.resume?.sessionId,
          });
          const parks = request.matrixIndex === 1 && request.resume === undefined;
          return {
            ref: { kind: 'session', id: 'review-two', label: 'Review' },
            completion: Promise.resolve(
              parks ? { waiting: { sessionId: 'review-two', approvalIds: ['a1'] } } : { exitCode: 0 },
            ),
            stop: async () => undefined,
          };
        },
      };
      const runner = () => new RunWorkflowService(undefined, { runtime, registry, stepExecutor: executor });

      expect((await runner().run({ workflowPath, name: 'matrix-park', env: { PO_SESSION_ID: OWNER } })).exitCode).toBe(
        130,
      );
      const parked = await registry.readRunByKey('default', 'error', 'matrix-park');
      expect(parked.wait).toMatchObject({ job: 'review', matrixIndex: 1, entries: [{ slot: 'steps/1' }] });

      const recovered = await new RecoverWorkflowService(runtime, registry, runner()).recoverForSession(
        { workspace: 'default', runKey: 'matrix-park' },
        OWNER,
      );
      expect(recovered.exitCode).toBe(0);
      expect(readFileSync(log, 'utf8')).toBe('shell-one\nshell-two\n');
      expect(calls).toEqual([
        { matrixIndex: 0, prompt: 'Review one', resume: undefined },
        { matrixIndex: 1, prompt: 'Review two', resume: undefined },
        { matrixIndex: 1, prompt: 'Review two', resume: 'review-two' },
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  describe('waking parked runs', () => {
    /** The queue as the owner reads it: the parked step's one request is in `state`. */
    const queue = (state: string) => ({ unsettled: vi.fn(async () => [{ id: 'a1', state }]) });
    /** The owner's launcher, answering a refused recovery the way the recover tool does. */
    const launcherOf = (recover: () => Promise<unknown>) => ({
      recover: vi.fn(async () => {
        try {
          await recover();
          return { content: [] };
        } catch (error) {
          return { content: [{ type: 'text' as const, text: (error as Error).message }], isError: true };
        }
      }),
    });

    it(
      'leaves an undecided run parked and resumes it once the person answers',
      async () => {
        const { launch, recover, calls } = parkingWorkflow('true');
        expect((await launch()).exitCode).toBe(130);
        const launcher = launcherOf(recover);

        expect(await wakeParkedRuns(registry, OWNER, launcher, queue('pending'))).toEqual(['review-session']);
        expect(launcher.recover).not.toHaveBeenCalled();

        expect(await wakeParkedRuns(registry, OWNER, launcher, queue('denied'))).toEqual([]);
        expect(launcher.recover).toHaveBeenCalledOnce();
        expect(calls.at(-1)?.resume).toEqual({ sessionId: 'review-session' });
        expect((await registry.readRunByKey('default', 'completed', 'park-resume')).wait).toBeUndefined();
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'resumes a parked run with its saved definition after the file changed',
      async () => {
        const { launch, recover, calls } = parkingWorkflow('true');
        expect((await launch()).exitCode).toBe(130);
        // Edited while parked: the resume runs the definition the run was approved under.
        const path = join(directory, 'park.yml');
        writeFileSync(path, readFileSync(path, 'utf8').replace('Review it', 'Review it again'));
        const launcher = launcherOf(recover);

        expect(await wakeParkedRuns(registry, OWNER, launcher, queue('approved'))).toEqual([]);
        expect(launcher.recover).toHaveBeenCalledOnce();
        expect(calls.at(-1)?.resume).toEqual({ sessionId: 'review-session' });
        expect((await registry.readRunByKey('default', 'completed', 'park-resume')).wait).toBeUndefined();
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'keeps a refused resume on the wait instead of retrying it on every change',
      async () => {
        const { launch } = parkingWorkflow('true');
        expect((await launch()).exitCode).toBe(130);
        const refused = 'The workflow session cannot resume this run.';
        const launcher = {
          recover: vi.fn(async () => ({ content: [{ type: 'text' as const, text: refused }], isError: true })),
        };

        expect(await wakeParkedRuns(registry, OWNER, launcher, queue('approved'))).toEqual([]);
        const parked = await registry.readRunByKey('default', 'error', 'park-resume');
        expect(parked.wait?.blocked).toContain(refused);
        await wakeParkedRuns(registry, OWNER, launcher, queue('approved'));
        expect(launcher.recover).toHaveBeenCalledOnce();
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'does not block a run that another resume or a Stop holds',
      async () => {
        const { launch } = parkingWorkflow('true');
        expect((await launch()).exitCode).toBe(130);
        const claimed = 'Workflow recovery is already claimed: default/park-resume';
        const launcher = {
          recover: vi.fn(async () => ({ content: [{ type: 'text' as const, text: claimed }], isError: true })),
        };

        await wakeParkedRuns(registry, OWNER, launcher, queue('approved'));
        expect(launcher.recover).toHaveBeenCalledOnce();
        expect((await registry.readRunByKey('default', 'error', 'park-resume')).wait?.blocked).toBeUndefined();
      },
      TEST_TIMEOUT_MS,
    );
  });

  it('guards requestLauncherStaleStop on exact launcher, runId, and dead process', async () => {
    const workflowPath = join(directory, 'launcher-stop.yml');
    writeFileSync(workflowPath, 'name: Launcher Stop\njobs:\n  build:\n    steps:\n      - run: echo ok\n');
    const handle = await registry.createRun({
      workspace: 'default',
      displayName: 'handed-stale',
      dryRun: false,
      workflowPath,
      env: { PO_SESSION_ID: OWNER, PO_WORKFLOW_LAUNCHER_SESSION_ID: 'launcher-1' },
      pid: process.pid,
    });
    // Live PID throws.
    await expect(
      registry.requestLauncherStaleStop(handle.workspace, handle.runKey, 'stop', handle.runId, 'launcher-1'),
    ).rejects.toThrow('not known to be dead');

    await patchRunRecord(registry, handle.runId, { pid: DEAD_PID });

    // Wrong launcher throws.
    await expect(
      registry.requestLauncherStaleStop(handle.workspace, handle.runKey, 'stop', handle.runId, 'other-launcher'),
    ).rejects.toThrow('ownership changed');

    // Wrong expectedRunId throws.
    await expect(
      registry.requestLauncherStaleStop(handle.workspace, handle.runKey, 'stop', 'wrong-run-id', 'launcher-1'),
    ).rejects.toThrow('ownership changed');

    // Exact launcher, runId, and dead PID succeeds and finalizes to error/interrupted with stop recorded.
    const receipt = await registry.requestLauncherStaleStop(
      handle.workspace,
      handle.runKey,
      'launcher cancel',
      handle.runId,
      'launcher-1',
    );
    expect(receipt).toMatchObject({ runId: handle.runId, reason: 'launcher cancel' });
    const finalized = await registry.readRunByKey(handle.workspace, 'error', handle.runKey);
    expect(finalized.outcome).toBe('interrupted');
    expect(await registry.hasStopRequest({ runId: handle.runId })).toBe(true);
  });

  it('uses workflowRunOwner consistently when admission.ownerSessionId diverges from env.PO_SESSION_ID', async () => {
    const workflowPath = join(directory, 'divergent.yml');
    writeFileSync(workflowPath, 'name: Divergent\njobs:\n  build:\n    steps:\n      - run: echo ok\n');
    const handle = await registry.createRun({
      workspace: 'default',
      displayName: 'div-stale',
      dryRun: false,
      workflowPath,
      env: { PO_SESSION_ID: 'stale-env-owner' },
      pid: DEAD_PID,
    });
    await patchRunRecord(registry, handle.runId, {
      admission: {
        attemptId: 'attempt-1',
        admissionId: '00000000-0000-4000-8000-000000000001',
        ownerSessionId: 'admitted-owner',
        launcherSessionId: 'launcher-1',
        reason: 'launch',
      },
    });
    // findResumableRuns finds it under admitted-owner, not stale-env-owner.
    expect((await findResumableRuns(registry, 'admitted-owner')).map((r) => r.runKey)).toEqual([handle.runKey]);
    expect(await findResumableRuns(registry, 'stale-env-owner')).toEqual([]);

    // reconcileStaleRun succeeds for admitted-owner and ignores stale-env-owner.
    const ignored = await registry.reconcileStaleRun(
      { workspace: handle.workspace, runKey: handle.runKey, runId: handle.runId },
      'stale-env-owner',
    );
    expect(ignored.stage).toBe('running');
    const reconciled = await registry.reconcileStaleRun(
      { workspace: handle.workspace, runKey: handle.runKey, runId: handle.runId },
      'admitted-owner',
    );
    expect(reconciled.stage).toBe('error');

    // clearResume respects workflowRunOwner too.
    await patchRunRecord(registry, handle.runId, {
      resume: { reason: 'host_shutdown', at: '2026-01-01T00:00:00.000Z' },
    });
    await registry.clearResume(
      { workspace: handle.workspace, runKey: handle.runKey, runId: handle.runId },
      'stale-env-owner',
    );
    expect((await registry.readRunByKey(handle.workspace, 'error', handle.runKey)).resume).toBeDefined();
    await registry.clearResume(
      { workspace: handle.workspace, runKey: handle.runKey, runId: handle.runId },
      'admitted-owner',
    );
    expect((await registry.readRunByKey(handle.workspace, 'error', handle.runKey)).resume).toBeUndefined();
  });
});
