import { translateMessage } from '@agimon-ai/po-core/locale';
import { describe, expect, it, vi } from 'vitest';

import {
  createWorkflowSessionLifecycle,
  isWorkflowSession,
  normalSessionWorkflowBrief,
  pausedLauncherActivity,
  sessionWorkflows,
  workflowSessionActivity,
  workflowSessionBrief,
  workflowSessionName,
  type WorkflowSessionLifecycleDeps,
} from '../../../src/services/workflowSession';
import type { WorkflowRunView } from '../../../src/types/webWorkflows';

const run = (overrides: Partial<WorkflowRunView> = {}): WorkflowRunView => ({
  runKey: 'release-1',
  workspace: 'po',
  displayName: 'release',
  workflowPath: '/repo/release.workflow.yml',
  stage: 'running',
  startedAt: '2026-01-01T00:00:00.000Z',
  ownerSessionId: 'child',
  launcherSessionId: 'parent',
  jobs: [],
  ...overrides,
});

function deps(overrides: Partial<WorkflowSessionLifecycleDeps> = {}) {
  return {
    parentSessionId: 'parent',
    publishActivity: vi.fn(),
    postNotice: vi.fn(async () => undefined),
    isIdle: vi.fn(async () => true),
    requestRelease: vi.fn(() => true),
    onPeerReady: vi.fn(() => () => undefined),
    ...overrides,
  } satisfies WorkflowSessionLifecycleDeps;
}

describe('workflow session presenters', () => {
  it('recognises a workflow session by provenance and names it after the workflow', () => {
    expect(isWorkflowSession({ sessionContext: { provenance: 'workflow-session' } })).toBe(true);
    expect(isWorkflowSession({ sessionContext: { provenance: 'workflow' } })).toBe(false);
    expect(isWorkflowSession({})).toBe(false);
    expect(workflowSessionName('/repo/.po/release-hardening.workflow.yaml')).toBe('release-hardening');
    expect(workflowSessionName('/repo/nightly.yml', ' Nightly ')).toBe('Nightly');
  });

  it('puts a failure or pause ahead of a run in progress on the rail line', () => {
    expect(workflowSessionActivity([])).toBeUndefined();
    expect(workflowSessionActivity([run({ position: { job: 'build', step: 'edit' } })])).toEqual({
      label: 'workflow · build › edit',
      since: '2026-01-01T00:00:00.000Z',
      tone: 'running',
    });
    expect(workflowSessionActivity([run()])).toMatchObject({ label: 'workflow · starting', tone: 'running' });
    expect(workflowSessionActivity([run(), run({ runKey: 'b', stage: 'error', failedJob: 'test' })])).toEqual({
      label: 'workflow failed · test',
      attention: true,
      tone: 'failed',
    });
    expect(workflowSessionActivity([run({ executionState: 'paused', position: { job: 'migrate' } })])).toEqual({
      label: 'workflow paused · migrate',
      tone: 'paused',
    });
    expect(workflowSessionActivity([run({ stopping: true })])).toEqual({
      label: 'workflow stopping',
      tone: 'running',
    });
    expect(workflowSessionActivity([run({ stage: 'error', outcome: 'interrupted', stoppedByUser: true })])).toEqual({
      label: 'workflow stopped',
    });
    expect(workflowSessionActivity([run({ stage: 'completed', outcome: 'success' })])).toEqual({
      label: 'workflow succeeded',
    });
    expect(pausedLauncherActivity([], [run({ executionState: 'paused' })])).toEqual({
      label: 'workflow paused',
      tone: 'paused',
    });
    expect(pausedLauncherActivity([run()], [run({ executionState: 'paused' })])).toBeUndefined();
    expect(pausedLauncherActivity([], [run({ executionState: 'paused' }), run({ runKey: 'r2' })])).toBeUndefined();
  });

  it('lists only unfinished runs for the rail', () => {
    expect(
      sessionWorkflows([
        run({ runId: 'a', workflowName: 'Blog post', position: { job: 'draft' } }),
        run({ runId: 'b', executionState: 'paused' }),
        run({ runId: 'c', stage: 'error', waiting: true }),
        run({ runId: 'failed', stage: 'error', failedJob: 'draft' }),
        run({ runId: 'interrupted', stale: true }),
        run({ runId: 'done', stage: 'completed', outcome: 'success' }),
        run({ runId: 'stopped', stage: 'error', stoppedByUser: true }),
      ]),
    ).toEqual([
      { runId: 'a', name: 'Blog post', state: 'running', job: 'draft' },
      { runId: 'b', name: 'release', state: 'paused' },
      { runId: 'c', name: 'release', state: 'waiting' },
    ]);
  });

  it('shows and briefs a run parked on approval as waiting, not failed', () => {
    const parked = run({ stage: 'error', waiting: true, position: { job: 'deploy' }, errorMessage: 'interrupted' });
    expect(workflowSessionActivity([parked])).toEqual({
      label: 'workflow waiting for approval · deploy',
      attention: true,
      tone: 'waiting',
    });
    expect(workflowSessionActivity([parked, run({ runKey: 'b', stage: 'error', failedJob: 'test' })])).toEqual({
      label: 'workflow failed · test',
      attention: true,
      tone: 'failed',
    });
    const brief = workflowSessionBrief([parked]);
    expect(brief).toContain("waiting for the person's approval");
    expect(brief).not.toContain('failed:');
  });

  it('briefs the owner agent with each run and how to troubleshoot it', () => {
    expect(workflowSessionBrief([])).toBe('');
    const brief = workflowSessionBrief([run({ stage: 'error', failedJob: 'test', errorMessage: 'exit 1' })]);
    expect(brief).toContain('runKey release-1, workspace po');
    expect(brief).toContain("job 'test' failed: exit 1");
    expect(brief).toContain('codemode-how-to-workflow');
  });
});

