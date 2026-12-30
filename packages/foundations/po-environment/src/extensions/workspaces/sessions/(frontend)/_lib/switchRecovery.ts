import type { EnvironmentSwitchRequest } from '../../../../../types/environmentSettings';

const SWITCH_LOG_RANK = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60, none: 100 } as const;

function emitSwitchWarning(message: string): void {
  const raw = (globalThis as { __PO_LOG_LEVEL__?: unknown }).__PO_LOG_LEVEL__;
  const token = typeof raw === 'string' ? raw.trim().toLowerCase() : undefined;
  const min =
    token === 'trace' || token === 'all'
      ? 'trace'
      : token === 'debug'
        ? 'debug'
        : token === 'info'
          ? 'info'
          : token === 'warn' || token === 'warning'
            ? 'warn'
            : token === 'error'
              ? 'error'
              : token === 'fatal'
                ? 'fatal'
                : token === 'none' || token === 'silent' || token === 'off'
                  ? 'none'
                  : 'info';
  if (SWITCH_LOG_RANK.warn < SWITCH_LOG_RANK[min]) return;
  const sink = (globalThis as { console?: { warn?: (...args: unknown[]) => void; log?: (...args: unknown[]) => void } })
    .console;
  const fn = sink?.warn ?? sink?.log;
  if (typeof fn === 'function') fn.call(sink, message);
}

export interface SwitchRecovery {
  read(): string | null;
  write(value: string): void;
}
interface Pending extends EnvironmentSwitchRequest {
  id: string;
  recoveryScope: string;
  previous: string | null;
  created: number;
}
const maxAge = 24 * 60 * 60 * 1000;
function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 512 && !!value.trim();
}
function pending(value: unknown): Pending[] {
  if (!value || typeof value !== 'object') return [];
  const { id, recoveryScope, sessionId, requestId, expectedGeneration, profileId, previous, created } = value as Record<
    string,
    unknown
  >;
  if (
    !identifier(id) ||
    !identifier(recoveryScope) ||
    !identifier(sessionId) ||
    !identifier(requestId) ||
    !/^[a-z0-9]+-[a-z0-9]+-[a-z0-9]+$/u.test(requestId) ||
    typeof expectedGeneration !== 'number' ||
    !Number.isSafeInteger(expectedGeneration) ||
    expectedGeneration < 0 ||
    (profileId !== null && !identifier(profileId)) ||
    (previous !== null && !identifier(previous)) ||
    typeof created !== 'number' ||
    created > Date.now() ||
    created <= Date.now() - maxAge
  )
    return [];
  return [{ id, recoveryScope, sessionId, requestId, expectedGeneration, profileId, previous, created }];
}
export function unresolved(storage: SwitchRecovery): Pending[] {
  try {
    const text = storage.read();
    if (!text || text.length > 8192) return [];
    const rows: unknown = JSON.parse(text);
    return Array.isArray(rows) ? rows.slice(-16).flatMap(pending) : [];
  } catch {
    emitSwitchWarning('Could not read pending environment switch receipts.');
    return [];
  }
}
export function recordSwitch(
  storage: SwitchRecovery,
  id: string,
  recoveryScope: string,
  request: EnvironmentSwitchRequest,
  previous: string | null,
  remove: boolean,
) {
  try {
    const rows = unresolved(storage).filter(
      (row) => row.id !== id || row.recoveryScope !== recoveryScope || (remove && row.requestId !== request.requestId),
    );
    if (!remove) rows.push(...pending({ id, recoveryScope, ...request, previous, created: Date.now() }));
    while (rows.length > 16 || JSON.stringify(rows).length > 8192) rows.shift();
    storage.write(JSON.stringify(rows));
  } catch {
    emitSwitchWarning('Could not update pending environment switch receipts.');
  }
}
