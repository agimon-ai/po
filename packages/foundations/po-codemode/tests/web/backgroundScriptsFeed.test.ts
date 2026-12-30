import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  activeRecentScripts,
  EMPTY_BACKGROUND_SCRIPTS,
  parseBackgroundScripts,
  reconcileBackgroundScriptsAt,
  reduceBackgroundScripts,
  scriptStopUiState,
  STOP_ACK_TIMEOUT_MS,
  withStopRequested,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/backgroundScriptsFeed';
import {
  backgroundScripts,
  backgroundScriptsChannel,
  requestScriptStop,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/backgroundScriptsStore';

const script = (id: string, status: 'running' | 'reporting', extra: Record<string, unknown> = {}) => ({
  id,
  label: `script ${id}`,
  startedAt: '2026-11-12T00:00:00.000Z',
  status,
  ...extra,
});

afterEach(() => {
  vi.useRealTimers();
  backgroundScripts.drop('s-timer');
});

describe('background scripts feed', () => {
  it('drops a payload without a script list and skips malformed scripts and recent entries', () => {
    expect(parseBackgroundScripts(null)).toBeNull();
    expect(parseBackgroundScripts({ runs: [] })).toBeNull();
    expect(parseBackgroundScripts({ scripts: [script('a', 'running'), { id: 'b', status: 'done' }] })).toEqual({
      scripts: [script('a', 'running')],
    });
    expect(
      parseBackgroundScripts({
        scripts: [
          script('a', 'running', { stopping: true, callsCount: 3, lastCall: 'logsink.search', inspectable: true }),
        ],
        recent: [
          {
            id: 'r1',
            label: '// done',
            startedAt: '2026-11-12T00:00:00.000Z',
            endedAt: '2026-11-12T00:01:00.000Z',
            expiresAt: '2026-11-12T00:11:00.000Z',
            outcome: 'completed',
            callsCount: 4,
            lastCall: 'browser.click',
            inspectable: true,
          },
          { id: 'bad', outcome: 'not-real' },
        ],
      }),
    ).toEqual({
      scripts: [
        {
          ...script('a', 'running'),
          stopping: true,
          callsCount: 3,
          lastCall: 'logsink.search',
          inspectable: true,
        },
      ],
      recent: [
        {
          id: 'r1',
          label: '// done',
          startedAt: '2026-11-12T00:00:00.000Z',
          endedAt: '2026-11-12T00:01:00.000Z',
          expiresAt: '2026-11-12T00:11:00.000Z',
          outcome: 'completed',
          callsCount: 4,
          lastCall: 'browser.click',
          inspectable: true,
        },
      ],
    });
  });

  it('keeps a stop request only while its script still runs and keeps supportsStoppingAck non-sticky', () => {
    const asked = withStopRequested(
      withStopRequested(withStopRequested(EMPTY_BACKGROUND_SCRIPTS, 'a', 1000), 'b', 1000),
      'a',
      1000,
    );
    expect(asked.stopRequested).toEqual(['b', 'a']);
    // Upgraded frame (with recent array) enables supportsStoppingAck
    const upgraded = reduceBackgroundScripts(
      asked,
      { scripts: [script('a', 'running'), script('b', 'reporting')], recent: [] },
      2000,
    );
    expect(upgraded.stopRequested).toEqual(['a']);
    expect(upgraded.supportsStoppingAck).toBe(true);
    // Reconnecting to a legacy host (without recent array) immediately clears supportsStoppingAck and stopFailed
    const timedOut = reconcileBackgroundScriptsAt(upgraded, 1000 + STOP_ACK_TIMEOUT_MS);
    expect(scriptStopUiState(timedOut, timedOut.scripts[0]!)).toBe('retry');
    const downgraded = reduceBackgroundScripts(timedOut, { scripts: [script('a', 'running')] }, 10000);
    expect(downgraded.supportsStoppingAck).toBe(false);
    expect(downgraded.stopFailed).toEqual([]);
    expect(reduceBackgroundScripts(downgraded, { scripts: [] }).stopRequested).toEqual([]);
  });

  it('acknowledges stopping: true without timing out into retry, and expires recent rows via store wakeup timer without new frames', () => {
    vi.useFakeTimers();
    const base = Date.parse('2026-12-07T00:00:00.000Z');
    vi.setSystemTime(base);

    const send = vi.fn();
    backgroundScriptsChannel.apply('s-timer', {
      scripts: [script('live-1', 'running', { inspectable: true })],
      recent: [
        {
          id: 'rec-1',
          label: '// recent',
          startedAt: new Date(base - 60_000).toISOString(),
          endedAt: new Date(base - 10_000).toISOString(),
          expiresAt: new Date(base + 30_000).toISOString(),
          outcome: 'completed',
          callsCount: 2,
          inspectable: true,
        },
      ],
    });
    expect(activeRecentScripts(backgroundScripts.select(backgroundScripts.store.state, 's-timer'), base)).toHaveLength(
      1,
    );

    // Request stop on upgraded host -> after 5s with no stopping: true ack -> transitions to retry
    requestScriptStop(send, 's-timer', 'live-1');
    expect(send).toHaveBeenCalledWith('s-timer', { type: 'prompt', message: '/background-scripts-stop live-1' });
    vi.advanceTimersByTime(STOP_ACK_TIMEOUT_MS + 10);
    const afterTimeout = backgroundScripts.select(backgroundScripts.store.state, 's-timer');
    expect(scriptStopUiState(afterTimeout, afterTimeout.scripts[0]!)).toBe('retry');

    // Retry clears retry state; server ack stopping: true keeps calm stopping even past 5s
    requestScriptStop(send, 's-timer', 'live-1');
    backgroundScriptsChannel.apply('s-timer', {
      scripts: [script('live-1', 'running', { stopping: true, inspectable: true })],
      recent: [
        {
          id: 'rec-1',
          label: '// recent',
          startedAt: new Date(base - 60_000).toISOString(),
          endedAt: new Date(base - 10_000).toISOString(),
          expiresAt: new Date(base + 30_000).toISOString(),
          outcome: 'completed',
          callsCount: 2,
          inspectable: true,
        },
      ],
    });
    vi.advanceTimersByTime(STOP_ACK_TIMEOUT_MS + 10);
    const acked = backgroundScripts.select(backgroundScripts.store.state, 's-timer');
    expect(scriptStopUiState(acked, acked.scripts[0]!)).toBe('stopping');

    // Advance past rec-1 expiresAt with ZERO incoming frames -> wakeup timer prunes recent
    vi.advanceTimersByTime(25_000);
    expect(backgroundScripts.select(backgroundScripts.store.state, 's-timer').recent).toEqual([]);
  });
});
