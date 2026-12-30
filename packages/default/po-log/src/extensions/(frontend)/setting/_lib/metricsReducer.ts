import {
  isIssuesUnavailable,
  isMetricsPeriod,
  isMetricsUnavailable,
  type HostUsageRow,
  type IssuesView,
  type MetricsDimension,
  type MetricsPeriod,
  type MetricsReport,
  type MetricsUnavailable,
} from '../../../../types/webMetrics';
import type { HostUsageResult, IssuesResult, MetricsErrorCode, MetricsResult } from './metricsApi';

export type MetricsAuthError = 'unauthorized' | 'forbidden';

export interface ReportSlice {
  readonly requestKey: string;
  readonly status: 'loading' | 'refreshing' | 'ready' | 'unavailable' | 'error';
  readonly lastGood?: MetricsReport;
  readonly unavailable?: MetricsUnavailable;
  readonly error?: string;
  readonly errorCode?: MetricsErrorCode;
  /** Non-empty when a same-key manual refresh failed while retaining `lastGood`. */
  readonly refreshError?: string;
  readonly fetchedAt?: string;
}

export interface UsageSlice {
  readonly status: 'idle' | 'loading' | 'ready' | 'error';
  readonly rows: readonly HostUsageRow[];
  readonly loadedOnce: boolean;
  readonly fetchedAt?: string;
  readonly error?: string;
  readonly errorCode?: MetricsErrorCode;
}

export interface IssuesSlice {
  readonly windowKey: string;
  readonly open: boolean;
  readonly status: 'idle' | 'loading' | 'ready' | 'unavailable' | 'error';
  readonly view?: IssuesView;
  readonly unavailable?: MetricsUnavailable;
  readonly error?: string;
  readonly errorCode?: MetricsErrorCode;
  readonly fetchedAt?: string;
  /** True when the active metrics report window shifted after issues were loaded. */
  readonly stale: boolean;
}

export interface MetricsState {
  readonly transportKey: string;
  readonly authEpoch: number;
  readonly authError?: MetricsAuthError;
  readonly dimension: MetricsDimension;
  readonly period: MetricsPeriod;
  readonly focus: string;
  readonly supportedDimensions?: readonly MetricsDimension[];
  readonly refreshNonce: number;
  readonly usageNonce: number;
  readonly issuesNonce: number;
  readonly report: ReportSlice;
  readonly usage: UsageSlice;
  readonly issues: IssuesSlice;
}

export type MetricsAction =
  | { readonly type: 'HOST_CHANGED'; readonly transportKey: string; readonly initialPeriod?: MetricsPeriod }
  | { readonly type: 'SET_DIMENSION'; readonly dimension: MetricsDimension }
  | { readonly type: 'SET_PERIOD'; readonly period: MetricsPeriod }
  | { readonly type: 'SET_FOCUS'; readonly focus: string }
  | { readonly type: 'CLEAR_FOCUS' }
  | { readonly type: 'REFRESH' }
  | { readonly type: 'RETRY_AUTH' }
  | {
      readonly type: 'REPORT_RECEIVED';
      readonly epoch: number;
      readonly requestKey: string;
      readonly result: MetricsResult;
      readonly fetchedAt: string;
    }
  | { readonly type: 'USAGE_RETRY' }
  | {
      readonly type: 'USAGE_RECEIVED';
      readonly epoch: number;
      readonly result: HostUsageResult;
      readonly fetchedAt: string;
    }
  | { readonly type: 'ISSUES_LOAD'; readonly windowKey: string }
  | { readonly type: 'ISSUES_HIDE' }
  | {
      readonly type: 'ISSUES_RECEIVED';
      readonly epoch: number;
      readonly windowKey: string;
      readonly result: IssuesResult;
      readonly fetchedAt: string;
    };

export function makeReportKey(
  transportKey: string,
  dimension: MetricsDimension,
  period: MetricsPeriod,
  focus: string,
): string {
  return JSON.stringify([transportKey, dimension, period, focus]);
}

export function makeIssuesWindowKey(
  transportKey: string,
  source: string | undefined,
  sessionFocus: string | undefined,
  startTime: string | undefined,
  endTime: string | undefined,
): string {
  return JSON.stringify([transportKey, source ?? '', sessionFocus ?? '', startTime ?? '', endTime ?? '']);
}

export function parseStoredPeriod(raw: string | null | undefined, fallback: MetricsPeriod = 'week'): MetricsPeriod {
  return raw !== null && raw !== undefined && isMetricsPeriod(raw) ? raw : fallback;
}

