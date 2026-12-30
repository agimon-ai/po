import { useCallback, useEffect, useReducer, useRef } from 'react';

import type { MetricsDimension, MetricsPeriod } from '../../../../types/webMetrics';
import type { MetricsApi } from './metricsApi';
import {
  createInitialMetricsState,
  makeIssuesWindowKey,
  metricsReducer,
  parseStoredPeriod,
  type MetricsState,
} from './metricsReducer';

export interface PeriodStorageAdapter {
  read(): string | null;
  write(period: MetricsPeriod): void;
}

export interface UseMetricsReportOptions {
  readonly transportKey: string;
  readonly api: MetricsApi;
  /** Optional persistence adapter for validated `period` only (Web injects sessionStorage; Native omits). */
  readonly periodStorage?: PeriodStorageAdapter;
  readonly now?: () => string;
  readonly onPersistenceWarning?: (message: string, error: unknown) => void;
}

export interface UseMetricsReportResult {
  readonly state: MetricsState;
  readonly setDimension: (dimension: MetricsDimension) => void;
  readonly setPeriod: (period: MetricsPeriod) => void;
  readonly setFocus: (focus: string) => void;
  readonly clearFocus: () => void;
  readonly refresh: () => void;
  readonly retryAuth: () => void;
  readonly retryUsage: () => void;
  readonly loadIssues: () => void;
  readonly hideIssues: () => void;
}

function readPeriodSafely(storage: PeriodStorageAdapter | undefined): MetricsPeriod {
  if (storage === undefined) return 'week';
  try {
    return parseStoredPeriod(storage.read());
  } catch {
    return 'week';
  }
}

function writePeriodSafely(
  storage: PeriodStorageAdapter | undefined,
  period: MetricsPeriod,
  onWarning?: (message: string, error: unknown) => void,
): void {
  if (storage === undefined) return;
  try {
    storage.write(period);
  } catch (error: unknown) {
    // Non-fatal: e.g. private browsing quota restrictions.
    onWarning?.('po-log: failed to persist metrics period', error);
  }
}

const defaultNow = (): string => new Date().toISOString();

/**
 * DOM-free shared metrics state hook for Web and Native panels.
 * Manages independent report, host-usage, and issues slices with per-slice AbortControllers
 * and `authEpoch` abort-all invalidation on 401/403.
 */
