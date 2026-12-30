import { Value } from 'typebox/value';
import { describe, expect, it, vi } from 'vitest';

import {
  badgeCarriesExitCode,
  canLoadOlder,
  isFollowingLive,
  logViewLines,
  plainPunctuation,
  RECENT_FINISHED_PICKS,
  runnerBadge,
  runnerFolderLabel,
  runnerFolders,
  runnerApiErrorText,
  runnerPicks,
  tailLineNumbers,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/format';
import {
  consumePanelFocusFailed,
  dismissActivityFailures,
  dismissRunnerFailure,
  eligibleUndoIds,
  isRunnerActivityVisible,
  requestPanelFocusFailed,
  requestRunnerStop,
  restoreDismissedRunners,
  runnerActivityGroups,
  runnerActivityRuns,
  runnerActivitySource,
  runnerRunsChannel,
  runners,
  selectPanelRunner,
  undoActivityDismiss,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/runnersStore';
import { RunnerPayloadSchema } from '../src/schemas/apiContracts';
import { runnerApiErrorCode } from '../src/types/webRunnerLog';
import type { RunnerRunView } from '../src/types/webRunners';

const run = (id: string, state: 'running' | 'completed') => ({
  id,
  name: id,
  command: 'sleep 60',
  state,
  startedAt: new Date(0).toISOString(),
});
const session = (sessionId: string | null) => runners.select(runners.store.state, sessionId);

describe("the runners panel's picks", () => {
  const at = (seconds: number) => new Date(seconds * 1000).toISOString();
  const finished = (id: string, endedAt: number) =>
    ({
      ...run(id, 'completed'),
      exit: { reason: 'completed', code: 0, signal: null, finishedAt: at(endedAt) },
    }) as unknown as RunnerRunView;
  const live = (id: string, startedAt: number) =>
    ({ ...run(id, 'running'), startedAt: at(startedAt) }) as unknown as RunnerRunView;
  const done = Array.from({ length: RECENT_FINISHED_PICKS + 3 }, (_, index) => finished(`f${index}`, index));
  const runs = [...done, live('old', 1), live('new', 2)];

  it('puts live runs first and only the latest finished, selecting the newest live one', () => {
    const { picks, selected, folded } = runnerPicks(runs, undefined, false);

    expect(picks.map((pick) => pick.id).slice(0, 4)).toEqual(['new', 'old', 'f8', 'f7']);
    expect(picks).toHaveLength(2 + RECENT_FINISHED_PICKS);
    expect(folded).toBe(3);
    expect(selected?.id).toBe('new');
  });

  it('keeps a selected old run in view and unfolds the rest on request', () => {
    expect(runnerPicks(runs, 'f0', false).picks.map((pick) => pick.id)).toContain('f0');
    expect(runnerPicks(runs, 'f0', false).folded).toBe(2);
    expect(runnerPicks(runs, undefined, true).picks).toHaveLength(runs.length);
  });
});
describe('the folder a runner runs in', () => {
  const home = '/w/po';

  it('names the session directory, folders inside it, and anything else as written', () => {
    expect(runnerFolderLabel('', home)).toBe('po');
    expect(runnerFolderLabel('', undefined)).toBe('session directory');
    expect(runnerFolderLabel('/w/po/packages/web', home)).toBe('packages/web');
    expect(runnerFolderLabel('/w/pond', home)).toBe('/w/pond');
  });

  it('turns iOS smart punctuation back into what a shell reads', () => {
    expect(plainPunctuation('echo ‘hi’ “there” \u2014port 3000')).toBe('echo \'hi\' "there" --port 3000');
  });

  it('offers each folder in use once, past the session directory', () => {
    expect(runnerFolders(['/w/po', '/w/po/docs', '/w/po/docs'], 'pkgs', home)).toEqual(['/w/po/docs', 'pkgs']);
  });
});
describe('the runners web store channel', () => {
  it('keeps each session runner set separately and drops one with its session', () => {
    runners.reset();
    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [run('a', 'running')] })!);
    runnerRunsChannel.apply('s2', runnerRunsChannel.parse({ runs: [] })!);
    expect(session('s1').runs).toHaveLength(1);
    expect(session('s2').runs).toEqual([]);
    expect(session(null).runs).toEqual([]);

    runnerRunsChannel.drop('s1');
    expect(runners.store.state.s1).toBeUndefined();
    // Malformed payloads are rejected at the parse gate.
    expect(runnerRunsChannel.parse('junk')).toBeNull();
    expect(runnerRunsChannel.parse({ runs: 'no' })).toBeNull();
    runners.reset();
  });

  it('notifies subscribers when a runner outlives three seconds without another channel frame', () => {
    runners.reset();
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const listener = vi.fn();
    const unsubscribe = runnerActivitySource.subscribe(listener);
    try {
      const record = { ...run('a', 'running'), startedAt: new Date().toISOString() };
      runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [record] })!);
      expect(runnerActivitySource.isActive('s1')).toBe(false);
      vi.advanceTimersByTime(3_000);
      expect(runnerActivitySource.isActive('s1')).toBe(false);
      listener.mockClear();
      vi.advanceTimersByTime(1_000);
      expect(listener).toHaveBeenCalled();
      expect(runnerActivitySource.isActive('s1')).toBe(true);
      runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [{ ...record, state: 'completed' }] })!);
      expect(runnerActivitySource.isActive('s1')).toBe(false);
      unsubscribe();
      listener.mockClear();
      vi.advanceTimersByTime(1_000);
      expect(listener).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      vi.useRealTimers();
      runners.reset();
    }
  });

  it('stays timer-free while idle and after reveal, cancelling deadlines on pushed exit', () => {
    runners.reset();
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const listener = vi.fn();
    const unsubscribe = runnerActivitySource.subscribe(listener);
    try {
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(60_000);
      expect(listener).not.toHaveBeenCalled();
      const record = { ...run('a', 'running'), startedAt: new Date().toISOString() };
      runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [record] })!);
      expect(listener).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(1);
      listener.mockClear();
      vi.advanceTimersByTime(3_000);
      expect(listener).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(listener).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      listener.mockClear();
      vi.advanceTimersByTime(60_000);
      expect(listener).not.toHaveBeenCalled();
      runnerRunsChannel.apply(
        's2',
        runnerRunsChannel.parse({ runs: [{ ...record, startedAt: new Date().toISOString() }] })!,
      );
      expect(vi.getTimerCount()).toBe(1);
      runnerRunsChannel.apply('s2', runnerRunsChannel.parse({ runs: [] })!);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      unsubscribe();
      vi.useRealTimers();
      runners.reset();
    }
  });

  it('reports running channel records through the activity source', () => {
    runners.reset();
    expect(runnerActivitySource.isActive('s1')).toBe(false);

    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [run('a', 'running')] })!);
    expect(runnerActivitySource.isActive('s1')).toBe(true);
    expect(runnerActivitySource.isActive('s2')).toBe(false);

    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [run('a', 'completed')] })!);
    expect(runnerActivitySource.isActive('s1')).toBe(false);
    runners.reset();
  });

  it('sends the stop verb to the session and forgets the request once the runner exits', () => {
    runners.reset();
    const send = vi.fn();
    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [run('a', 'running')] })!);

    requestRunnerStop(send, 's1', 'a');
    expect(send).toHaveBeenCalledWith('s1', { type: 'prompt', message: '/runners stop a' });
    expect(session('s1').stopRequested).toEqual(['a']);
    // Still pending while the hub keeps reporting it running.
    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [run('a', 'running')] })!);
    expect(session('s1').stopRequested).toEqual(['a']);
    // Spent once the record reports an exit.
    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [run('a', 'completed')] })!);
    expect(session('s1').stopRequested).toEqual([]);
    runners.reset();
  });

  it('releases a Stop only for a new stop failure, so a republished old one never undoes a retry', () => {
    runners.reset();
    const send = vi.fn();
    const failure = { id: 'f1', runId: 'a', message: 'Could not stop runner a.' };
    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [run('a', 'running')] })!);
    requestRunnerStop(send, 's1', 'a');

    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [run('a', 'running')], stopFailure: failure })!);
    expect(session('s1').stopFailure).toEqual(failure);
    expect(session('s1').stopRequested).toEqual([]);

    // The retry stays pending while the same failure is republished.
    requestRunnerStop(send, 's1', 'a');
    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [run('a', 'running')], stopFailure: failure })!);
    expect(session('s1').stopRequested).toEqual(['a']);

    // A second failure releases it again.
    runnerRunsChannel.apply(
      's1',
      runnerRunsChannel.parse({ runs: [run('a', 'running')], stopFailure: { ...failure, id: 'f2' } })!,
    );
    expect(session('s1').stopRequested).toEqual([]);
    runners.reset();
  });

  it('drops a malformed stop failure instead of trusting it', () => {
    expect(runnerRunsChannel.parse({ runs: [], stopFailure: { id: 'f1', message: 'x' } })).toEqual({ runs: [] });
  });
});

