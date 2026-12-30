import { describe, expect, it } from 'vitest';

import {
  abbreviateCwd,
  runningCount,
  sessionIsRunning,
  sessionStatusClock,
  sessionStatusLine,
  type StatusLineInput,
} from '../../src/web/lib/sessionSummary';

const NOW = Date.parse('2026-08-24T10:12:00.000Z');

function input(overrides: Partial<StatusLineInput> = {}): StatusLineInput {
  return {
    attach: 'attached',
    phase: 'idle',
    phaseSince: '2026-08-24T10:00:00.000Z',
    awaitingInput: false,
    everPrompted: true,
    ...overrides,
  };
}

describe('sessionStatusLine', () => {
  it('lets a refusal outrank everything', () => {
    expect(sessionStatusLine(input({ attach: 'refused', phase: 'turn', awaitingInput: true }), NOW)).toBe(
      'another cockpit holds this session',
    );
  });

  it('lets a pending question outrank a running phase', () => {
    expect(sessionStatusLine(input({ phase: 'turn', awaitingInput: true }), NOW)).toBe('waiting for your input');
  });

  it('reports a running phase with its age', () => {
    expect(sessionStatusLine(input({ phase: 'turn' }), NOW)).toBe('running · 12m');
    expect(sessionStatusLine(input({ phase: 'compaction' }), NOW)).toBe('running · 12m');
  });

  it('uses neutral idle copy when prior work is not established', () => {
    expect(sessionStatusLine(input({ everPrompted: false }), NOW)).toBe('ready when you are');
  });

  it('keeps neutral history copy below stronger status facts', () => {
    const unknown = { everPrompted: false };
    expect(sessionStatusLine(input(unknown), NOW)).toBe('ready when you are');
    expect(sessionStatusLine(input({ ...unknown, lastSettledAt: '2026-08-24T10:05:00.000Z' }), NOW)).toBe('done');
    expect(sessionStatusLine(input({ ...unknown, attach: 'refused' }), NOW)).toBe('another cockpit holds this session');
    expect(sessionStatusLine(input({ ...unknown, awaitingInput: true }), NOW)).toBe('waiting for your input');
    expect(sessionStatusLine(input({ ...unknown, pendingApprovals: 1 }), NOW)).toBe('waiting for approval · 1');
    expect(sessionStatusLine(input({ ...unknown, dormant: true }), NOW)).toBe('idle');
    expect(sessionStatusLine(input({ ...unknown, phase: 'turn' }), NOW)).toBe('running · 12m');
    expect(sessionStatusLine(input({ ...unknown, backgroundWorkActive: true }), NOW)).toBe('running');
    expect(sessionStatusLine(input({ ...unknown, activity: { label: 'workflow · build' } }), NOW)).toBe(
      'workflow · build',
    );
  });

  it('shows background work in place of the idle copy, with its elapsed time', () => {
    expect(
      sessionStatusLine(
        input({ everPrompted: false, activity: { label: 'workflow · build', since: '2026-08-24T10:08:00.000Z' } }),
        NOW,
      ),
    ).toBe('workflow · build · 4m');
    expect(sessionStatusLine(input({ activity: { label: 'workflow succeeded' } }), NOW)).toBe('workflow succeeded');
    expect(sessionStatusLine(input({ awaitingInput: true, activity: { label: 'workflow · build' } }), NOW)).toBe(
      'waiting for your input',
    );
  });

  it('ranks a pending approval below a live question and above dormancy and the running clock', () => {
    expect(sessionStatusLine(input({ phase: 'turn', pendingApprovals: 1 }), NOW)).toBe('waiting for approval · 1');
    expect(sessionStatusLine(input({ pendingApprovals: 3 }), NOW)).toBe('waiting for approval · 3');
    expect(sessionStatusLine(input({ awaitingInput: true, pendingApprovals: 1 }), NOW)).toBe('waiting for your input');
    expect(sessionStatusLine(input({ dormant: true, pendingApprovals: 1 }), NOW)).toBe('waiting for approval · 1');
    expect(sessionStatusLine(input({ dormant: true, awaitingInput: true, pendingApprovals: 1 }), NOW)).toBe(
      'waiting for approval · 1',
    );
    expect(sessionStatusLine(input({ dormant: true, awaitingInput: true }), NOW)).toBe('idle');
    expect(sessionStatusClock(input({ phase: 'turn', pendingApprovals: 1 }))).toBeUndefined();
  });

  it('treats an unprompted but settled session as finished, not fresh', () => {
    expect(sessionStatusLine(input({ everPrompted: false, lastSettledAt: '2026-08-24T10:05:00.000Z' }), NOW)).toBe(
      'done',
    );
  });

  it('falls back to the settled line', () => {
    expect(sessionStatusLine(input(), NOW)).toBe('done');
  });

  it('distinguishes active, empty and unknown background work', () => {
    expect(sessionStatusLine(input({ backgroundWorkActive: true }), NOW)).toBe('running');
    expect(sessionStatusLine(input({ backgroundWorkActive: false }), NOW)).toBe('done');
    expect(sessionStatusLine(input({ backgroundWorkActive: null }), NOW)).toBe('status unavailable');
    expect(sessionStatusLine(input({ backgroundWorkActive: null, everPrompted: false }), NOW)).toBe(
      'status unavailable',
    );
  });

  it('keeps stronger status facts ahead of unknown background work', () => {
    const unknown = { backgroundWorkActive: null };
    expect(sessionStatusLine(input({ ...unknown, attach: 'refused' }), NOW)).toBe('another cockpit holds this session');
    expect(sessionStatusLine(input({ ...unknown, dormant: true }), NOW)).toBe('idle');
    expect(sessionStatusLine(input({ ...unknown, awaitingInput: true }), NOW)).toBe('waiting for your input');
    expect(sessionStatusLine(input({ ...unknown, phase: 'turn' }), NOW)).toBe('running · 12m');
    expect(sessionStatusLine(input({ ...unknown, activity: { label: 'workflow · build' } }), NOW)).toBe(
      'workflow · build',
    );
    expect(sessionStatusLine(input({ backgroundWorkActive: true, activity: { label: 'workflow · build' } }), NOW)).toBe(
      'running',
    );
  });

  it('survives an unparseable timestamp', () => {
    // No clock means no duration, so the card can show its age instead of a second time.
    expect(sessionStatusLine(input({ phase: 'turn', phaseSince: 'not-a-date' }), NOW)).toBe('running');
  });
});