export function createInitialMetricsState(
  transportKey: string,
  initialPeriod: MetricsPeriod = 'week',
  initialDimension: MetricsDimension = 'model',
): MetricsState {
  const requestKey = makeReportKey(transportKey, initialDimension, initialPeriod, '');
  return {
    transportKey,
    authEpoch: 0,
    dimension: initialDimension,
    period: initialPeriod,
    focus: '',
    refreshNonce: 0,
    usageNonce: 0,
    issuesNonce: 0,
    report: { requestKey, status: 'loading' },
    usage: { status: 'loading', rows: [], loadedOnce: false },
    issues: { windowKey: '', open: false, status: 'idle', stale: false },
  };
}

function isAuthErrorCode(code: MetricsErrorCode | undefined): code is MetricsAuthError {
  return code === 'unauthorized' || code === 'forbidden';
}

function invalidateForAuth(state: MetricsState, authError: MetricsAuthError): MetricsState {
  const nextEpoch = state.authEpoch + 1;
  return {
    ...state,
    authEpoch: nextEpoch,
    authError,
    report: {
      requestKey: state.report.requestKey,
      status: 'error',
      errorCode: authError,
    },
    usage: {
      status: 'idle',
      rows: [],
      loadedOnce: false,
    },
    issues: {
      windowKey: '',
      open: false,
      status: 'idle',
      stale: false,
    },
  };
}

function withReportKeyChange(
  state: MetricsState,
  dimension: MetricsDimension,
  period: MetricsPeriod,
  focus: string,
): MetricsState {
  const requestKey = makeReportKey(state.transportKey, dimension, period, focus);
  return {
    ...state,
    dimension,
    period,
    focus,
    report: { requestKey, status: 'loading' },
  };
}

function reconcileIssuesForReport(issues: IssuesSlice, transportKey: string, report: MetricsReport): IssuesSlice {
  const sessionFocus = report.dimension === 'session' ? report.focus : undefined;
  const nextWindowKey = makeIssuesWindowKey(
    transportKey,
    report.source,
    sessionFocus,
    report.startTime,
    report.endTime,
  );
  if (!issues.open || issues.view === undefined) return issues;
  if (issues.windowKey === nextWindowKey) {
    return issues.stale ? { ...issues, stale: false } : issues;
  }
  return { ...issues, stale: true };
}

