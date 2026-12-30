import { messageType } from './browserRealtimeDefinitions';

/** The provider had no room for one more message. Only that message is lost, so the call goes on. */
const REFUSED_APPEND = 'too_many_pending_appends';

export function isRefusedAppend(value: unknown): boolean {
  if (messageType(value) !== 'error') return false;
  const { error } = value as { error?: unknown };
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === REFUSED_APPEND;
}
