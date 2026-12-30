import { PO_SESSION_ID_ENV, SUBAGENT_ROOT_SESSION_ENV } from '../../constants/session';
/** Session identity inherited by commands launched from a Pi session. */

/** Returns a usable inherited session id, failing closed on blank values. */
export function inheritedSessionId(env: Record<string, string | undefined> = {}): string | undefined {
  const value = env[PO_SESSION_ID_ENV]?.trim();
  return value ? value : undefined;
}

/** Returns the inherited Pi session id or fails closed outside a session. */
export function requiredSessionId(env: Record<string, string | undefined> = {}): string {
  const sessionId = inheritedSessionId(env);
  if (!sessionId) throw new Error(`${PO_SESSION_ID_ENV} is required for po-runner`);
  return sessionId;
}

/** Copy of po-core's `resolveRootSessionId`: the inherited subagent root, else the current session. */
export function resolveRootSessionId(
  currentSessionId: string,
  environment: Readonly<Record<string, string | undefined>>,
): string {
  const inherited = environment[SUBAGENT_ROOT_SESSION_ENV]?.trim();
  if (inherited) return inherited;
  const current = currentSessionId.trim();
  if (!current) throw new Error('A root session requires a non-empty current session id.');
  return current;
}
