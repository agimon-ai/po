import type { PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { forModel, trimToolText } from '@agimon-ai/po-core/toolOutput';
import type { LogQueryReader } from '@agimon-ai/po-logsink';
import {
  normalizeLogSearch,
  type LogQueryInputs,
  type LogQueryMethod,
  type LogQueryResults,
} from '@agimon-ai/po-logsink/queryContracts';

import type { RetainedLogQueries } from '../../schemas/logQueryContract';
import {
  LOGSINK_METHODS,
  LOGSINK_TOOL_NAMES,
  logsinkParameters,
  parseLogsinkInput,
  type LogsinkResponse,
} from '../../schemas/logsink';
import {
  clampLinkedIssueLimit,
  normalizeLinkedIssueWindow,
  projectLinkedIssueSummary,
  unavailableLinkedIssueSummary,
  type LinkedIssueSummaryInput,
  type LinkedIssueSummaryReport,
} from '../linkedIssueSummary';
import { createLogQuerySource } from '../logQuerySource';
import { joinUsageReport, usagePackageTargets, type UsageInventorySnapshot } from '../logsinkUsage';

const DESCRIPTIONS: Record<LogQueryMethod, string> = {
  status: 'Check whether retained Log Sink data is available without starting a collector.',
  search:
    'Search retained logs with structured filters and optional FTS text. Defaults to newest first over 24 hours. Set includeTotal for an exact count.',
  agentIssues: 'Aggregate captured agent failures, then inspect bounded issue samples and coverage.',
  trace: 'Read a bounded chronological trace within the selected session or history scope.',
  stats: 'Aggregate retained log statistics within the selected scope.',
  services: 'List services with retained records within the selected scope.',
  metrics: 'Inspect captured token usage, tool turn costs, and failure metrics.',
  usage: 'List unified tool, code-mode method, and skill usage joined with available inventory.',
};

export interface LogsinkOptions {
  sessionId: string;
  homeDirectory?: string;
  authorize(signal?: AbortSignal): AbortSignal;
  retained?: () => RetainedLogQueries | undefined;
  createReader?: () => LogQueryReader;
  inventory?: () => UsageInventorySnapshot | undefined;
}

export function createLogsinkOperations(options: LogsinkOptions) {
  return {
    sessionId: options.sessionId,
    async read<K extends LogQueryMethod>(
      method: K,
      value: unknown = {},
      inputSignal?: AbortSignal,
    ): Promise<LogsinkResponse<K>> {
      const active = options.authorize(inputSignal);
      const now = Date.now();
      const callerDeadline = (inputSignal as (AbortSignal & { deadlineAt?: number }) | undefined)?.deadlineAt;
      const timeout = Math.min(25000, (callerDeadline ?? Infinity) - now);
      if (!(timeout > 0)) throw new DOMException('Log query timed out.', 'TimeoutError');
      const signal = Object.assign(
        AbortSignal.any([active, ...(inputSignal ? [inputSignal] : []), AbortSignal.timeout(Math.ceil(timeout))]),
        { deadlineAt: now + timeout },
      );
      const parsed = parseLogsinkInput(method, value, options.sessionId);
      signal.throwIfAborted();
      const retained = options.retained?.();
      if (retained) {
        if (retained.sessionId !== options.sessionId || (parsed.scope.kind === 'history' && retained.history !== true))
          throw new Error('Log query scope is not authorized.');

        if (!Number.isSafeInteger(retained.retentionMs) || retained.retentionMs <= 0 || retained.retentionMs > now)
          throw new Error('Invalid log retention policy.');
      }
      const search =
        method === 'search' ? normalizeLogSearch(parsed.input as LogQueryInputs['search'], now) : undefined;
      if (search) {
        Object.assign(parsed.input, search);
        Object.assign(parsed.scope, { startTime: search.startTime, endTime: search.endTime });
      }
      if (retained) {
        const start = Math.max(
          now - retained.retentionMs,
          parsed.scope.startTime ? Date.parse(parsed.scope.startTime) : 0,
        );
        const end = Math.min(now, parsed.scope.endTime ? Date.parse(parsed.scope.endTime) : now);
        if (start > end && search) {
          // Keep the requested window rather than inventing an inclusive boundary.
          const { startTime, endTime, limit, offset } = search;
          const data: LogQueryResults['search'] = {
            mode: search.query ? 'fts' : 'filter',
            count: 0,
            results: [],
            truncated: false,
            ...(search.includeTotal ? { total: 0 } : {}),
            window: { startTime, endTime },
            pagination: { limit, offset, hasMore: false, nextOffset: null },
          };
          return { scope: parsed.scope, data: data as LogQueryResults[K] };
        }
        if (!(start <= end)) throw new Error('Query is outside the retained log window.');
        const window = { startTime: new Date(start).toISOString(), endTime: new Date(end).toISOString() };
        Object.assign(parsed.scope, window);
        if (method !== 'status') Object.assign(parsed.input, window);
      }
      const reader =
        !retained && options.createReader
          ? options.createReader()
          : createLogQuerySource(options.homeDirectory, retained, parsed.scope);
      let report: LogsinkResponse<K>;
      try {
        let data: LogQueryResults[K];
        if (method === 'status') {
          data = (await reader.status(signal)) as LogQueryResults[K];
        } else if (method === 'usage') {
          const usageInput = parsed.input as LogQueryInputs['usage'];
          const { package: _pkg, limit: _limit, offset: _offset, ...readerInput } = usageInput;
          const inventory = options.inventory?.();
          const targets = usagePackageTargets(usageInput, inventory);
          if (targets?.types.length) readerInput.type = targets.types;
          const observedItems: LogQueryResults['usage']['items'] = [];
          let observed: LogQueryResults['usage'] | undefined;
          let observedTruncated = false;
          let databaseMissing = false;
          let nextOffset: number | null = 0;
          const MAX_USAGE_FETCH_PAGES = 10;
          const PAGE_LIMIT = 1000;
          try {
            for (let page = 0; page < MAX_USAGE_FETCH_PAGES && nextOffset !== null; page += 1) {
              const response = await reader.usage(
                { ...readerInput, limit: targets?.ids.size === 0 ? 1 : PAGE_LIMIT, offset: nextOffset },
                signal,
              );
              observed = response;
              if (targets) {
                for (const item of response.items) {
                  if (targets.ids.delete(item.id)) observedItems.push(item);
                }
                // Always request one page for database availability and observedEvents.
                if (!targets.ids.size) break;
              } else observedItems.push(...response.items);
              nextOffset = response.pagination.hasMore ? response.pagination.nextOffset : null;
              if (page === MAX_USAGE_FETCH_PAGES - 1 && nextOffset !== null) {
                observedTruncated = true;
              }
            }
          } catch (error) {
            if (error && typeof error === 'object' && 'code' in error && error.code === 'missing-database') {
              databaseMissing = true;
            } else {
              throw error;
            }
          }
          data = joinUsageReport({
            input: usageInput,
            observed,
            observedItems,
            observedTruncated,
            databaseMissing,
            inventory,
          }) as LogQueryResults[K];
        } else {
          data = await (
            reader[method] as (input: LogQueryInputs[K], signal: AbortSignal) => Promise<LogQueryResults[K]>
          )(parsed.input, signal);
        }
        report = JSON.parse(JSON.stringify({ scope: parsed.scope, data })) as LogsinkResponse<K>;
      } finally {
        await reader.close();
      }
      signal.throwIfAborted();
      options.authorize(inputSignal);
      if (retained && options.retained?.() !== retained) throw new Error('Log query binding changed.');
      return report;
    },
    async linkedIssueSummary(value: unknown = {}, inputSignal?: AbortSignal): Promise<LinkedIssueSummaryReport> {
      const active = options.authorize(inputSignal);
      const signal = AbortSignal.any([active, AbortSignal.timeout(25000)]);
      const input =
        value && typeof value === 'object' && !Array.isArray(value) ? (value as LinkedIssueSummaryInput) : {};
      const nowMs = Date.now();
      const window = normalizeLinkedIssueWindow({ startTime: input.startTime, endTime: input.endTime }, nowMs);
      const limit = clampLinkedIssueLimit(input.limit);
      const scopeKind = input.scope === 'history' ? 'history' : 'session';
      const queryInput: Record<string, unknown> = {
        ...input,
        scope: scopeKind,
        startTime: window.startTime,
        endTime: window.endTime,
        limit: Math.min(limit * 4, 100),
      };
      const baseScope = {
        kind: scopeKind as 'session' | 'history',
        ...(scopeKind === 'session' ? { sessionId: options.sessionId } : {}),
        startTime: window.startTime,
        endTime: window.endTime,
      };
      let response: LogsinkResponse<'agentIssues'>;
      try {
        response = await this.read('agentIssues', queryInput, signal);
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'missing-database') {
          return unavailableLinkedIssueSummary(baseScope, 'missing-database');
        }
        throw error;
      }
      signal.throwIfAborted();
      options.authorize(inputSignal);
      return projectLinkedIssueSummary({
        scope: {
          kind: response.scope.kind,
          ...(response.scope.sessionId ? { sessionId: response.scope.sessionId } : {}),
          startTime: response.scope.startTime ?? window.startTime,
          endTime: response.scope.endTime ?? window.endTime,
        },
        authorizedSessionId: response.scope.sessionId,
        report: response.data,
        limit,
        nowMs,
      });
    },
  };
}

