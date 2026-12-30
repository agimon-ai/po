import { t } from '@agimon-ai/po-core/web';
import { Store } from '@tanstack/store';

import { dashboardLogger } from '../lib/dashboardLogger';
import {
  LOCAL_PIN_SCOPE,
  parseSessionPinsPayload,
  serializeSessionPinsPayload,
  SESSION_PINS_STORAGE_KEY,
  updatePinnedScopes,
} from '../lib/sessionRailModel';
import { traceStore } from '../lib/uiTrace';
import type { AccountState } from './accountStore';

export interface SessionPinsState {
  readonly scopes: Readonly<Record<string, readonly string[]>>;
  readonly error?: string;
}

const EMPTY_PINS: readonly string[] = [];

function browserStorage(): Storage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

function readSessionPins(): Readonly<Record<string, readonly string[]>> {
  try {
    return parseSessionPinsPayload(browserStorage()?.getItem(SESSION_PINS_STORAGE_KEY));
  } catch (error) {
    dashboardLogger.warn('Could not read pinned sessions from storage:', { error });
    return {};
  }
}

export const sessionPinsStore = traceStore('sessionPins', new Store<SessionPinsState>({ scopes: readSessionPins() }));

/** Derives the personal pin scope key from account state; null while an account bridge is still unresolved. */
export function pinScopeKeyForAccount(account: Pick<AccountState, 'checked' | 'draftOwnerKey'>): string | null {
  if (!account.checked) return null;
  return account.draftOwnerKey ?? LOCAL_PIN_SCOPE;
}

/** Ordered pinned session IDs (newest pin first) for the given scope, or an empty list when unresolved. */
export function pinnedIdsForScope(state: SessionPinsState, scopeKey: string | null): readonly string[] {
  if (scopeKey === null) return EMPTY_PINS;
  return Object.hasOwn(state.scopes, scopeKey) ? (state.scopes[scopeKey] ?? EMPTY_PINS) : EMPTY_PINS;
}

/** Pins or unpins one session ID in `scopeKey`. Keeps prior state and returns `{ error }` if storage write fails. */
export function setSessionPin(
  scopeKey: string | null,
  sessionId: string,
  pinned: boolean,
): { error: string } | undefined {
  if (scopeKey === null) {
    const error = t('webDashboard.pinned.accountPending', 'Account sign-in is still loading. Try again in a moment.');
    sessionPinsStore.setState((state) => ({ ...state, error }));
    return { error };
  }
  const id = sessionId.trim();
  if (!id) return undefined;
  const previousScopes = sessionPinsStore.state.scopes;
  const nextScopes = updatePinnedScopes(previousScopes, scopeKey, id, pinned);
  try {
    const storage = browserStorage();
    if (!storage) throw new Error('Storage unavailable');
    storage.setItem(SESSION_PINS_STORAGE_KEY, serializeSessionPinsPayload(nextScopes));
  } catch {
    const error = t('webDashboard.pinned.saveFailed', 'Could not save pinned sessions on this device.');
    sessionPinsStore.setState(() => ({ scopes: previousScopes, error }));
    return { error };
  }
  sessionPinsStore.setState(() => ({ scopes: nextScopes }));
  return undefined;
}

/** Prunes an explicitly deleted session ID from `scopeKey` without touching storage if it was not pinned. */
export function pruneDeletedSessionPin(scopeKey: string | null, sessionId: string): void {
  if (scopeKey === null) return;
  const current = pinnedIdsForScope(sessionPinsStore.state, scopeKey);
  if (!current.includes(sessionId)) return;
  const nextScopes = updatePinnedScopes(sessionPinsStore.state.scopes, scopeKey, sessionId, false);
  try {
    browserStorage()?.setItem(SESSION_PINS_STORAGE_KEY, serializeSessionPinsPayload(nextScopes));
  } catch (error) {
    dashboardLogger.warn('Could not prune deleted session pin:', { error });
    return;
  }
  sessionPinsStore.setState((state) => ({ ...state, scopes: nextScopes }));
}

/** Clears the inline save error without changing saved pins. */
export function clearSessionPinError(): void {
  if (sessionPinsStore.state.error === undefined) return;
  sessionPinsStore.setState((state) => ({ scopes: state.scopes }));
}

/** Re-reads persisted pins from localStorage (used by tests and storage resets). */
export function reloadSessionPinsFromStorage(): void {
  sessionPinsStore.setState(() => ({ scopes: readSessionPins() }));
}