describe('workflow session lifecycle', () => {
  it('reports nothing it did not see change, so a woken session posts and releases nothing', async () => {
    const host = deps();
    const lifecycle = createWorkflowSessionLifecycle(host);
    await lifecycle.observe([run({ stage: 'completed', outcome: 'success', finishedAt: '2026-01-01T00:12:00.000Z' })]);
    expect(host.postNotice).not.toHaveBeenCalled();
    expect(host.requestRelease).not.toHaveBeenCalled();
    expect(host.publishActivity).toHaveBeenCalledWith({ label: 'workflow succeeded' });
  });

  it('posts a failure without asking for a release, and never releases after it', async () => {
    const host = deps();
    const lifecycle = createWorkflowSessionLifecycle(host);
    await lifecycle.observe([run()]);
    await lifecycle.observe([run({ stage: 'error', failedJob: 'test', errorMessage: 'exit 1' })]);
    expect(host.postNotice).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'error', body: expect.stringContaining('failed at job "test": exit 1') }),
    );
    // Recovered and finished: the reader was here, so the session stays live.
    await lifecycle.observe([run({ stage: 'completed', outcome: 'success' })]);
    expect(host.requestRelease).not.toHaveBeenCalled();
  });

  it('asks its parent to release it after an untouched success, once', async () => {
    const host = deps();
    const lifecycle = createWorkflowSessionLifecycle(host);
    await lifecycle.observe([run()]);
    const done = run({ stage: 'completed', outcome: 'success', finishedAt: '2026-01-01T00:12:00.000Z' });
    await lifecycle.observe([done]);
    expect(host.postNotice).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'info', body: 'Workflow "release" succeeded in 12m.' }),
    );
    expect(host.requestRelease).toHaveBeenCalledWith('parent', ['release-1']);
    await lifecycle.observe([done]);
    expect(host.requestRelease).toHaveBeenCalledOnce();
  });

  it('stays live once the reader started a turn, or while the agent is busy', async () => {
    const engaged = deps();
    const first = createWorkflowSessionLifecycle(engaged);
    await first.observe([run()]);
    first.agentStarted();
    await first.observe([run({ stage: 'completed', outcome: 'success' })]);
    expect(engaged.requestRelease).not.toHaveBeenCalled();

    const busy = deps({ isIdle: vi.fn(async () => false) });
    const second = createWorkflowSessionLifecycle(busy);
    await second.observe([run()]);
    await second.observe([run({ stage: 'completed', outcome: 'success' })]);
    expect(busy.requestRelease).not.toHaveBeenCalled();
  });

  it('retries the release once when the parent can hear it again', async () => {
    let ready: ((peer: string) => void) | undefined;
    const host = deps({
      requestRelease: vi.fn().mockReturnValueOnce(false).mockReturnValue(true),
      onPeerReady: vi.fn((listener: (peer: string) => void) => {
        ready = listener;
        return () => undefined;
      }),
    });
    const lifecycle = createWorkflowSessionLifecycle(host);
    await lifecycle.observe([run()]);
    await lifecycle.observe([run({ stage: 'completed', outcome: 'success' })]);
    expect(host.requestRelease).toHaveBeenCalledOnce();
    ready?.('someone-else');
    expect(host.requestRelease).toHaveBeenCalledOnce();
    ready?.('parent');
    expect(host.requestRelease).toHaveBeenCalledTimes(2);
  });

  it('posts nothing for a run its own agent launched in place', async () => {
    const host = deps();
    const lifecycle = createWorkflowSessionLifecycle(host);
    const own = run({ launcherSessionId: undefined });
    await lifecycle.observe([own]);
    await lifecycle.observe([{ ...own, stage: 'error' }]);
    expect(host.postNotice).not.toHaveBeenCalled();
  });

  it('reports a handed-off run once to its launcher: a success now, a failure after steering the owner to diagnose', async () => {
    const reports = {
      reportFromHost: vi.fn(async (): Promise<'accepted' | 'merged' | 'skipped'> => 'merged'),
      reportFromChild: vi.fn(async () => ({ duplicate: false })),
    };
    const steer = vi.fn(async () => undefined);
    const host = deps({
      sessionId: 'child',
      workspaceId: 'ws',
      childReports: () => reports as never,
      steer,
    });
    const lifecycle = createWorkflowSessionLifecycle(host);
    await lifecycle.observe([run({ runId: 'r1' })]);
    await lifecycle.observe([run({ runId: 'r1', stage: 'completed', outcome: 'success' })]);
    expect(reports.reportFromHost).toHaveBeenLastCalledWith(
      expect.objectContaining({
        key: 'workflow:po/release-1:r1',
        childSessionId: 'child',
        parentSessionId: 'parent',
        outcome: 'done',
        summary: 'Workflow "release" succeeded.',
      }),
    );
    expect(reports.reportFromHost.mock.lastCall).not.toContainEqual(expect.objectContaining({ awaitChild: true }));
    expect(steer).not.toHaveBeenCalled();

    await lifecycle.observe([run({ runId: 'r2' })]);
    await lifecycle.observe([run({ runId: 'r2', stage: 'error', failedJob: 'test', errorMessage: 'exit 1' })]);
    expect(reports.reportFromHost).toHaveBeenLastCalledWith(
      expect.objectContaining({
        outcome: 'failed',
        awaitChild: true,
        context: expect.objectContaining({ source: 'workflow', failedJob: 'test', error: 'exit 1' }),
      }),
    );
    expect(steer).toHaveBeenCalledWith(
      expect.stringContaining("to: 'parent'"),
      'workflow-diagnose:workflow:po/release-1:r2',
    );

    // No turn could start: the host closes the episode itself so the launcher still hears.
    steer.mockRejectedValueOnce(new Error('no admission'));
    await lifecycle.observe([run({ runId: 'r3' })]);
    await expect(lifecycle.observe([run({ runId: 'r3', stage: 'error' })])).rejects.toThrow('no admission');
    expect(reports.reportFromChild).toHaveBeenCalledWith(
      expect.objectContaining({
        childSessionId: 'child',
        expectedHostKey: 'workflow:po/release-1:r3',
        outcome: 'failed',
        fallback: { errorClass: 'faulted' },
      }),
    );

    // A person's stop is reported, never diagnosed.
    await lifecycle.observe([run({ runId: 'r4' })]);
    await lifecycle.observe([run({ runId: 'r4', stage: 'error', outcome: 'interrupted' })]);
    expect(reports.reportFromHost).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'interrupted' }));
    // A prior episode already reported, or another run owns the open diagnosis.
    for (const disposition of ['skipped', 'accepted'] as const) {
      reports.reportFromHost.mockResolvedValueOnce(disposition);
      await lifecycle.observe([run({ runId: disposition })]);
      await lifecycle.observe([run({ runId: disposition, stage: 'error' })]);
      expect(reports.reportFromHost).toHaveBeenLastCalledWith(
        expect.objectContaining({ key: 'workflow:po/release-1:' + disposition }),
      );
    }
    expect(steer).toHaveBeenCalledTimes(2);
  });
});