describe('the lines a log view shows', () => {
  it('does not count the newline a log file ends with as a line', () => {
    // LogReader hands back the file's trailing newline, so a naive split would
    // report one blank line more than the file has and the count under the
    // search bar would disagree with the server's own totalLines.
    expect(logViewLines('one\ntwo\nthree\n', [], 100).lines).toEqual(['one', 'two', 'three']);
  });

  it('keeps a blank line that is genuinely inside the log', () => {
    expect(logViewLines('one\n\nthree\n', [], 100).lines).toEqual(['one', '', 'three']);
  });

  it('shows nothing for an empty log rather than one blank line', () => {
    expect(logViewLines('', [], 100).lines).toEqual([]);
  });

  it('appends what the follow stream delivered, after the slice', () => {
    expect(logViewLines('one\ntwo\n', ['three'], 100).lines).toEqual(['one', 'two', 'three']);
  });

  it('keeps only the newest lines, so a long follow cannot grow without bound', () => {
    expect(logViewLines('one\ntwo\nthree\n', ['four'], 2).lines).toEqual(['three', 'four']);
  });

  it('reports how many older lines the bound left out', () => {
    expect(logViewLines('one\ntwo\nthree\n', ['four'], 2).hidden).toBe(2);
  });

  it('drops the fragment a mid-line read left, because the stream resends it whole', () => {
    // The slice ended inside 'thr'; following from completeBytes means the
    // stream delivers 'three' complete, so keeping the fragment would render
    // the one line twice, split in two.
    expect(logViewLines('one\ntwo\nthr', [], 100, { dropPartialTail: true }).lines).toEqual(['one', 'two']);
  });

  it('keeps a newline-less last line when it is not following', () => {
    // A finished run whose final line never got a newline still wrote it.
    expect(logViewLines('one\ntwo\nthr', [], 100).lines).toEqual(['one', 'two', 'thr']);
  });
});