export function useMetricsReport(options: UseMetricsReportOptions): UseMetricsReportResult {
  const { transportKey, api, periodStorage } = options;
  const now = options.now ?? defaultNow;

  const [state, dispatch] = useReducer(metricsReducer, { transportKey, periodStorage }, (init) =>
    createInitialMetricsState(init.transportKey, readPeriodSafely(init.periodStorage)),
  );

  const reportAbort = useRef<AbortController | undefined>(undefined);
  const usageAbort = useRef<AbortController | undefined>(undefined);
  const issuesAbort = useRef<AbortController | undefined>(undefined);

  const abortAll = useCallback(() => {
    reportAbort.current?.abort();
    usageAbort.current?.abort();
    issuesAbort.current?.abort();
  }, []);

  // Reset cleanly when the target host/transport changes.
  useEffect(() => {
    if (state.transportKey === transportKey) return;
    abortAll();
    dispatch({
      type: 'HOST_CHANGED',
      transportKey,
      initialPeriod: readPeriodSafely(periodStorage),
    });
  }, [transportKey, state.transportKey, periodStorage, abortAll]);

  // Abort all slices immediately whenever authEpoch advances due to 401/403.
  useEffect(() => {
    if (state.authError !== undefined) abortAll();
  }, [state.authEpoch, state.authError, abortAll]);

  // Fetch report slice.
  useEffect(() => {
    if (state.authError !== undefined) return;
    reportAbort.current?.abort();
    const controller = new AbortController();
    reportAbort.current = controller;
    const epoch = state.authEpoch;
    const requestKey = state.report.requestKey;

    void api
      .fetchMetrics(state.dimension, state.period, state.focus, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        dispatch({ type: 'REPORT_RECEIVED', epoch, requestKey, result, fetchedAt: now() });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        dispatch({
          type: 'REPORT_RECEIVED',
          epoch,
          requestKey,
          result: {
            error: error instanceof Error ? error.message : 'Metrics could not be loaded.',
            errorCode: 'offline',
          },
          fetchedAt: now(),
        });
      });

    return () => controller.abort();
  }, [
    api,
    state.authEpoch,
    state.authError,
    state.dimension,
    state.period,
    state.focus,
    state.report.requestKey,
    state.refreshNonce,
    now,
  ]);

  // Fetch host usage slice independently.
  useEffect(() => {
    if (state.authError !== undefined) return;
    usageAbort.current?.abort();
    const controller = new AbortController();
    usageAbort.current = controller;
    const epoch = state.authEpoch;

    void api
      .fetchHostUsage(controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        dispatch({ type: 'USAGE_RECEIVED', epoch, result, fetchedAt: now() });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        dispatch({
          type: 'USAGE_RECEIVED',
          epoch,
          result: {
            error: error instanceof Error ? error.message : 'Host usage could not be loaded.',
            errorCode: 'offline',
          },
          fetchedAt: now(),
        });
      });

    return () => controller.abort();
  }, [api, state.authEpoch, state.authError, state.usageNonce, now]);

  const setDimension = useCallback((dimension: MetricsDimension) => {
    dispatch({ type: 'SET_DIMENSION', dimension });
  }, []);

  const setPeriod = useCallback(
    (period: MetricsPeriod) => {
      writePeriodSafely(periodStorage, period, options.onPersistenceWarning);
      dispatch({ type: 'SET_PERIOD', period });
    },
    [periodStorage, options.onPersistenceWarning],
  );

  const setFocus = useCallback((focus: string) => {
    dispatch({ type: 'SET_FOCUS', focus });
  }, []);

  const clearFocus = useCallback(() => {
    dispatch({ type: 'CLEAR_FOCUS' });
  }, []);

  const refresh = useCallback(() => {
    dispatch({ type: 'REFRESH' });
  }, []);

  const retryAuth = useCallback(() => {
    dispatch({ type: 'RETRY_AUTH' });
  }, []);

  const retryUsage = useCallback(() => {
    dispatch({ type: 'USAGE_RETRY' });
  }, []);

  const loadIssues = useCallback(() => {
    const report = state.report.lastGood;
    if (report === undefined || state.authError !== undefined) return;
    const sessionFocus = report.dimension === 'session' ? report.focus : undefined;
    const windowKey = makeIssuesWindowKey(
      state.transportKey,
      report.source,
      sessionFocus,
      report.startTime,
      report.endTime,
    );
    const epoch = state.authEpoch;
    issuesAbort.current?.abort();
    const controller = new AbortController();
    issuesAbort.current = controller;
    dispatch({ type: 'ISSUES_LOAD', windowKey });

    void api
      .fetchIssues(sessionFocus, controller.signal, { startTime: report.startTime, endTime: report.endTime })
      .then((result) => {
        if (controller.signal.aborted) return;
        dispatch({ type: 'ISSUES_RECEIVED', epoch, windowKey, result, fetchedAt: now() });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        dispatch({
          type: 'ISSUES_RECEIVED',
          epoch,
          windowKey,
          result: {
            error: error instanceof Error ? error.message : 'Issue details could not be loaded.',
            errorCode: 'offline',
          },
          fetchedAt: now(),
        });
      });
  }, [api, state.authEpoch, state.authError, state.report.lastGood, state.transportKey, now]);

  const hideIssues = useCallback(() => {
    issuesAbort.current?.abort();
    dispatch({ type: 'ISSUES_HIDE' });
  }, []);

  useEffect(() => abortAll, [abortAll]);

  return {
    state,
    setDimension,
    setPeriod,
    setFocus,
    clearFocus,
    refresh,
    retryAuth,
    retryUsage,
    loadIssues,
    hideIssues,
  };
}
