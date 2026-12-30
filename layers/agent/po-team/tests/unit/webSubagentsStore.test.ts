import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { browserTransport } from '@agimon-ai/po-web-security/browser';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@agimon-ai/po-web-security/browser', () => ({
  browserTransport: { fetch: vi.fn() },
}));

beforeEach(() => {
  vi.resetAllMocks();
  bindSessionApiWorkspace(() => 'test-workspace');
});

const run = (runId: string, state: string) => ({ runId, agent: 'reviewer', state });

describe('subagents plugin channel', () => {
  it('appends older runs once without treating a missing live run as still active', async () => {
    const {
      subagentRunsChannel: feed,
      subagents,
      appendRuns,
    } = await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/subagentsStore');
    subagents.reset();
    feed.apply('s', feed.parse({ runs: [run('live', 'running')], next: 1 })!);
    appendRuns(
      's',
      {
        runs: [
          {
            ...run('old', 'done'),
            state: 'done',
            rawState: 'completed',
            task: 'old',
            cwd: '/',
            startedAt: 1,
            lastUpdate: 2,
            tail: [],
          },
        ],
      },
      1,
    );
    feed.apply('s', feed.parse({ runs: [run('new', 'done')], next: 1 })!);
    expect(subagents.select(subagents.store.state, 's').runs.map((row) => row.runId)).toEqual(['new', 'old']);
  });

  it('keeps each session fleet separately and drops one with its session', async () => {
    const { subagentRunsChannel, subagents } =
      await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/subagentsStore');
    const session = (sessionId: string) => subagents.select(subagents.store.state, sessionId);
    subagents.reset();
    // Before the hub's first report the fleet is unknown, not empty.
    expect(session('s2').loaded).toBe(false);
    subagentRunsChannel.apply('s1', subagentRunsChannel.parse({ runs: [run('r1', 'running')] })!);
    subagentRunsChannel.apply('s2', subagentRunsChannel.parse({ runs: [] })!);
    expect(session('s1').runs).toHaveLength(1);
    expect(session('s2').runs).toEqual([]);
    expect(session('s2').loaded).toBe(true);

    subagentRunsChannel.apply('s1', subagentRunsChannel.parse({ runs: [] })!);
    expect(session('s1').runs).toEqual([]);

    subagentRunsChannel.drop('s1');
    expect(subagents.store.state.s1).toBeUndefined();
    // Malformed payloads are rejected at the parse gate.
    expect(subagentRunsChannel.parse('junk')).toBeNull();
    expect(subagentRunsChannel.parse({ runs: 'no' })).toBeNull();
    subagents.reset();
  });

  it('keeps terminal outcomes in history but removes them from activity immediately', async () => {
    const { activityRuns, subagentRunsChannel, subagents, visibleRuns } =
      await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/subagentsStore');
    const session = () => subagents.select(subagents.store.state, 'activity');
    subagents.reset();
    const feed = (runs: unknown[]) => subagentRunsChannel.apply('activity', subagentRunsChannel.parse({ runs })!);

    feed([
      run('success', 'running'),
      run('failure', 'running'),
      run('cancelled', 'running'),
      run('queued', 'queued'),
      run('running', 'running'),
    ]);
    expect(activityRuns(session()).map((entry) => entry.runId)).toEqual([
      'success',
      'failure',
      'cancelled',
      'queued',
      'running',
    ]);

    feed([run('failure', 'failed')]);
    expect(activityRuns(session())).toEqual([]);
    expect(visibleRuns(session())).toHaveLength(1);
    feed([run('success', 'done'), run('failure', 'failed'), run('cancelled', 'stopped'), run('running', 'running')]);
    expect(activityRuns(session()).map((entry) => entry.runId)).toEqual(['running']);
    expect(visibleRuns(session()).map((entry) => entry.runId)).toEqual(['running', 'success', 'failure', 'cancelled']);
    subagents.reset();
  });

  it('lists live runs first, preserving feed order within each group without mutating the feed', async () => {
    const { subagentRunsChannel, subagents, visibleRuns } =
      await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/subagentsStore');
    subagents.reset();
    const runs = [
      run('done', 'done'),
      run('running', 'running'),
      run('failed', 'failed'),
      run('queued', 'queued'),
      run('stopped', 'stopped'),
      run('running-2', 'running'),
    ];
    subagentRunsChannel.apply('s1', subagentRunsChannel.parse({ runs })!);
    const session = subagents.select(subagents.store.state, 's1');
    expect(visibleRuns(session).map((entry) => entry.runId)).toEqual([
      'running',
      'queued',
      'running-2',
      'done',
      'failed',
      'stopped',
    ]);
    expect(session.runs.map((entry) => entry.runId)).toEqual([
      'done',
      'running',
      'failed',
      'queued',
      'stopped',
      'running-2',
    ]);
    subagents.reset();
  });

  it('hides a cleared run until the feed forgets it, and closes its drawer', async () => {
    const { subagentRunsChannel, subagents, visibleRuns, dismissRun, openRun } =
      await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/subagentsStore');
    const session = (sessionId: string | null) => subagents.select(subagents.store.state, sessionId);
    subagents.reset();
    const feed = (runs: unknown[]) => subagentRunsChannel.apply('s1', subagentRunsChannel.parse({ runs })!);
    feed([run('done-1', 'done'), run('live-1', 'running')]);
    openRun('s1', 'done-1');
    expect(session('s1').openRunId).toBe('done-1');

    dismissRun('s1', 'done-1');
    expect(visibleRuns(session('s1')).map((r) => r.runId)).toEqual(['live-1']);
    expect(session('s1').openRunId).toBeUndefined();
    // Still hidden while the hub keeps reporting it.
    feed([run('done-1', 'done'), run('live-1', 'running')]);
    expect(visibleRuns(session('s1')).map((r) => r.runId)).toEqual(['live-1']);
    // Once the retention window drops it from the feed, the dismissal is spent.
    // The visible list is a live-first projection, not the feed array itself.
    feed([run('live-1', 'running')]);
    expect(session('s1').dismissed).toEqual([]);
    expect(visibleRuns(session('s1'))).toEqual([run('live-1', 'running')]);
    feed([run('done-1', 'done'), run('live-1', 'running')]);
    expect(visibleRuns(session('s1')).map((r) => r.runId)).toEqual(['live-1', 'done-1']);
    expect(visibleRuns(session(null))).toEqual([]);
    subagents.reset();
  });

  it('asks the session host to stop and remembers it until the run settles', async () => {
    const { subagentRunsChannel, subagents, requestRunStop } =
      await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/subagentsStore');
    const session = (sessionId: string) => subagents.select(subagents.store.state, sessionId);
    subagents.reset();
    const feed = (runs: unknown[]) => subagentRunsChannel.apply('s1', subagentRunsChannel.parse({ runs })!);
    feed([run('r1', 'running')]);
    vi.mocked(browserTransport.fetch).mockResolvedValueOnce(Response.json({ requestId: 'req-stop' }));

    await requestRunStop('s1', 'r1');
    expect(browserTransport.fetch).toHaveBeenCalledWith(
      '/api/workspaces/test-workspace/sessions/s1/plugins/team/stop',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ runId: 'r1' }) }),
    );
    expect(session('s1').stopRequested).toEqual(['r1']);
    // The request stands while the run is still winding down...
    feed([run('r1', 'running')]);
    expect(session('s1').stopRequested).toEqual(['r1']);
    // ...and is spent once the run reports its own final state.
    feed([run('r1', 'stopped')]);
    expect(session('s1').stopRequested).toEqual([]);
    subagents.reset();
  });

  it('marks a stop at once and rolls it back when the session host refuses', async () => {
    const { subagentRunsChannel, subagents, requestRunStop } =
      await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/subagentsStore');
    const session = (sessionId: string) => subagents.select(subagents.store.state, sessionId);
    subagents.reset();
    subagentRunsChannel.apply('s1', subagentRunsChannel.parse({ runs: [run('r1', 'running')] })!);
    vi.mocked(browserTransport.fetch).mockResolvedValueOnce(Response.json({ code: 'run_not_active' }, { status: 409 }));

    const pending = requestRunStop('s1', 'r1');
    expect(session('s1').stopRequested).toEqual(['r1']);
    await expect(pending).rejects.toThrow('Stop was not submitted.');
    expect(session('s1').stopRequested).toEqual([]);
    subagents.reset();
  });

  it('steers and stops a live run by identity for another plugin, and refuses a finished one', async () => {
    const { subagentRunsChannel, subagents, subagentRunControlAction } =
      await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/subagentsStore');
    const { parseSubagentRunControlAction } = await import('../../src/types/webSubagents');
    subagents.reset();
    const feed = (state: string) =>
      subagentRunsChannel.apply(
        's1',
        subagentRunsChannel.parse({ runs: [{ ...run('r1', state), identity: 'nadia-reviewer-1' }] })!,
      );
    expect(parseSubagentRunControlAction(subagentRunControlAction)).toBe(subagentRunControlAction);
    expect(parseSubagentRunControlAction({ version: 1, steer: () => undefined })).toBeNull();
    feed('running');
    vi.mocked(browserTransport.fetch).mockResolvedValueOnce(Response.json({ state: 'delivered', message: 'Sent.' }));
    await expect(
      subagentRunControlAction.steer({ sessionId: 's1', identity: 'nadia-reviewer-1', message: 'use the API' }),
    ).resolves.toEqual({ state: 'delivered', message: 'Sent.' });
    expect(browserTransport.fetch).toHaveBeenCalledWith(
      '/api/workspaces/test-workspace/sessions/s1/plugins/team/steer',
      expect.objectContaining({ body: JSON.stringify({ runId: 'r1', message: 'use the API' }) }),
    );
    vi.mocked(browserTransport.fetch).mockResolvedValueOnce(Response.json({ requestId: 'req-stop' }));
    await expect(subagentRunControlAction.stop({ sessionId: 's1', identity: 'nadia-reviewer-1' })).resolves.toBe(true);
    feed('stopped');
    await expect(subagentRunControlAction.stop({ sessionId: 's1', identity: 'nadia-reviewer-1' })).resolves.toBe(false);
    await expect(
      subagentRunControlAction.steer({ sessionId: 's1', identity: 'nadia-reviewer-1', message: 'x' }),
    ).resolves.toBeUndefined();
    expect(browserTransport.fetch).toHaveBeenCalledTimes(2);
    subagents.reset();
  });

  it('tracks the exact launched runId until it arrives, or auto-opens immediately if already present', async () => {
    const { clearAutoOpen, expectLaunchRun, subagentRunsChannel, subagents } =
      await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/subagentsStore');
    const session = (sessionId: string) => subagents.select(subagents.store.state, sessionId);
    const fleet = (...runs: Array<[string, string]>) =>
      subagentRunsChannel.parse({ runs: runs.map(([runId, agent]) => ({ runId, agent, state: 'running' })) })!;
    subagents.reset();
    subagentRunsChannel.apply('s1', fleet(['r1', 'reviewer']));

    expectLaunchRun('s1', 'r3');
    expect(session('s1')).toMatchObject({ pendingLaunchRunId: 'r3', autoOpenRunId: undefined });

    // Other runs (even of the same agent) do not satisfy the pending launch.
    subagentRunsChannel.apply('s1', fleet(['r1', 'reviewer'], ['r2', 'reviewer']));
    expect(session('s1')).toMatchObject({ pendingLaunchRunId: 'r3', autoOpenRunId: undefined });

    subagentRunsChannel.apply('s1', fleet(['r1', 'reviewer'], ['r2', 'reviewer'], ['r3', 'reviewer']));
    expect(session('s1')).toMatchObject({ pendingLaunchRunId: undefined, autoOpenRunId: 'r3' });
    clearAutoOpen('s1');
    expect(session('s1').autoOpenRunId).toBeUndefined();

    // If the feed delivered the run before launchAgent resolved, expectLaunchRun opens it immediately.
    expectLaunchRun('s1', 'r2');
    expect(session('s1')).toMatchObject({ pendingLaunchRunId: undefined, autoOpenRunId: 'r2' });
    subagents.reset();
  });
});

