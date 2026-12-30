import type { LoginFlowSnapshot } from '../../types/auth';
import { defaultHostId } from './hostIdentity';

/** Tab-local pointer only. The host remains authoritative for prompts and completion. */
export function onboardingLogin(flow?: LoginFlowSnapshot | null): string | null {
  try {
    const key = 'po.onboarding.oauth.' + (defaultHostId() ?? 'local');
    if (flow === undefined) return sessionStorage.getItem(key);
    if (flow?.type === 'oauth' && flow.status === 'running') sessionStorage.setItem(key, flow.id);
    else sessionStorage.removeItem(key);
  } catch {
    // Private browsing may disable storage. The live flow still works.
  }
  return null;
}
