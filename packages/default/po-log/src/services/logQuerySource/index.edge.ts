import type { LogQueryReader } from '@agimon-ai/po-logsink';

import type { RetainedLogQueries } from '../../schemas/logQueryContract';
import type { LogsinkScope } from '../../schemas/logsink';

/** Never fall back to local SQLite or an unscoped collector on a Worker. */
export function createLogQuerySource(
  _homeDirectory?: string,
  retained?: RetainedLogQueries,
  scope?: LogsinkScope,
): LogQueryReader {
  if (!retained || !scope?.startTime || !scope.endTime)
    throw new Error('Retained log queries require a session binding.');
  return retained.open(Object.freeze({ ...scope }));
}
