import { Schema as S } from 'effect';
import { describe, expect, it } from 'vitest';

import { canDeleteRun } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/workflowActivity';
import {
  ACTIVE_STATES,
  activeSteps,
  attentionFor,
  canRecover,
  dotToneForState,
  failedStepLocation,
  isLive,
  recoverPrompt,
  recoverTargetSession,
  RUN_FILTERS,
  runDotTone,
  runFilterOf,
  runHeaderSubtitle,
  runPriority,
  runSearchText,
  runState,
  runStatusTone,
  STATE_GLYPH,
  statusToneForState,
  waitingStepSessionId,
  workflowStateLabel,
  selectionNotices,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/workflowRunPresentation';
import { workflowToolsInputSchema } from '../../src/schemas/workflowPi';
import { WorkflowRecoverSchema } from '../../src/schemas/workflowTools';
import type { WorkflowProgressState, WorkflowRunView } from '../../src/types/webWorkflows';

const run = (overrides: Partial<WorkflowRunView> = {}): WorkflowRunView => ({
  runKey: 'release-1',
  workspace: 'po',
  displayName: 'Release',
  workflowPath: '.po/workflows/release.yaml',
  stage: 'running',
  startedAt: '2026-10-25T12:00:00.000Z',
  jobs: [],
  ...overrides,
});

describe('shared workflow run presentation', () => {
  it('names each substituted model choice once and leaves plain defaults to the assistant', () => {
    const english = (_key: string, text: string) => text;
    const fallback = { code: 'WORKFLOW_CHOICE_FALLBACK', resolution: 'default' } as const;
    const selectionWarnings = [
      { ...fallback, location: 'launch.choice' },
      { ...fallback, location: 'step.choice' },
      { code: 'WORKFLOW_IMPLICIT_PRESET', resolution: 'implicit-preset' } as const,
    ];
    expect(selectionNotices(run({ selectionWarnings }), english)).toEqual([
      'A model choice was not found. The default choice is used instead.',
    ]);
    expect(selectionNotices(run(), english)).toEqual([]);
  });

  it('allows interactive launcher cleanup only for settled successes and failures with a live owner', () => {
    const failed = run({
      stage: 'error',
      outcome: 'failed',
      ownerSessionId: 'owner',
      launcherSessionId: 'launcher',
      ownerLive: true,
    });
    expect(canDeleteRun(failed, 'launcher', true)).toBe(true);
    expect(canDeleteRun(run({ ...failed, stage: 'completed', outcome: 'success' }), 'launcher', true)).toBe(true);
    expect(canDeleteRun(run({ ...failed, waiting: true }), 'launcher', true)).toBe(true);
    expect(canDeleteRun(run({ ...failed, stage: 'running' }), 'launcher', true)).toBe(true);
    expect(canDeleteRun(failed, 'other', true)).toBe(false);
    expect(canDeleteRun(failed, 'launcher', false)).toBe(false);
  });
  it('keeps error before stale before paused attention, including fallback explanations', () => {
    const paused = run({ executionState: 'paused' });
    const stale = { ...paused, stale: true, staleReason: 'Process disappeared' };
    const failed = { ...stale, stage: 'error' as const, failedJob: 'test', errorMessage: 'Specs failed' };
    expect(attentionFor(failed)).toEqual({
      kind: 'error',
      text: "job 'test' failed: Po couldn’t finish this workflow run.",
    });
    expect(attentionFor(stale)).toEqual({ kind: 'stale', text: 'Process disappeared' });
    expect(attentionFor(paused)).toEqual({
      kind: 'paused',
      text: 'the run is paused and will not move until it is resumed',
    });
    expect(attentionFor(run({ executionState: 'pause_requested' }))).toEqual(attentionFor(paused));
    expect(attentionFor(run({ stage: 'error' }))).toEqual({
      kind: 'error',
      text: 'Po couldn’t finish this workflow run.',
    });
    expect(attentionFor(run({ stale: true }))).toEqual({
      kind: 'stale',
      text: 'the process that ran this workflow is gone',
    });
    expect(attentionFor(run())).toBeUndefined();
    expect(attentionFor(run({ stage: 'completed', outcome: 'success' }))).toBeUndefined();
  });

  it.each([
    [{ stage: 'error', executionState: 'paused' }, 'failed', 'failed'],
    [{ executionState: 'pause_requested' }, 'pause_requested', 'paused'],
    [{ executionState: 'paused' }, 'paused', 'paused'],
    [{ executionState: 'resume_requested' }, 'resume_requested', 'running'],
    [{ stopping: true }, 'stopping', 'running'],
    [{ stage: 'error', outcome: 'interrupted', stoppedByUser: true }, 'stopped', 'failed'],
    [{}, 'running', 'running'],
    [{ stage: 'completed', outcome: 'success' }, 'success', 'done'],
    [{ stage: 'completed', outcome: 'interrupted' }, 'interrupted', 'done'],
    [{ stage: 'completed', outcome: 'failed' }, 'failed', 'failed'],
    [{ stage: 'completed' }, 'completed', 'done'],
  ] as const)('derives run label and picker filter from %o', (overrides, state, filter) => {
    const value = run(overrides);
    expect(runState(value)).toBe(state);
    expect(runFilterOf(value)).toBe(filter);
  });

  it('selects active steps across jobs in order, retaining the original step data', () => {
    const states: WorkflowProgressState[] = [
      'pending',
      'running',
      'completed',
      'skipped',
      'failed',
      'pause_requested',
      'paused',
      'resumed',
    ];
    const value = run({
      jobs: [
        { name: 'build', phase: 'job', status: 'running', steps: states.map((status) => ({ name: status, status })) },
        {
          name: 'test',
          phase: 'job',
          status: 'running',
          steps: [{ name: 'specs', status: 'running', group: 'checks' }],
        },
      ],
    });
    expect([...ACTIVE_STATES]).toEqual(['running', 'resumed', 'pause_requested', 'paused']);
    expect(activeSteps(value).map(({ job, step }) => `${job}/${step.name}`)).toEqual([
      'build/running',
      'build/pause_requested',
      'build/paused',
      'build/resumed',
      'test/specs',
    ]);
    expect(activeSteps(value).at(-1)?.step).toBe(value.jobs[1]?.steps[0]);
    expect(activeSteps(run())).toEqual([]);
    expect(states.map((status) => STATE_GLYPH[status])).toEqual(['○', '●', '✓', '↷', '✕', '!', '!', '●']);
  });

  it('keeps attention-first picker ordering and searches all displayed run metadata', () => {
    const running = run();
    const finished = run({ stage: 'completed', outcome: 'success' });
    const paused = run({ executionState: 'paused' });
    const stale = run({ stale: true });
    const failed = run({ stage: 'error' });
    expect([finished, running, paused, stale, failed].sort((a, b) => runPriority(a) - runPriority(b))).toEqual([
      paused,
      stale,
      failed,
      running,
      finished,
    ]);
    expect(RUN_FILTERS).toEqual(['all', 'waiting', 'running', 'paused', 'failed', 'done']);
    const text = runSearchText(
      run({
        workflowName: 'Ship App',
        executionState: 'paused',
        position: { job: 'Build', step: 'Review Plan' },
      }),
    );
    for (const term of ['release', 'ship app', 'running', 'paused', 'build', 'review plan'])
      expect(text).toContain(term);
    expect(runSearchText(finished)).toContain('success');
    expect(runSearchText(run())).not.toContain('undefined');
  });

  it('offers recovery only for error-stage or stale running runs, emits valid code-mode and tool payloads, and refuses dead or missing owners', () => {
    expect(canRecover(run())).toBe(false);
    expect(canRecover(run({ stage: 'completed', outcome: 'success' }))).toBe(false);
    expect(canRecover(run({ stage: 'completed', outcome: 'interrupted' }))).toBe(false);
    expect(canRecover(run({ stage: 'error' }))).toBe(true);
    expect(canRecover(run({ stage: 'running', stale: true }))).toBe(true);
    const prompt = recoverPrompt(run({ routeKey: 'owner:release-1', runId: 'gen-42', stage: 'error' }));
    expect(prompt).not.toContain('owner:');
    expect(prompt).not.toContain('workflow_run ');
    const codemodeMatch = prompt.match(/workflow\.recover\((\{[^)]+\})\)/);
    expect(codemodeMatch).not.toBeNull();
    expect(S.decodeUnknownSync(WorkflowRecoverSchema)(JSON.parse(codemodeMatch![1]!))).toEqual({
      runKey: 'release-1',
      workspace: 'po',
      expectedRunId: 'gen-42',
    });
    const toolMatch = prompt.match(/workflow_tools (\{[^)]+\})/);
    expect(toolMatch).not.toBeNull();
    expect(S.decodeUnknownSync(workflowToolsInputSchema)(JSON.parse(toolMatch![1]!))).toEqual({
      action: 'recover',
      runKey: 'release-1',
      workspace: 'po',
      expectedRunId: 'gen-42',
    });
    expect(recoverTargetSession(run({ ownerSessionId: 'wf-owner', ownerLive: true }))).toBe('wf-owner');
    expect(recoverTargetSession(run({ ownerSessionId: 'wf-owner', ownerLive: false }))).toBeUndefined();
    expect(recoverTargetSession(run({ ownerSessionId: undefined, ownerLive: false }))).toBeUndefined();
  });

  it('presents a run parked on approval as a gentle ask that resumes by itself, not a failure', () => {
    const parked = run({
      stage: 'error',
      outcome: 'interrupted',
      waiting: true,
      failedJob: 'deploy',
      errorMessage: 'Waiting for the person\'s approval at "Gate".',
      jobs: [{ name: 'deploy', phase: 'job', status: 'running', steps: [{ name: 'Gate', status: 'running' }] }],
    });
    expect(attentionFor(parked)).toEqual({ kind: 'waiting', text: 'step "Gate" is waiting for your approval' });
    expect(attentionFor({ ...parked, jobs: [] })).toEqual({
      kind: 'waiting',
      text: 'the run is waiting for your approval',
    });
    expect(runState(parked)).toBe('waiting');
    expect(runFilterOf(parked)).toBe('waiting');
    expect(canRecover(parked)).toBe(false);
    expect(runPriority(parked)).toBe(0);
  });

  it('unifies semantic status and dot tones with paused distinct from running and waiting', () => {
    expect(statusToneForState('running')).toBe('running');
    expect(statusToneForState('paused')).toBe('info');
    expect(statusToneForState('waiting')).toBe('accent');
    expect(statusToneForState('failed')).toBe('error');
    expect(statusToneForState('success')).toBe('ok');
    expect(dotToneForState('running')).toBe('yellow');
    expect(dotToneForState('paused')).toBe('blue');
    expect(dotToneForState('waiting')).toBe('magenta');
    expect(dotToneForState('failed')).toBe('red');
    expect(dotToneForState('completed')).toBe('green');
    expect(dotToneForState('skipped')).toBe('muted');
    expect(runStatusTone(run({ executionState: 'paused' }))).toBe('info');
    expect(runDotTone(run({ executionState: 'paused' }))).toBe('blue');
    expect(runStatusTone(run())).toBe('running');
    expect(runDotTone(run())).toBe('yellow');
  });

  it('formats human-readable run header subtitles instead of raw workflow paths', () => {
    expect(runHeaderSubtitle(run({ position: { job: 'build', step: 'test' } }))).toBe('build › test');
    expect(runHeaderSubtitle(run({ stage: 'running' }))).toBe('Starting');
    expect(runHeaderSubtitle(run({ stage: 'completed', workflowName: 'Ship App' }))).toBe('Ship App');
    expect(runHeaderSubtitle(run({ stage: 'completed', workflowPath: '.po/workflows/release.yaml' }))).toBe('release');
    expect(
      runHeaderSubtitle(
        run({
          stage: 'error',
          jobs: [{ name: 'test', phase: 'job', status: 'failed', steps: [{ name: 'unit', status: 'failed' }] }],
        }),
      ),
    ).toBe('Failed at test › unit');
  });

  it('treats waiting runs as live, resolves waiting step sessions, and locates failed steps', () => {
    expect(isLive(run({ stage: 'running' }))).toBe(true);
    expect(isLive(run({ stage: 'error', waiting: true }))).toBe(true);
    expect(isLive(run({ stage: 'running', stale: true }))).toBe(false);
    expect(isLive(run({ stage: 'error' }))).toBe(false);
    expect(isLive(run({ stage: 'completed', outcome: 'success' }))).toBe(false);

    const waitingWithSession = run({
      stage: 'error',
      waiting: true,
      jobs: [
        {
          name: 'deploy',
          phase: 'job',
          status: 'running',
          steps: [{ name: 'Gate', status: 'running', ref: { kind: 'session', id: 'step-sess-1' } }],
        },
      ],
    });
    expect(waitingStepSessionId(waitingWithSession)).toBe('step-sess-1');
    expect(waitingStepSessionId({ ...waitingWithSession, waiting: undefined })).toBeUndefined();
    expect(
      waitingStepSessionId(
        run({
          stage: 'error',
          waiting: true,
          position: { job: 'deploy', step: 'Gate' },
          jobs: [
            {
              name: 'deploy',
              phase: 'job',
              status: 'failed',
              steps: [{ name: 'Gate', status: 'failed', ref: { kind: 'session', id: 'pos-sess-2' } }],
            },
          ],
        }),
      ),
    ).toBe('pos-sess-2');
    expect(
      waitingStepSessionId(
        run({
          stage: 'error',
          waiting: true,
          jobs: [
            {
              name: 'deploy',
              phase: 'job',
              status: 'running',
              steps: [{ name: 'Gate', status: 'running', ref: { kind: 'pane', id: 'pane-1' } }],
            },
          ],
        }),
      ),
    ).toBeUndefined();

    expect(
      failedStepLocation(
        run({
          stage: 'error',
          jobs: [
            { name: 'build', phase: 'job', status: 'completed', steps: [{ name: 'compile', status: 'completed' }] },
            { name: 'test', phase: 'job', status: 'failed', steps: [{ name: 'unit', status: 'failed' }] },
          ],
        }),
      ),
    ).toEqual({ job: 'test', step: 'unit' });
    expect(failedStepLocation(run())).toBeUndefined();
  });
});

