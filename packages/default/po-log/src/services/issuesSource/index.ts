import { createAsyncLogQueryReader, resolveGlobalLogQueryDbPath, resolveLogSinkInstance } from '@agimon-ai/po-logsink';

import type { IssuesQueryParams, IssuesSource, IssuesSourceOptions } from '../../types/issuesSource';
import { toReport } from './report';

/**
 * Agent-issue analysis over a per-request worker-backed read-only query reader.
 *
 * The running collector exposes no issues route over HTTP, so every query opens a
 * fresh `createAsyncLogQueryReader({ dbPath })` and closes it in `finally`. The 25s
 * timeout sits cleanly inside po-logsink's 30s worker ceiling and never leaves a
 * poisoned reader cached across requests.
 */

export const ISSUES_SOURCE_SUPPORTED = true;

const ISSUES_TIMEOUT_MS = 25_000;
const ISSUES_TIMEOUT_MESSAGE = 'The issues query timed out after 25 seconds.';

function resolveDbPath(options: IssuesSourceOptions): string {
  if (options.dbPath !== undefined) return options.dbPath;
  if (options.homeDirectory !== undefined) return resolveGlobalLogQueryDbPath(options.homeDirectory);
  const instance = resolveLogSinkInstance({
    env: options.env,
    cwd: options.cwd,
    packageName: options.packageName,
    serviceName: options.serviceName,
  });
  return instance.dbPath;
}

export function createIssuesSource(options: IssuesSourceOptions = {}): IssuesSource {
  return {
    supported: true,
    async query(params: IssuesQueryParams, signal?: AbortSignal) {
      signal?.throwIfAborted();
      if (options.cliRunner !== undefined) {
        return toReport(await options.cliRunner(params, signal));
      }

      const dbPath = resolveDbPath(options);
      const timeout = AbortSignal.timeout(ISSUES_TIMEOUT_MS);
      const combinedSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
      const reader = options.queryReaderFactory?.(dbPath) ?? createAsyncLogQueryReader({ dbPath });
      try {
        const raw = await reader.agentIssues(
          {
            limit: params.limit,
            ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
            ...(params.startTime === undefined ? {} : { startTime: params.startTime }),
            ...(params.endTime === undefined ? {} : { endTime: params.endTime }),
          },
          combinedSignal,
        );
        return toReport(raw);
      } catch (error) {
        if (timeout.aborted && signal?.aborted !== true) {
          throw new Error(ISSUES_TIMEOUT_MESSAGE, { cause: error });
        }
        throw error instanceof Error ? error : new Error(String(error), { cause: error });
      } finally {
        await reader.close();
      }
    },
  };
}
