import type { Proposal } from '../reconciliation';

/** All gains and costs use the same integer utility unit, relative to doing nothing. */
export interface ActionForecast {
  readonly proposal: Proposal;
  /** Net gain in each joint scenario, in the same order as weights. */
  readonly gains: readonly number[];
  /** Maximum loss outside the scenarios. Null means no defensible bound. */
  readonly unknownLoss: number | null;
}

export interface EvidenceForecast {
  readonly id: string;
  readonly kind: 'observe' | 'wait' | 'ask';
  /** Equal signals mean indistinguishable evidence, NOT necessarily equal world states. */
  readonly signals: readonly string[];
  /** Cost paid in every world, including time and interruption. */
  readonly cost: number;
  /** Additional loss from probing in an unmodelled world, excluding cost and any later action. */
  readonly unknownLoss: number | null;
}

/** Supply only options permitted by the caller. Weights and utility inputs are safe integers. */
export interface DelayedDecisionInput {
  readonly intent: number;
  /** Positive relative masses of mutually exclusive joint scenarios, not votes from calls. */
  readonly weights: readonly number[];
  /** Nonnegative mass reserved for an arbitrary outcome outside the model. */
  readonly unknownWeight: number;
  readonly actions: readonly ActionForecast[];
  readonly probes: readonly EvidenceForecast[];
}

export interface DelayedDecisionResult {
  /** All strictly beneficial maximizers. Empty means abstain. Array order is not priority. */
  readonly best: readonly { readonly kind: 'act' | EvidenceForecast['kind']; readonly id: string }[];
  /** Worst-case expected gain relative to abstention. Rounded only for display. */
  readonly value: number;
}