describe('the numbers beside a tail', () => {
  it('counts back from the last line, so the newest line carries the total', () => {
    expect(tailLineNumbers(120, 3)).toEqual([118, 119, 120]);
  });

  it('never numbers a line below one, however short the file', () => {
    expect(tailLineNumbers(2, 5)).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('whether a log view is following', () => {
  it('follows a running log the reader asked to follow', () => {
    expect(isFollowingLive(true, false, true)).toBe(true);
  });

  it('stops following once the runner exits, so a finished run never claims to tail', () => {
    expect(isFollowingLive(true, false, false)).toBe(false);
  });

  it('pauses while a query is set, because a filtered view is a snapshot', () => {
    expect(isFollowingLive(true, true, true)).toBe(false);
  });

  it('does not follow when the reader turned it off', () => {
    expect(isFollowingLive(false, false, true)).toBe(false);
  });
});

describe('canLoadOlder', () => {
  const full = { lineCount: 200, totalLines: 900 };
  it('offers older lines only when the tail filled its request and more exist', () => {
    expect(canLoadOlder(full, 200, false, 5000)).toBe(true);
    expect(canLoadOlder({ lineCount: 120, totalLines: 900 }, 200, false, 5000)).toBe(false);
    // Byte-capped: fewer lines came back than asked for, so asking for more would dead-end.
    expect(canLoadOlder({ lineCount: 90, totalLines: 1284 }, 200, false, 5000)).toBe(false);
    expect(canLoadOlder({ lineCount: 200, totalLines: 200 }, 200, false, 5000)).toBe(false);
  });
  it('never offers them while searching, before a read, or at the server cap', () => {
    expect(canLoadOlder(full, 200, true, 5000)).toBe(false);
    expect(canLoadOlder(undefined, 200, false, 5000)).toBe(false);
    expect(canLoadOlder({ lineCount: 5000, totalLines: 9000 }, 5000, false, 5000)).toBe(false);
  });
});

describe('a runner route refusal', () => {
  it('reads only a known code and words it by that code, keeping the sentence otherwise', () => {
    expect(runnerApiErrorCode({ error: 'gone', code: 'not_found' })).toBe('not_found');
    expect(runnerApiErrorCode({ error: 'x', code: 'made_up' })).toBeUndefined();
    expect(runnerApiErrorCode('not_found')).toBeUndefined();
    const t = (key: string, fallback: string) => `${key}|${fallback}`;
    expect(runnerApiErrorText('unavailable', 'down', t)).toContain('runner.error.unavailable');
    expect(runnerApiErrorText('not_found', 'gone', t)).toBe(
      'runner.error.notFound|This runner is no longer in this session.',
    );
    expect(runnerApiErrorText('not_attachable', 'no tty', t)).toContain('runner.error.notAttachable');
    expect(runnerApiErrorText('bad_offset', 'bad', t)).toContain('runner.error.badOffset');
    expect(runnerApiErrorText('no_output', 'empty', t)).toContain('runner.error.noOutput');
    expect(runnerApiErrorText('bad_input', 'empty', t)).toContain('runner.error.badInput');
    expect(runnerApiErrorText('input_too_large', 'big', t)).toContain('runner.error.inputTooLarge');
    expect(runnerApiErrorText('input_rejected', 'nope', t)).toContain('runner.error.inputRejected');
    expect(runnerApiErrorText(undefined, 'older hub sentence', t)).toBe('older hub sentence');
  });
});

describe('which runners the activity card lists', () => {
  const finished = (reason: string, code: number | null, finishedAt: number) =>
    ({
      ...run('r', 'completed'),
      exit: { reason, code, signal: null, finishedAt: new Date(finishedAt).toISOString() },
    }) as unknown as RunnerRunView;

  it('keeps a failure for ten minutes and drops a clean or stopped finish at once', () => {
    const now = 1_000_000;
    expect(isRunnerActivityVisible(finished('failed', 1, now - 60_000), now)).toBe(true);
    expect(isRunnerActivityVisible(finished('completed', 2, now - 599_000), now)).toBe(true);
    expect(isRunnerActivityVisible(finished('failed', 1, now - 600_000), now)).toBe(false);
    expect(isRunnerActivityVisible(finished('completed', 0, now - 1_000), now)).toBe(false);
    expect(isRunnerActivityVisible(finished('stopped', null, now - 1_000), now)).toBe(false);
  });

  it('shows a recent failure without marking the group busy', () => {
    runnerRunsChannel.apply(
      'failed-session',
      runnerRunsChannel.parse({ runs: [finished('failed', 1, Date.now() - 1_000)] })!,
    );
    expect(session('failed-session').runs.some((entry) => isRunnerActivityVisible(entry))).toBe(true);
    expect(runnerActivitySource.isActive('failed-session')).toBe(false);
    runners.reset();
  });

  it('hides a dismissed failure until its run leaves the feed, keeping the record', () => {
    const failure = finished('failed', 1, Date.now() - 1_000);
    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [failure] })!);
    dismissRunnerFailure('s1', 'r');
    expect(runnerActivityRuns(session('s1'))).toEqual([]);
    expect(session('s1').runs).toHaveLength(1);
    // A republished feed keeps it dismissed; one without the run forgets the id.
    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [failure] })!);
    expect(runnerActivityRuns(session('s1'))).toEqual([]);
    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [] })!);
    expect(session('s1').dismissed).toEqual([]);
    runners.reset();
  });
});