it('keeps an uncertain stop across feed gaps, refusing replacement, ambiguous or offline targets', async () => {
  const {
    subagents,
    subagentRunsChannel: channel,
    exactRunControl: control,
    formatRunDisplay,
  } = await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/subagentsStore');
  subagents.reset();
  const sessionId = 's';
  const identity = 'tess';
  const feed = (ids: string[], state = 'running') =>
    channel.apply(sessionId, channel.parse({ runs: ids.map((id) => ({ ...run(id, state), identity })) })!);
  const select = () => subagents.select(subagents.store.state, sessionId);
  feed(['run-8f21a']);
  const saved = control.resolveTarget({ sessionId, identity })!;
  feed(['run-8f21a', 'run-8f21b']);
  expect(control.resolveTarget({ sessionId, identity })).toBeUndefined();
  expect(formatRunDisplay(select().runs[0]!, select().runs).shortId).toBe('#8f21a');
  feed(['run-8f21b']);
  expect((await control.stopWithOutcome({ ...saved, canInteract: () => true })).status).toBe('refused');
  feed([saved.runId]);
  expect((await control.steerWithOutcome({ ...saved, message: 'hi', canInteract: () => false })).status).toBe(
    'rejected',
  );
  expect(browserTransport.fetch).not.toHaveBeenCalled();
  vi.mocked(browserTransport.fetch).mockRejectedValueOnce(new Error('lost'));
  expect((await control.stopWithOutcome({ ...saved, canInteract: () => true })).status).toBe('uncertain');
  feed([]);
  feed([saved.runId]);
  expect(select().stopRequested).toContain(saved.runId);
  expect(select().uncertain).toContain(saved.runId);
  feed([saved.runId], 'stopped');
  expect(select().stopRequested).toEqual([]);
  expect(select().uncertain).toEqual([]);
});
