import { describe, expect, it } from 'vitest';

import {
  createInitialMetricsState,
  makeIssuesWindowKey,
  metricsReducer,
  parseStoredPeriod,
} from '../src/extensions/(frontend)/setting/_lib/metricsReducer';
import type { IssuesView, MetricsReport } from '../src/types/webMetrics';

const REPORT_A: MetricsReport = {
  generatedAt: '2026-09-29T00:00:00.000Z',
  startTime: '2026-09-22T00:00:00.000Z',
  endTime: '2026-09-29T00:00:00.000Z',
  dimension: 'model',
  period: 'week',
  bucketUnit: 'day',
  source: 'log-sink',
  transport: 'http',
  dimensions: ['session', 'agent', 'model', 'provider'],
  issuesAvailable: true,
  totals: {
    totalTokens: 1000,
    inputTokens: 600,
    outputTokens: 400,
    groupCount: 1,
    failedGroups: 0,
    issueCount: 2,
  },
  timeline: [{ label: '2026-09-29', totalTokens: 1000, inputTokens: 600, outputTokens: 400 }],
  groups: [{ key: 'sonnet', totalTokens: 1000, inputTokens: 600, outputTokens: 400, issueCount: 2, failed: false }],
  tools: [],
};

const ISSUES_A: IssuesView = {
  totalIssues: 2,
  uniqueIncidents: 1,
  byCategory: { tool_failure: 2 },
  byTool: { bash: 2 },
  byErrorType: {},
  samples: [],
};

