import type { PoAppliedProfileIdentity } from '@agimon-ai/po-core/hubChannel';

import type { InitialProfileWarning } from '../../../../../services/profileResolution/type';

export interface ProfilePresentation {
  readonly profile: string;
  readonly name?: string;
  readonly icon?: string;
}

/**
 * Session bookkeeping the session root owns and its hooks, commands and routes read through the root value.
 */
export interface ProfileSessionState {
  /** True once `session_start` journaled the first identity marker; earlier selections are not journaled. */
  started: boolean;
  translate?: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;
  /** The profile and presentation last journaled as an identity marker. Absent means nothing was journaled yet. */
  journaled?: { readonly profile: string | undefined; readonly name?: string; readonly icon?: string };
  /** Proven applied owner identity for the active session selection. */
  appliedOwner?: PoAppliedProfileIdentity;
  /** Latest verified presentation (displayName/icon) for the active session selection. */
  currentPresentation?: ProfilePresentation;
  /** True when a reconciled identity update arrived before `session_start` completed. */
  pendingIdentitySync: boolean;
  /** True when the user explicitly selected no profile (`/profile none` or API clear). */
  pendingExplicitClear: boolean;
  /** Monotonic token bumped on every selection application to fence async reconciliation. */
  appliedSelectionToken: number;
  /** Non-poisoning serial queue for identity journal appends. */
  enqueueJournal: (work: () => Promise<void>) => Promise<void>;
  /** Why the session started without the profile it was meant to have, until the notice is shown. */
  warning?: InitialProfileWarning;
  /** True once the warning was shown, so it appears exactly once. */
  warned: boolean;
}

function createJournalQueue(): (work: () => Promise<void>) => Promise<void> {
  let tail: Promise<void> = Promise.resolve();
  return (work: () => Promise<void>): Promise<void> => {
    const next = tail.then(work, work);
    tail = next.catch(() => undefined);
    return next;
  };
}

export function createProfileSessionState(): ProfileSessionState {
  return {
    started: false,
    warned: false,
    pendingIdentitySync: false,
    pendingExplicitClear: false,
    appliedSelectionToken: 0,
    enqueueJournal: createJournalQueue(),
  };
}
