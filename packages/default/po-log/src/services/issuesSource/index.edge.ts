import { LOCAL_LOG_HISTORY_UNAVAILABLE_MESSAGE } from '../../constants/telemetry';
import type { IssuesSource, IssuesSourceOptions } from '../../types/issuesSource';
import { toReport } from './report';

export const ISSUES_SOURCE_SUPPORTED = false;

/** The collector has no issues HTTP route, so edge hosts need an explicitly supplied query transport. */
export function createIssuesSource(options: IssuesSourceOptions = {}): IssuesSource {
  return {
    supported: options.cliRunner !== undefined,
    async query(params, signal) {
      signal?.throwIfAborted();
      if (!options.cliRunner) throw new Error(LOCAL_LOG_HISTORY_UNAVAILABLE_MESSAGE);
      return toReport(await options.cliRunner(params, signal));
    },
  };
}
