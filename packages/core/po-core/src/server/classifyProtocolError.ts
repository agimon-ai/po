export type ProtocolFailureKind =
  | 'busy'
  | 'cancelled'
  | 'forbidden'
  | 'invalid_request'
  | 'not_found'
  | 'not_ready'
  | 'timeout'
  | 'unavailable'
  | 'unclassified';

const PROTOCOL_ERROR_CODE_KINDS: Readonly<Record<string, ProtocolFailureKind>> = {
  busy: 'busy',
  cancelled: 'cancelled',
  canceled: 'cancelled',
  abort_err: 'cancelled',
  aborted: 'cancelled',
  forbidden: 'forbidden',
  eacces: 'forbidden',
  eperm: 'forbidden',
  invalid_request: 'invalid_request',
  invalid_argument: 'invalid_request',
  validation_error: 'invalid_request',
  not_found: 'not_found',
  enoent: 'not_found',
  not_ready: 'not_ready',
  po_startup_not_ready: 'not_ready',
  unavailable: 'unavailable',
  reloading: 'unavailable',
  econnrefused: 'unavailable',
  econnreset: 'unavailable',
  timeout: 'timeout',
  etimedout: 'timeout',
  deadline_exceeded: 'timeout',
};

const PROTOCOL_ERROR_NAME_KINDS: Readonly<Record<string, ProtocolFailureKind>> = {
  AbortError: 'cancelled',
  OperationCancelledError: 'cancelled',
  TimeoutError: 'timeout',
  PluginRetiredError: 'unavailable',
  PluginShutdownTimeoutError: 'timeout',
  PoHeadlessStartupReadinessError: 'not_ready',
  PoHeadlessToolBusyError: 'busy',
  PoHubParentUnavailableError: 'unavailable',
  PolicyDeniedError: 'forbidden',
  PoProtocolValidationError: 'invalid_request',
  ScopeViolationError: 'forbidden',
  ServiceUnavailableError: 'unavailable',
};

// Map only fixed internal messages to safe category tokens; never emit raw message text.
const PROTOCOL_STATIC_MESSAGE_KINDS: Readonly<Record<string, ProtocolFailureKind>> = {
  'Headless capabilities are not installed.': 'not_ready',
  'Headless dispatch is blocked until selection is coherently applied': 'not_ready',
  'The session is busy. Message not appended.': 'busy',
  'An operation is already running. Wait for it to finish, then try again.': 'busy',
  'Switch compaction cancelled.': 'cancelled',
  'Could not abort the cancelled prompt.': 'cancelled',
  'Invalid forwarded plugin call.': 'invalid_request',
  'Invalid forwarded client metadata.': 'invalid_request',
  'Nested forwarding is not supported.': 'invalid_request',
  'Invalid rewind identity': 'invalid_request',
  'The selected message is not in the active session tree.': 'not_found',
  'Home read is unavailable.': 'unavailable',
};

export function classifyProtocolError(error: unknown, seen = new Set<object>(), depth = 0): ProtocolFailureKind {
  if (depth > 4 || !error || typeof error !== 'object' || seen.has(error)) return 'unclassified';
  seen.add(error);
  const record = error as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown };
  if (typeof record.code === 'string') {
    const code = record.code.toLowerCase();
    if (Object.hasOwn(PROTOCOL_ERROR_CODE_KINDS, code)) return PROTOCOL_ERROR_CODE_KINDS[code]!;
  }
  if (typeof record.name === 'string' && Object.hasOwn(PROTOCOL_ERROR_NAME_KINDS, record.name)) {
    return PROTOCOL_ERROR_NAME_KINDS[record.name]!;
  }
  if (typeof record.message === 'string' && Object.hasOwn(PROTOCOL_STATIC_MESSAGE_KINDS, record.message)) {
    return PROTOCOL_STATIC_MESSAGE_KINDS[record.message]!;
  }
  if (record.cause !== undefined) return classifyProtocolError(record.cause, seen, depth + 1);
  return 'unclassified';
}