describe('localized runtime presentation', () => {
  const translated = (key: string, english: string, vars?: Readonly<Record<string, string | number>>) =>
    `zh:${key}:${english.replace(/\{(\w+)\}/g, (match, name: string) => String(vars?.[name] ?? match))}`;

  it('translates known states while preserving raw state and unknown values', () => {
    const value = run({ executionState: 'paused' });
    expect(workflowStateLabel(translated, runState(value))).toBe('zh:workflow.ui.state.paused:Paused');
    expect(runState(value)).toBe('paused');
    expect(workflowStateLabel(translated, 'future-state')).toBe('future-state');
    for (const state of Object.keys(STATE_GLYPH)) {
      expect(workflowStateLabel(translated, state)).toContain(`zh:workflow.ui.state.${state}:`);
    }
  });

  it('translates attention wrappers, interpolates names, and hides raw failure reasons', () => {
    expect(attentionFor(run({ waiting: true, position: { job: 'build', step: 'check' } }), translated)?.text).toBe(
      'zh:workflow.ui.attention.stepWaiting:step "check" is waiting for your approval',
    );
    expect(
      attentionFor(run({ stage: 'error', failedJob: 'build', errorMessage: 'Server reason' }), translated)?.text,
    ).toBe(
      "zh:workflow.ui.attention.jobFailed:job 'build' failed: zh:workflow.ui.workflowRunProblem:Po couldn’t finish this workflow run.",
    );
    expect(attentionFor(run({ stale: true, staleReason: 'Server reason' }), translated)?.text).toBe('Server reason');
    expect(recoverPrompt(run())).toContain('Recover the workflow run');
  });
});