describe('metricsReducer', () => {
  it('masks out-of-order A -> B -> A host switches using authEpoch and requestKey', () => {
    let state = createInitialMetricsState('host-a', 'week');
    const epochA1 = state.authEpoch;
    const keyA1 = state.report.requestKey;

    // Switch to host B, then back to host A
    state = metricsReducer(state, { type: 'HOST_CHANGED', transportKey: 'host-b' });
    const epochB = state.authEpoch;
    const keyB = state.report.requestKey;
    state = metricsReducer(state, { type: 'HOST_CHANGED', transportKey: 'host-a' });
    const epochA2 = state.authEpoch;
    const keyA2 = state.report.requestKey;

    // Late response from first host-a epoch or host-b epoch is ignored
    state = metricsReducer(state, {
      type: 'REPORT_RECEIVED',
      epoch: epochA1,
      requestKey: keyA1,
      result: { report: REPORT_A },
      fetchedAt: '2026-09-29T00:01:00.000Z',
    });
    expect(state.report.status).toBe('loading');
    expect(state.report.lastGood).toBeUndefined();

    state = metricsReducer(state, {
      type: 'REPORT_RECEIVED',
      epoch: epochB,
      requestKey: keyB,
      result: { report: REPORT_A },
      fetchedAt: '2026-09-29T00:01:01.000Z',
    });
    expect(state.report.status).toBe('loading');

    // Current host-a epoch lands cleanly
    state = metricsReducer(state, {
      type: 'REPORT_RECEIVED',
      epoch: epochA2,
      requestKey: keyA2,
      result: { report: REPORT_A },
      fetchedAt: '2026-09-29T00:01:02.000Z',
    });
    expect(state.report.status).toBe('ready');
    expect(state.report.lastGood).toEqual(REPORT_A);
  });

  it('retains lastGood during same-key manual Refresh and on Refresh failure', () => {
    let state = createInitialMetricsState('host-a', 'week');
    state = metricsReducer(state, {
      type: 'REPORT_RECEIVED',
      epoch: state.authEpoch,
      requestKey: state.report.requestKey,
      result: { report: REPORT_A },
      fetchedAt: '2026-09-29T00:01:00.000Z',
    });

    state = metricsReducer(state, { type: 'REFRESH' });
    expect(state.report.status).toBe('refreshing');
    expect(state.report.lastGood).toEqual(REPORT_A);

    state = metricsReducer(state, {
      type: 'REPORT_RECEIVED',
      epoch: state.authEpoch,
      requestKey: state.report.requestKey,
      result: { error: 'hub timeout', errorCode: 'status', status: 504 },
      fetchedAt: '2026-09-29T00:02:00.000Z',
    });
    expect(state.report.status).toBe('ready');
    expect(state.report.lastGood).toEqual(REPORT_A);
    expect(state.report.refreshError).toBe('hub timeout');
  });

  it('preserves focus and supported dimension on empty-focus no-data, and only auto-fallbacks unsupported dimensions', () => {
    let state = createInitialMetricsState('host-hosted', 'week', 'model');
    state = metricsReducer(state, { type: 'SET_FOCUS', focus: 'rare-model' });
    state = metricsReducer(state, {
      type: 'REPORT_RECEIVED',
      epoch: state.authEpoch,
      requestKey: state.report.requestKey,
      result: {
        report: {
          unavailable: 'no-data',
          detail: 'No recorded usage.',
          dimensions: ['session', 'model', 'provider'],
        },
      },
      fetchedAt: '2026-09-29T00:01:00.000Z',
    });
    // Focus stays intact so FocusNotice renders "Requested filter: rare-model" + Clear;
    // supported hosted Model dimension does NOT auto-fallback to session!
    expect(state.dimension).toBe('model');
    expect(state.focus).toBe('rare-model');
    expect(state.report.status).toBe('unavailable');
    expect(state.supportedDimensions).toEqual(['session', 'model', 'provider']);

    // Selecting unsupported 'agent' dimension auto-fallbacks to 'session'
    state = metricsReducer(state, { type: 'SET_DIMENSION', dimension: 'agent' });
    state = metricsReducer(state, {
      type: 'REPORT_RECEIVED',
      epoch: state.authEpoch,
      requestKey: state.report.requestKey,
      result: {
        report: {
          unavailable: 'unsupported-dimension',
          detail: 'Agent not supported.',
          dimensions: ['session', 'model', 'provider'],
        },
      },
      fetchedAt: '2026-09-29T00:02:00.000Z',
    });
    expect(state.dimension).toBe('session');
    expect(state.report.status).toBe('loading');
  });

  it('invalidates all retained slices on 401/403 from /usage and ignores late /metrics 200', () => {
    let state = createInitialMetricsState('host-a', 'week');
    const epochBefore = state.authEpoch;
    const keyBefore = state.report.requestKey;

    state = metricsReducer(state, {
      type: 'REPORT_RECEIVED',
      epoch: epochBefore,
      requestKey: keyBefore,
      result: { report: REPORT_A },
      fetchedAt: '2026-09-29T00:01:00.000Z',
    });
    const windowKey = makeIssuesWindowKey('host-a', 'log-sink', undefined, REPORT_A.startTime, REPORT_A.endTime);
    state = metricsReducer(state, { type: 'ISSUES_LOAD', windowKey });
    state = metricsReducer(state, {
      type: 'ISSUES_RECEIVED',
      epoch: epochBefore,
      windowKey,
      result: { issues: ISSUES_A },
      fetchedAt: '2026-09-29T00:01:05.000Z',
    });

    // 401 from /usage advances authEpoch and wipes all 3 slices
    state = metricsReducer(state, {
      type: 'USAGE_RECEIVED',
      epoch: epochBefore,
      result: { error: 'Sign in required.', errorCode: 'unauthorized', status: 401 },
      fetchedAt: '2026-09-29T00:01:10.000Z',
    });
    expect(state.authEpoch).toBe(epochBefore + 1);
    expect(state.authError).toBe('unauthorized');
    expect(state.report.lastGood).toBeUndefined();
    expect(state.usage.rows).toEqual([]);
    expect(state.issues.view).toBeUndefined();

    // Late /metrics 200 from older epoch is dropped
    state = metricsReducer(state, {
      type: 'REPORT_RECEIVED',
      epoch: epochBefore,
      requestKey: keyBefore,
      result: { report: REPORT_A },
      fetchedAt: '2026-09-29T00:01:11.000Z',
    });
    expect(state.report.lastGood).toBeUndefined();
    expect(state.authError).toBe('unauthorized');
  });

  it('retries /usage independently and marks loaded issues stale on shifted window without wiping', () => {
    let state = createInitialMetricsState('host-a', 'week');
    state = metricsReducer(state, {
      type: 'REPORT_RECEIVED',
      epoch: state.authEpoch,
      requestKey: state.report.requestKey,
      result: { report: REPORT_A },
      fetchedAt: '2026-09-29T00:01:00.000Z',
    });
    const windowKey = makeIssuesWindowKey('host-a', 'log-sink', undefined, REPORT_A.startTime, REPORT_A.endTime);
    state = metricsReducer(state, { type: 'ISSUES_LOAD', windowKey });
    state = metricsReducer(state, {
      type: 'ISSUES_RECEIVED',
      epoch: state.authEpoch,
      windowKey,
      result: { issues: ISSUES_A },
      fetchedAt: '2026-09-29T00:01:05.000Z',
    });

    // Independent usage retry does not touch report or issues
    const usageNonceBefore = state.usageNonce;
    state = metricsReducer(state, { type: 'USAGE_RETRY' });
    expect(state.usageNonce).toBe(usageNonceBefore + 1);
    expect(state.report.status).toBe('ready');
    expect(state.issues.open).toBe(true);

    // Shifted report window marks loaded issues stale instead of wiping
    state = metricsReducer(state, { type: 'SET_PERIOD', period: 'day' });
    state = metricsReducer(state, {
      type: 'REPORT_RECEIVED',
      epoch: state.authEpoch,
      requestKey: state.report.requestKey,
      result: { report: { ...REPORT_A, period: 'day', startTime: '2026-09-28T00:00:00.000Z' } },
      fetchedAt: '2026-09-29T00:02:00.000Z',
    });
    expect(state.issues.open).toBe(true);
    expect(state.issues.view).toEqual(ISSUES_A);
    expect(state.issues.stale).toBe(true);
  });

  it('validates stored period and degrades invalid values to fallback', () => {
    expect(parseStoredPeriod('day')).toBe('day');
    expect(parseStoredPeriod('all')).toBe('all');
    expect(parseStoredPeriod('invalid')).toBe('week');
    expect(parseStoredPeriod(null)).toBe('week');
  });

  it('handles CLEAR_FOCUS, ISSUES_HIDE, USAGE_RECEIVED ready/error, ISSUES unavailable/error, and aborted/403 responses', () => {
    let state = createInitialMetricsState('host-a', 'week');
    state = metricsReducer(state, { type: 'SET_FOCUS', focus: 'sonnet' });
    expect(state.focus).toBe('sonnet');
    state = metricsReducer(state, { type: 'CLEAR_FOCUS' });
    expect(state.focus).toBe('');

    // Aborted report leaves state unchanged
    const beforeAbort = state;
    state = metricsReducer(state, {
      type: 'REPORT_RECEIVED',
      epoch: state.authEpoch,
      requestKey: state.report.requestKey,
      result: { error: '', errorCode: 'aborted' },
      fetchedAt: '2026-09-29T00:01:00.000Z',
    });
    expect(state.report.status).toBe(beforeAbort.report.status);

    // First-load error transitions report to error
    state = metricsReducer(state, {
      type: 'REPORT_RECEIVED',
      epoch: state.authEpoch,
      requestKey: state.report.requestKey,
      result: { error: 'offline', errorCode: 'offline', status: 0 },
      fetchedAt: '2026-09-29T00:01:01.000Z',
    });
    expect(state.report.status).toBe('error');

    // Usage ready then error preserves loadedOnce rows
    state = metricsReducer(state, {
      type: 'USAGE_RECEIVED',
      epoch: state.authEpoch,
      result: { rows: [{ key: 'b', label: 'Browser', used: 10, limit: 60, unit: 'seconds', detail: 'Today (UTC)' }] },
      fetchedAt: '2026-09-29T00:01:02.000Z',
    });
    expect(state.usage.status).toBe('ready');
    expect(state.usage.loadedOnce).toBe(true);
    state = metricsReducer(state, {
      type: 'USAGE_RECEIVED',
      epoch: state.authEpoch,
      result: { error: 'timeout', errorCode: 'status', status: 504 },
      fetchedAt: '2026-09-29T00:01:03.000Z',
    });
    expect(state.usage.status).toBe('error');
    expect(state.usage.rows).toHaveLength(1);

    // Issues unavailable, error, hide, and 403 invalidation
    const wk = makeIssuesWindowKey('host-a', 'log-sink', undefined, REPORT_A.startTime, REPORT_A.endTime);
    state = metricsReducer(state, { type: 'ISSUES_LOAD', windowKey: wk });
    state = metricsReducer(state, {
      type: 'ISSUES_RECEIVED',
      epoch: state.authEpoch,
      windowKey: wk,
      result: { issues: { unavailable: 'unsupported', detail: 'Hosted' } },
      fetchedAt: '2026-09-29T00:01:04.000Z',
    });
    expect(state.issues.status).toBe('unavailable');
    state = metricsReducer(state, { type: 'ISSUES_HIDE' });
    expect(state.issues.open).toBe(false);

    state = metricsReducer(state, { type: 'ISSUES_LOAD', windowKey: wk });
    state = metricsReducer(state, {
      type: 'ISSUES_RECEIVED',
      epoch: state.authEpoch,
      windowKey: wk,
      result: { error: 'Forbidden', errorCode: 'forbidden', status: 403 },
      fetchedAt: '2026-09-29T00:01:05.000Z',
    });
    expect(state.authError).toBe('forbidden');

    // No-op transitions and stale windowKey / epoch ignores
    expect(metricsReducer(state, { type: 'HOST_CHANGED', transportKey: state.transportKey }).authEpoch).toBe(
      state.authEpoch + 1,
    );
    expect(metricsReducer(state, { type: 'SET_DIMENSION', dimension: state.dimension })).toBe(state);
    expect(metricsReducer(state, { type: 'SET_PERIOD', period: state.period })).toBe(state);
    expect(
      metricsReducer(state, {
        type: 'ISSUES_RECEIVED',
        epoch: state.authEpoch,
        windowKey: 'wrong-window',
        result: { issues: ISSUES_A },
        fetchedAt: '2026-09-29T00:01:06.000Z',
      }),
    ).toBe(state);
    expect(
      metricsReducer(state, {
        type: 'USAGE_RECEIVED',
        epoch: state.authEpoch - 1,
        result: { rows: [] },
        fetchedAt: '2026-09-29T00:01:07.000Z',
      }),
    ).toBe(state);
  });
});
