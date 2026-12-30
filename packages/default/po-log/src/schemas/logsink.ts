import { sanitizeTelemetryAttributes } from '@agimon-ai/po-core/telemetry';
import {
  LOG_QUERY_INPUT_SCHEMAS,
  parseLogQueryInput,
  type LogQueryInputs,
  type LogQueryMethod,
  type LogQueryResults,
} from '@agimon-ai/po-logsink/queryContracts';
import { Type } from 'typebox';

export const LOGSINK_METHODS = [
  'status',
  'search',
  'agentIssues',
  'trace',
  'stats',
  'services',
  'metrics',
  'usage',
] as const satisfies readonly LogQueryMethod[];
export const LOGSINK_TOOL_NAMES = LOGSINK_METHODS.map(
  (method) => `logsink_${method.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)}`,
);

export interface LogsinkScope {
  kind: 'session' | 'history';
  sessionId?: string;
  startTime?: string;
  endTime?: string;
}

export interface LogsinkResponse<K extends LogQueryMethod> {
  scope: LogsinkScope;
  data: LogQueryResults[K];
}

/** The direct tools advertise the same schema the reader validates, plus Po's scope selector. */
export function logsinkParameters(method: LogQueryMethod) {
  const schema = LOG_QUERY_INPUT_SCHEMAS[method];
  return Type.Unsafe<Record<string, unknown>>({
    ...schema,
    properties: {
      ...(schema.properties as Record<string, unknown>),
      ...(method === 'status'
        ? {}
        : {
            scope: {
              type: 'string',
              enum: ['session', 'history'],
              description: 'Defaults to this session. History requires explicit startTime and endTime.',
            },
          }),
    },
  });
}

function invalidLogsinkArgs(message: string): Error {
  return Object.assign(new Error(message), { code: 'member/invalid_args', ran: false });
}

function formatQueryValidationError(method: LogQueryMethod, error: unknown): Error {
  if (
    error &&
    typeof error === 'object' &&
    'issues' in error &&
    Array.isArray((error as { issues?: unknown }).issues)
  ) {
    const issues = (error as { issues: Array<{ path?: readonly unknown[]; message?: unknown }> }).issues
      .map((issue) => {
        const path = Array.isArray(issue.path) && issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
        const message = typeof issue.message === 'string' ? issue.message : 'invalid value';
        return `${path}${message}`;
      })
      .join('; ');
    return invalidLogsinkArgs(`Invalid logsink.${method} arguments: ${issues || 'invalid input'}`);
  }
  const message = error instanceof Error ? error.message : String(error);
  return invalidLogsinkArgs(`Invalid logsink.${method} arguments: ${message}`);
}

function parseQuery<K extends LogQueryMethod>(method: K, query: Record<string, unknown>): LogQueryInputs[K] {
  try {
    return parseLogQueryInput(method, query);
  } catch (error) {
    throw formatQueryValidationError(method, error);
  }
}

export function parseLogsinkInput<K extends LogQueryMethod>(
  method: K,
  value: unknown,
  sessionId: string,
): { scope: LogsinkScope; input: LogQueryInputs[K] } {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw invalidLogsinkArgs('Log query input must be an object.');
  const { scope: requestedScope, ...query } = value as Record<string, unknown>;
  const storedSessionId = sanitizeTelemetryAttributes({ 'po.session.id': sessionId })['po.session.id'];
  if (typeof storedSessionId !== 'string') throw new Error('Log queries require a valid session identity.');
  if (method === 'status') {
    if (requestedScope !== undefined) throw invalidLogsinkArgs('status does not accept a scope.');
    return { scope: { kind: 'session', sessionId: storedSessionId }, input: parseQuery(method, query) };
  }
  const kind = requestedScope ?? 'session';
  if (kind !== 'session' && kind !== 'history') throw invalidLogsinkArgs('scope must be session or history.');
  if (kind === 'session') {
    if (query.sessionId !== undefined && query.sessionId !== sessionId && query.sessionId !== storedSessionId)
      throw invalidLogsinkArgs('Use explicit history scope to query another session.');
    query.sessionId = storedSessionId;
  } else if (typeof query.startTime !== 'string' || typeof query.endTime !== 'string') {
    throw invalidLogsinkArgs('History queries require explicit ISO startTime and endTime.');
  }
  const input = parseQuery(method, query);
  const filters = input as Record<string, unknown>;
  return {
    scope: {
      kind,
      ...(typeof filters.sessionId === 'string' ? { sessionId: filters.sessionId } : {}),
      ...(typeof filters.startTime === 'string' ? { startTime: filters.startTime } : {}),
      ...(typeof filters.endTime === 'string' ? { endTime: filters.endTime } : {}),
    },
    input,
  };
}