export function metricsReducer(state: MetricsState, action: MetricsAction): MetricsState {
  switch (action.type) {
    case 'HOST_CHANGED': {
      const nextPeriod = action.initialPeriod ?? state.period;
      const next = createInitialMetricsState(action.transportKey, nextPeriod);
      return { ...next, authEpoch: state.authEpoch + 1 };
    }

    case 'SET_DIMENSION': {
      if (action.dimension === state.dimension) return state;
      return withReportKeyChange(state, action.dimension, state.period, '');
    }

    case 'SET_PERIOD': {
      if (action.period === state.period) return state;
      return withReportKeyChange(state, state.dimension, action.period, state.focus);
    }

    case 'SET_FOCUS': {
      if (action.focus === state.focus) return state;
      return withReportKeyChange(state, state.dimension, state.period, action.focus);
    }

    case 'CLEAR_FOCUS': {
      if (state.focus === '') return state;
      return withReportKeyChange(state, state.dimension, state.period, '');
    }

    case 'RETRY_AUTH': {
      const requestKey = makeReportKey(state.transportKey, state.dimension, state.period, state.focus);
      return {
        ...state,
        authError: undefined,
        refreshNonce: state.refreshNonce + 1,
        usageNonce: state.usageNonce + 1,
        report: { requestKey, status: 'loading' },
        usage: { status: 'loading', rows: [], loadedOnce: false },
        issues: { windowKey: '', open: false, status: 'idle', stale: false },
      };
    }

    case 'REFRESH': {
      const hasLastGood = state.report.lastGood !== undefined && state.authError === undefined;
      return {
        ...state,
        authError: undefined,
        refreshNonce: state.refreshNonce + 1,
        usageNonce: state.usageNonce + 1,
        report: hasLastGood
          ? {
              ...state.report,
              status: 'refreshing',
              refreshError: undefined,
            }
          : {
              requestKey: state.report.requestKey,
              status: 'loading',
            },
        usage: {
          ...state.usage,
          status: 'loading',
          error: undefined,
          errorCode: undefined,
        },
      };
    }

    case 'REPORT_RECEIVED': {
      if (action.epoch !== state.authEpoch || action.requestKey !== state.report.requestKey) return state;

      if ('errorCode' in action.result) {
        if (action.result.errorCode === 'aborted') return state;
        if (isAuthErrorCode(action.result.errorCode)) {
          return invalidateForAuth(state, action.result.errorCode);
        }
        if (state.report.status === 'refreshing' && state.report.lastGood !== undefined) {
          return {
            ...state,
            report: {
              ...state.report,
              status: 'ready',
              refreshError: action.result.error,
              errorCode: action.result.errorCode,
            },
          };
        }
        return {
          ...state,
          report: {
            requestKey: state.report.requestKey,
            status: 'error',
            error: action.result.error,
            errorCode: action.result.errorCode,
          },
        };
      }

      const payload = action.result.report;
      if (isMetricsUnavailable(payload)) {
        const supportedDimensions = payload.dimensions ?? state.supportedDimensions;
        // Auto-fallback to 'session' ONLY when the active dimension is explicitly unsupported.
        if (
          supportedDimensions !== undefined &&
          !supportedDimensions.includes(state.dimension) &&
          supportedDimensions.includes('session')
        ) {
          return {
            ...withReportKeyChange(state, 'session', state.period, ''),
            supportedDimensions,
          };
        }
        return {
          ...state,
          ...(supportedDimensions === undefined ? {} : { supportedDimensions }),
          report: {
            requestKey: state.report.requestKey,
            status: 'unavailable',
            unavailable: payload,
            fetchedAt: action.fetchedAt,
          },
        };
      }

      const supportedDimensions = payload.dimensions ?? state.supportedDimensions;
      return {
        ...state,
        ...(supportedDimensions === undefined ? {} : { supportedDimensions }),
        report: {
          requestKey: state.report.requestKey,
          status: 'ready',
          lastGood: payload,
          fetchedAt: action.fetchedAt,
        },
        issues: reconcileIssuesForReport(state.issues, state.transportKey, payload),
      };
    }

    case 'USAGE_RETRY': {
      return {
        ...state,
        usageNonce: state.usageNonce + 1,
        usage: {
          ...state.usage,
          status: 'loading',
          error: undefined,
          errorCode: undefined,
        },
      };
    }

    case 'USAGE_RECEIVED': {
      if (action.epoch !== state.authEpoch) return state;
      if ('errorCode' in action.result) {
        if (action.result.errorCode === 'aborted') return state;
        if (isAuthErrorCode(action.result.errorCode)) {
          return invalidateForAuth(state, action.result.errorCode);
        }
        return {
          ...state,
          usage: {
            ...state.usage,
            status: 'error',
            error: action.result.error,
            errorCode: action.result.errorCode,
          },
        };
      }
      return {
        ...state,
        usage: {
          status: 'ready',
          rows: action.result.rows,
          loadedOnce: true,
          fetchedAt: action.fetchedAt,
        },
      };
    }

    case 'ISSUES_LOAD': {
      return {
        ...state,
        issuesNonce: state.issuesNonce + 1,
        issues: {
          ...state.issues,
          windowKey: action.windowKey,
          open: true,
          status: 'loading',
          error: undefined,
          errorCode: undefined,
          unavailable: undefined,
        },
      };
    }

    case 'ISSUES_HIDE': {
      return {
        ...state,
        issues: {
          ...state.issues,
          open: false,
        },
      };
    }

    case 'ISSUES_RECEIVED': {
      if (action.epoch !== state.authEpoch || action.windowKey !== state.issues.windowKey) return state;
      if ('errorCode' in action.result) {
        if (action.result.errorCode === 'aborted') return state;
        if (isAuthErrorCode(action.result.errorCode)) {
          return invalidateForAuth(state, action.result.errorCode);
        }
        return {
          ...state,
          issues: {
            ...state.issues,
            status: 'error',
            error: action.result.error,
            errorCode: action.result.errorCode,
          },
        };
      }
      if (isIssuesUnavailable(action.result.issues)) {
        return {
          ...state,
          issues: {
            ...state.issues,
            status: 'unavailable',
            unavailable: action.result.issues,
            view: undefined,
            stale: false,
            fetchedAt: action.fetchedAt,
          },
        };
      }
      return {
        ...state,
        issues: {
          ...state.issues,
          status: 'ready',
          view: action.result.issues,
          unavailable: undefined,
          error: undefined,
          errorCode: undefined,
          stale: false,
          fetchedAt: action.fetchedAt,
        },
      };
    }
  }
}