export type LogsinkOperations = ReturnType<typeof createLogsinkOperations>;

const LOGSINK_MODEL_MAX_CHARS = 32_768;

export function createLogsinkTool(method: LogQueryMethod, operations?: LogsinkOperations): PoHeadlessTool {
  if (!operations) throw new Error('Log Sink tools require a session host.');
  return {
    name: LOGSINK_TOOL_NAMES[LOGSINK_METHODS.indexOf(method)]!,
    effect: 'read',
    description: `${DESCRIPTIONS[method]} Defaults to this session. Cross-session workflow analysis requires scope: history and explicit startTime/endTime.`,
    parameters: logsinkParameters(method),
    async execute(_toolCallId, input, signal, _onUpdate, context) {
      const report = await operations.read(method, input, signal);
      const raw = JSON.stringify(report);
      if (!forModel(context)) {
        return { content: [{ type: 'text', text: raw }], details: report };
      }
      const bounded = trimToolText({ text: raw, maxChars: LOGSINK_MODEL_MAX_CHARS, retain: 'head-tail' });
      return {
        content: [{ type: 'text', text: bounded.text }],
        details: bounded.truncated
          ? { ...report, truncated: true, omittedBytes: bounded.omittedBytes, omittedLines: bounded.omittedLines }
          : report,
      };
    },
  };
}