it('marks script-only sessions busy and only sends one pending stop for the same runner', () => {
  const id = 'script-only-with-stop';
  runnerRunsChannel.apply(id, runnerRunsChannel.parse({ runs: [], scriptsActive: true, scriptsPresent: true })!);
  expect(runnerActivitySource.isActive(id)).toBe(true);
  expect(session(id).scriptsPresent).toBe(true);
  expect(runnerActivitySource.isActive(null)).toBe(false);
  // reporting-only keeps scriptsPresent without marking the group busy
  runnerRunsChannel.apply(id, runnerRunsChannel.parse({ runs: [], scriptsPresent: true })!);
  expect(runnerActivitySource.isActive(id)).toBe(false);
  expect(session(id).scriptsPresent).toBe(true);
  runnerRunsChannel.apply(id, { runs: [] });
  expect(runnerActivitySource.isActive(id)).toBe(false);
  expect(session(id).scriptsPresent).toBeUndefined();
  const send = vi.fn();
  requestRunnerStop(send, id, 'runner');
  requestRunnerStop(send, id, 'runner');
  expect(send).toHaveBeenCalledTimes(1);
});

describe('failure partitioning, badges, undo, panel state, schema, and leader binding', () => {
  const mkRun = (
    id: string,
    reason: NonNullable<RunnerRunView['exit']>['reason'],
    code: number | null,
    finishedAt: number,
  ): RunnerRunView =>
    ({
      id,
      name: id,
      pid: 100,
      command: `cmd ${id}`,
      cwd: '/repo',
      interactive: false,
      backend: 'native',
      state: 'completed',
      promoted: true,
      startedAt: new Date(finishedAt - 5_000).toISOString(),
      logPath: `/tmp/${id}.log`,
      exit: { reason, code, signal: null, finishedAt: new Date(finishedAt).toISOString() },
    }) as RunnerRunView;

  it('labels completed nonzero exits once and partitions failures vs finished cleanly', () => {
    const t = (_key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
      vars ? fallback.replace('{code}', String(vars.code)) : fallback;
    const nonzeroCompleted = mkRun('c1', 'completed', 2, 10_000);
    const failed = mkRun('f1', 'failed', 1, 9_000);
    const signaled = mkRun('s1', 'signaled', null, 8_000);
    const backendLost = mkRun('b1', 'backend_lost', null, 7_000);
    const stoppedNonzero = mkRun('st1', 'stopped', 143, 11_000);
    const cleanDone = mkRun('ok1', 'completed', 0, 6_000);

    expect(runnerBadge(nonzeroCompleted, t)).toEqual({ tone: 'error', label: 'exit 2' });
    expect(badgeCarriesExitCode(nonzeroCompleted)).toBe(true);
    expect(runnerBadge(failed, t)).toEqual({ tone: 'error', label: 'failed' });
    expect(badgeCarriesExitCode(failed)).toBe(false);
    expect(runnerBadge(signaled, t)).toEqual({ tone: 'error', label: 'signaled' });
    expect(runnerBadge(backendLost, t)).toEqual({ tone: 'error', label: 'backend lost' });
    expect(runnerBadge(stoppedNonzero, t)).toEqual({ tone: 'neutral', label: 'stopped' });
    expect(badgeCarriesExitCode(stoppedNonzero)).toBe(false);
    expect(runnerBadge(cleanDone, t)).toEqual({ tone: 'ok', label: 'done' });

    const picked = runnerPicks(
      [cleanDone, backendLost, signaled, failed, nonzeroCompleted, stoppedNonzero],
      undefined,
      false,
    );
    expect(picked.failed.map((r) => r.id)).toEqual(['c1', 'f1', 's1', 'b1']);
    expect(picked.finished.map((r) => r.id)).toEqual(['st1', 'ok1']);
    // Default selection picks newest non-running across failed + finished when no running run exists
    expect(picked.selected?.id).toBe('st1');
  });

  it('keeps Activity Undo separate from panel dismiss and restores only still-eligible failures', () => {
    runners.reset();
    vi.useFakeTimers();
    try {
      const base = 1_000_000;
      vi.setSystemTime(base);
      const oldFail = mkRun('old', 'failed', 1, base - 595_000);
      const freshFail = mkRun('fresh', 'completed', 2, base - 60_000);
      const panelFail = mkRun('panel', 'failed', 1, base - 10_000);
      runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [oldFail, freshFail, panelFail] })!);

      const listener = vi.fn();
      const unsub = runnerActivitySource.subscribe(listener);
      try {
        // Panel dismiss never populates Activity Undo.
        dismissRunnerFailure('s1', 'panel');
        expect(eligibleUndoIds(session('s1'), base)).toEqual([]);

        // Activity dismiss populates Undo for both ids.
        dismissActivityFailures('s1', ['old', 'fresh']);
        expect(eligibleUndoIds(session('s1'), base)).toEqual(['old', 'fresh']);
        expect(runnerActivityGroups(session('s1'), base).failed).toEqual([]);

        // Staggered expiry with zero incoming frames wakes subscribers and drops expired id from Undo.
        listener.mockClear();
        vi.advanceTimersByTime(5_001);
        expect(listener).toHaveBeenCalled();
        expect(eligibleUndoIds(session('s1'), Date.now())).toEqual(['fresh']);

        // Undo restores only still-eligible fresh failure; panel and expired failures stay dismissed.
        undoActivityDismiss('s1', Date.now());
        expect(eligibleUndoIds(session('s1'), Date.now())).toEqual([]);
        expect(runnerActivityGroups(session('s1'), Date.now()).failed.map((r) => r.id)).toEqual(['fresh']);
        expect(session('s1').dismissed).toEqual(['panel', 'old']);

        restoreDismissedRunners('s1');
        expect(session('s1').dismissed).toEqual([]);
      } finally {
        unsub();
      }
    } finally {
      vi.useRealTimers();
      runners.reset();
    }
  });

  it('preserves selectedRunId and one-shot panelFocusFailedNonce across feed refreshes', () => {
    runners.reset();
    const r1 = mkRun('r1', 'completed', 0, 10_000);
    const r2 = mkRun('r2', 'failed', 1, 11_000);
    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [r1, r2] })!);
    selectPanelRunner('s1', 'r1');
    requestPanelFocusFailed('s1');
    const nonce = session('s1').panelFocusFailedNonce;
    expect(nonce).toBe(1);

    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [r1, r2] })!);
    expect(session('s1').selectedRunId).toBe('r1');
    expect(session('s1').panelFocusFailedNonce).toBe(1);

    consumePanelFocusFailed('s1', 999);
    expect(session('s1').panelFocusFailedNonce).toBe(1);
    consumePanelFocusFailed('s1', nonce!);
    expect(session('s1').panelFocusFailedNonce).toBeUndefined();
    runners.reset();
  });

  it('accepts scriptsActive and scriptsPresent in RunnerPayloadSchema', () => {
    expect(Value.Check(RunnerPayloadSchema, { runs: [] })).toBe(true);
    expect(Value.Check(RunnerPayloadSchema, { runs: [], scriptsPresent: true })).toBe(true);
    expect(Value.Check(RunnerPayloadSchema, { runs: [], scriptsActive: true, scriptsPresent: true })).toBe(true);
    expect(Value.Check(RunnerPayloadSchema, { runs: [], scriptsPresent: false })).toBe(false);
  });
});

