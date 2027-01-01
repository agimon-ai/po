import type { LoginFlowSnapshot } from '../../types/auth';
import { defaultHostId } from './hostIdentity';

// providerAuth assigns a random UUIDv4 lookup key, independent of OAuth state and credentials.
const flowPointer = (value: string | null) =>
  typeof value === 'string'
    ? (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.exec(value)?.[0] ?? null)
    : null;

/** Tab-local pointer only. The host remains authoritative for prompts and completion. */
export function onboardingLogin(flow?: LoginFlowSnapshot | null): string | null {
  try {
    const key = 'po.onboarding.oauth.' + (defaultHostId() ?? 'local');
    if (flow === undefined) return flowPointer(sessionStorage.getItem(key));
    const pointer = flow?.type === 'oauth' && flow.status === 'running' ? flowPointer(flow.id) : null;
    if (pointer) sessionStorage.setItem(key, pointer);
    else sessionStorage.removeItem(key);
  } catch {
    // Private browsing may disable storage. The live flow still works.
  }
  return null;
}
