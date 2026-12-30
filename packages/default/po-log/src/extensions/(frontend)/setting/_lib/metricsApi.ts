import type {
  ApiClient,
  ApiClientOptions,
  ApiResult,
  ApiRoutes,
  ApiScopeName,
  ApiTransport,
} from '@agimon-ai/po-core/web';

import { routes } from '../../../../types/apiRoutes';
import {
  LOG_API_BASE_PATH,
  METRICS_QUERY_PARAMS,
  type HostUsageRow,
  type IssuesResponse,
  type MetricsDimension,
  type MetricsPeriod,
  type MetricsReport,
  type MetricsResponse,
} from '../../../../types/webMetrics';
import { parseHostUsageResponse, parseIssuesResponse, parseMetricsResponse } from './metricsValidation';

export type MetricsErrorCode =
  | 'aborted'
  | 'unauthorized'
  | 'forbidden'
  | 'offline'
  | 'no-api'
  | 'invalid-response'
  | 'status';

export interface MetricsFailure {
  readonly error: string;
  readonly errorCode: MetricsErrorCode;
  readonly status?: number;
}

export type MetricsResult = { readonly report: MetricsResponse } | MetricsFailure;
export type IssuesResult = { readonly issues: IssuesResponse } | MetricsFailure;
export type HostUsageResult = { readonly rows: readonly HostUsageRow[] } | MetricsFailure;

export type MetricsTranslate = (key: string, fallback: string, params?: Record<string, string>) => string;

export type CreateMetricsApiClient = <const TScopes extends ApiScopeName, const TRoutes extends ApiRoutes>(
  routeTable: TRoutes,
  options: ApiClientOptions<TScopes>,
) => ApiClient<TScopes, TRoutes>;

export interface CreateMetricsApiOptions {
  /** Required host-scoped request function (e.g. SettingsPanelProps['request']); never falls back to a global transport. */
  readonly request: ApiTransport;
  /** Platform createApiClient from @agimon-ai/po-core/web or @agimon-ai/po-core/native. */
  readonly createApiClient: CreateMetricsApiClient;
  /** Optional translator; defaults to interpolating the English fallback string. */
  readonly translate?: MetricsTranslate;
}

export interface MetricsApi {
  fetchMetrics(
    dimension: MetricsDimension,
    period: MetricsPeriod,
    focus?: string,
    signal?: AbortSignal,
  ): Promise<MetricsResult>;
  fetchIssues(
    focus?: string,
    signal?: AbortSignal,
    window?: Pick<MetricsReport, 'startTime' | 'endTime'>,
  ): Promise<IssuesResult>;
  fetchHostUsage(signal?: AbortSignal): Promise<HostUsageResult>;
}

const defaultTranslate: MetricsTranslate = (_key, fallback, params) => {
  if (params === undefined) return fallback;
  return fallback.replace(/\{(\w+)\}/g, (_match, name: string) => params[name] ?? '');
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type Outcome = { readonly body: Record<string, unknown> } | { readonly noApi: true } | MetricsFailure;

function outcomeOf(result: ApiResult<unknown>, translate: MetricsTranslate, signal?: AbortSignal): Outcome {
  if (result.status === 0) {
    if (signal?.aborted === true) return { error: '', errorCode: 'aborted', status: 0 };
    return {
      error: translate('log.error.unreachable', 'The cockpit hub is unreachable.'),
      errorCode: 'offline',
      status: 0,
    };
  }
  if (result.status === 401) {
    return {
      error: translate('log.error.unauthorized', 'Sign in required.'),
      errorCode: 'unauthorized',
      status: 401,
    };
  }
  if (result.status === 403) {
    return {
      error: translate('log.error.forbidden', 'Access denied.'),
      errorCode: 'forbidden',
      status: 403,
    };
  }
  const statusText = translate('log.error.status', 'The hub answered {status}.', { status: String(result.status) });
  // 200 with no JSON body is the SPA HTML shell answering an unmounted package route.
  if (result.data === undefined) {
    return result.ok ? { noApi: true } : { error: statusText, errorCode: 'status', status: result.status };
  }
  if (!isRecord(result.data)) {
    return {
      error: translate('log.error.response', 'The hub returned a response the cockpit could not read.'),
      errorCode: 'invalid-response',
      status: result.status,
    };
  }
  if (!result.ok) {
    return {
      error: result.error === '' ? statusText : result.error,
      errorCode: 'status',
      status: result.status,
    };
  }
  return { body: result.data };
}

/**
 * DOM-free metrics client bound strictly to the supplied host-scoped `request` transport.
 * Shared by Web and Native panels so paired-host requests never leak onto a default transport.
 */
export function createMetricsApi(options: CreateMetricsApiOptions): MetricsApi {
  const translate = options.translate ?? defaultTranslate;
  const client = options.createApiClient(routes, {
    scopes: ['host'],
    basePath: LOG_API_BASE_PATH,
    transport: options.request,
    sessionAddress: (sessionId) => ({ scope: 'session', workspaceId: '', sessionId }),
  });

  const noApiDetail = () =>
    translate(
      'log.error.noApi',
      'This cockpit is running a bundle without the log package API, so there are no metrics to read.',
    );

  return {
    async fetchMetrics(dimension, period, focus, signal) {
      const result = await client.host.metrics({
        query: {
          [METRICS_QUERY_PARAMS.dimension]: dimension,
          [METRICS_QUERY_PARAMS.period]: period,
          [METRICS_QUERY_PARAMS.focus]: focus === '' ? undefined : focus,
        },
        ...(signal === undefined ? {} : { signal }),
      });

      const outcome = outcomeOf(result, translate, signal);
      if ('errorCode' in outcome) return outcome;
      if ('noApi' in outcome) {
        return { report: { unavailable: 'no-api', detail: noApiDetail() } };
      }

      const report = parseMetricsResponse(outcome.body);
      if (report === undefined) {
        return {
          error: translate('log.error.report', 'The hub returned a report the cockpit could not read.'),
          errorCode: 'invalid-response',
          status: result.status,
        };
      }
      return { report };
    },

    async fetchIssues(focus, signal, window = {}) {
      const result = await client.host.issues({
        query: {
          [METRICS_QUERY_PARAMS.focus]: focus === '' ? undefined : focus,
          ...(window.startTime === undefined ? {} : { startTime: window.startTime }),
          ...(window.endTime === undefined ? {} : { endTime: window.endTime }),
        },
        ...(signal === undefined ? {} : { signal }),
      });

      const outcome = outcomeOf(result, translate, signal);
      if ('errorCode' in outcome) return outcome;
      if ('noApi' in outcome) {
        return { issues: { unavailable: 'no-api', detail: noApiDetail() } };
      }

      const issues = parseIssuesResponse(outcome.body);
      if (issues === undefined) {
        return {
          error: translate('log.error.issues', 'The hub returned issue details the cockpit could not read.'),
          errorCode: 'invalid-response',
          status: result.status,
        };
      }
      return { issues };
    },

    async fetchHostUsage(signal) {
      const result = await client.host.usage(signal === undefined ? {} : { signal });
      const outcome = outcomeOf(result, translate, signal);
      if ('errorCode' in outcome) return outcome;
      if ('noApi' in outcome) return { rows: [] };

      const rows = parseHostUsageResponse(outcome.body);
      if (rows === undefined) {
        return {
          error: translate('log.error.usage', 'The hub returned host usage data the cockpit could not read.'),
          errorCode: 'invalid-response',
          status: result.status,
        };
      }
      return { rows };
    },
  };
}