it('localizes human activity and notices while leaving the model brief and report unchanged', async () => {
  let locale = 'en';
  const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    translateMessage(
      {
        'zh-CN': {
          'workflow.activity.failed': '工作流失败 · {job}',
          'workflow.notice.failedTitle': '工作流失败',
          'workflow.notice.failedAtBody': '工作流“{name}”在作业“{job}”处失败：{cause}。可让我诊断或恢复它。',
        },
      },
      locale,
      key,
      fallback,
      vars,
    );
  const failed = run({ stage: 'error', failedJob: 'exact-job', errorMessage: 'Exact raw cause' });
  const brief = workflowSessionBrief([failed]);
  expect(workflowSessionActivity([failed], t)?.label).toBe('workflow failed · exact-job');
  locale = 'zh-CN';
  expect(workflowSessionActivity([failed], t)?.label).toBe('工作流失败 · exact-job');
  const effects = deps({ translate: t });
  const lifecycle = createWorkflowSessionLifecycle(effects);
  await lifecycle.observe([run()]);
  await lifecycle.observe([failed]);
  expect(effects.postNotice).toHaveBeenCalledWith(
    expect.objectContaining({
      title: '工作流失败',
      body: '工作流“release”在作业“exact-job”处失败：Exact raw cause。可让我诊断或恢复它。',
    }),
  );
  expect(workflowSessionBrief([failed])).toBe(brief);
  locale = 'en';
  expect(workflowSessionActivity([failed], t)?.label).toBe('workflow failed · exact-job');
});