describe.each([
  ['web', () => import('../src/extensions/workspaces/sessions/(frontend)/_lib/runnersStore')],
  ['native', () => import('../src/extensions/workspaces/sessions/(frontend)/_lib/runnersStore.native')],
] as const)('%s runner queue', (_, load) => {
  const first = { id: 'z', name: 'Build', queuedAt: new Date(0).toISOString(), stageIndex: 0 };
  const second = { ...first, id: 'a', name: 'Deploy', stageIndex: 2 };
  const malformed = [
    null,
    {},
    { ...first, id: ' ' },
    { ...first, name: '' },
    { ...first, queuedAt: 'invalid' },
    { ...first, stageIndex: -1 },
    { ...first, stageIndex: 0.5 },
  ];

  it('keeps valid sequences in server order, without duplicates or process fields', async () => {
    const { runnerRunsChannel: channel } = await load();
    const runs = [run('live', 'running')];
    for (const queuedSequences of [first, malformed]) {
      expect(channel.parse({ runs, queuedSequences })).toEqual({ runs });
    }
    const queuedSequences = [...malformed, { ...first, pid: 42 }, second, { ...first, name: 'duplicate' }];
    expect(channel.parse({ runs, queuedSequences })).toEqual({ runs, queuedSequences: [first, second] });
  });

  it('activates immediately until cancellation or omission, independently of process startup and other sessions', async () => {
    const { runners, runnerRunsChannel: channel, runnerActivitySource: source, runnerActivityRuns } = await load();
    const current = () => runners.select(runners.store.state, 'q1');
    vi.useFakeTimers();
    try {
      channel.apply('q1', channel.parse({ runs: [], queuedSequences: malformed })!);
      expect(source.isActive('q1')).toBe(false);
      channel.apply('q2', { runs: [], queuedSequences: [second] });
      expect(source.isActive('q2')).toBe(true);
      expect(source.isActive('q1')).toBe(false);
      const runs = [{ ...run('new', 'running'), startedAt: new Date().toISOString() }];
      channel.apply('q1', channel.parse({ runs, queuedSequences: [first] })!);
      expect(source.isActive('q1')).toBe(true);
      expect(runnerActivityRuns(current())).toEqual([]);
      channel.apply('q1', channel.parse({ runs, queuedSequences: [] })!);
      expect(current().queuedSequences).toBeUndefined();
      vi.advanceTimersByTime(3000);
      expect(source.isActive('q1')).toBe(false);
      vi.advanceTimersByTime(1);
      expect(source.isActive('q1')).toBe(true);
      expect(runnerActivityRuns(current())).toEqual(runs);
      expect(source.isActive('q2')).toBe(true);
      channel.apply('q2', { runs: [] });
      expect(source.isActive('q2')).toBe(false);
      expect(source.isActive('q1')).toBe(true);
    } finally {
      runners.reset();
      vi.useRealTimers();
    }
  });
});
