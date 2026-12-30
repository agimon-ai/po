import { defineServiceContract } from './serverScope';

/** Session-scoped broker for bounded context rendered by optional Po packages. */
export const PO_CONTEXT_CONTRIBUTIONS_SERVICE = 'po/context-contributions';

export interface PoContextContribution {
  readonly source: string;
  readonly id: string;
  readonly label: string;
  readonly order: number;
  /** Returns provider-rendered, already-redacted text, or omits this contribution. */
  snapshot(): string | undefined;
  /** Bounded, redacted live data only. Omit empty state; throw or reject on read failure. */
  unstable_prompt?(): string | undefined | Promise<string | undefined>;
}

export interface PoContextContributionEntry {
  readonly source: string;
  readonly id: string;
  readonly label: string;
  readonly order: number;
  readonly text: string;
}

export interface PoContextContributionError {
  readonly source: string;
  readonly id: string;
  readonly label: string;
  readonly order: number;
  readonly message: string;
}

export interface PoContextContributionsSnapshot {
  readonly entries: readonly PoContextContributionEntry[];
  readonly errors: readonly PoContextContributionError[];
}

export interface PoContextContributionRegistration {
  /** Removes the contribution. Repeated disposal is a no-op. */
  dispose(): void;
}

export interface PoContextContributionsService {
  /** Fences registrations and snapshots against a replaced Po session. */
  readonly generation: string;
  register(contribution: PoContextContribution): PoContextContributionRegistration;
  snapshot(): PoContextContributionsSnapshot;
  /** Full live state, not a delta. An empty list clears previous state. Failed reads reject the snapshot. */
  unstablePromptSnapshot(): Promise<readonly { readonly id: string; readonly text: string }[]>;
}

export const PO_CONTEXT_CONTRIBUTIONS_CONTRACT = defineServiceContract<PoContextContributionsService>()(
  PO_CONTEXT_CONTRIBUTIONS_SERVICE,
  {
    scope: 'session',
    description: 'Contribute and list the context blocks a session adds to its model prompt.',
  },
);