describe('normalSessionWorkflowBrief', () => {
  const now = Date.parse('2026-06-02T12:00:00.000Z');

  it('returns empty string when no active, waiting, or recent failed runs exist', () => {
    expect(normalSessionWorkflowBrief([], now)).toBe('');
    expect(
      normalSessionWorkflowBrief(
        [
          run({ stage: 'completed', outcome: 'success', finishedAt: '2026-06-02T11:00:00.000Z' }),
          run({ runKey: 'old-fail', stage: 'error', finishedAt: '2026-05-30T10:00:00.000Z' }),
        ],
        now,
      ),
    ).toBe('');
  });

  it('renders normal-session wording without launcher intercom instructions and caps at 5 with overflow', () => {
    const runs: WorkflowRunView[] = [
      run({ runKey: 'r1', stage: 'running', startedAt: '2026-06-02T11:50:00.000Z' }),
      run({ runKey: 'r2', stage: 'error', waiting: true, startedAt: '2026-06-02T11:40:00.000Z' }),
      run({ runKey: 'r3', stage: 'error', finishedAt: '2026-06-02T11:30:00.000Z', errorMessage: 'boom' }),
      run({ runKey: 'r4', stage: 'running', stale: true, startedAt: '2026-06-02T11:20:00.000Z' }),
      run({ runKey: 'r5', stage: 'running', startedAt: '2026-06-02T11:10:00.000Z' }),
      run({ runKey: 'r6', stage: 'running', startedAt: '2026-06-02T11:00:00.000Z' }),
      run({ runKey: 'done', stage: 'completed', outcome: 'success', finishedAt: '2026-06-02T11:55:00.000Z' }),
    ];
    const brief = normalSessionWorkflowBrief(runs, now);
    expect(brief).toContain('# Active workflow runs');
    expect(brief).not.toContain('# Workflow session');
    expect(brief).not.toContain('network.send');
    expect(brief).toContain('r1');
    expect(brief).toContain('r5');
    expect(brief).not.toContain('r6');
    expect(brief).not.toContain('done');
    expect(brief).toContain('1 more owned run(s); call workflow.listRuns()');
  });
});