describe('sessionIsRunning', () => {
  it.each([
    ['a running turn', { phase: 'turn' }, true],
    ['a question during a run', { phase: 'turn', awaitingInput: true }, false],
    ['approvals during a run', { phase: 'turn', pendingApprovals: 2 }, false],
    ['dormant with an approval', { dormant: true, pendingApprovals: 1 }, false],
    ['background work while idle', { backgroundWorkActive: true }, true],
    ['refused', { attach: 'refused', phase: 'turn' }, false],
    ['idle', {}, false],
  ] satisfies [string, Partial<StatusLineInput>, boolean][])('%s', (_name, overrides, running) => {
    expect(sessionIsRunning(input(overrides))).toBe(running);
  });
});

describe('sessionStatusClock', () => {
  it('ages exactly the lines that show elapsed time', () => {
    const phaseSince = Date.parse('2026-08-24T10:00:00.000Z');
    expect(sessionStatusClock(input({ phase: 'turn' }))).toEqual({ label: 'running', since: phaseSince });
    expect(
      sessionStatusClock(input({ activity: { label: 'workflow · build', since: '2026-08-24T10:08:00.000Z' } })),
    ).toEqual({ label: 'workflow · build', since: Date.parse('2026-08-24T10:08:00.000Z') });
  });

  it('stays off wherever the status line outranks the clock', () => {
    expect(sessionStatusClock(input({ phase: 'turn', attach: 'refused' }))).toBeUndefined();
    expect(sessionStatusClock(input({ phase: 'turn', dormant: true }))).toBeUndefined();
    expect(sessionStatusClock(input({ phase: 'turn', awaitingInput: true }))).toBeUndefined();
    expect(sessionStatusClock(input({ phase: 'turn', phaseSince: 'not-a-date' }))).toBeUndefined();
    expect(
      sessionStatusClock(
        input({ backgroundWorkActive: true, activity: { label: 'build', since: '2026-08-24T10:08:00Z' } }),
      ),
    ).toBeUndefined();
    expect(sessionStatusClock(input({ activity: { label: 'workflow succeeded' } }))).toBeUndefined();
    expect(sessionStatusClock(input())).toBeUndefined();
  });
});

describe('runningCount', () => {
  it('counts everything not idle', () => {
    expect(runningCount(['idle', 'turn', 'compaction', 'idle', 'retry'])).toBe(3);
    expect(runningCount([])).toBe(0);
  });
});

describe('abbreviateCwd', () => {
  it('shortens home-rooted paths on macOS and Linux', () => {
    expect(abbreviateCwd('/Users/dev/workspace/po')).toBe('~/workspace/po');
    expect(abbreviateCwd('/home/dev/src')).toBe('~/src');
    expect(abbreviateCwd('/Users/dev')).toBe('~');
  });

  it('leaves other paths alone', () => {
    expect(abbreviateCwd('/srv/app')).toBe('/srv/app');
    expect(abbreviateCwd('/Userspace/x')).toBe('/Userspace/x');
  });
});
