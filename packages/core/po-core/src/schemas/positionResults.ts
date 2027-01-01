import { defineServiceContract } from './serverScope';

/** One objective of a position. Its proven number is absent while unknown, never zero. */
export interface PoPositionObjective {
  readonly measure: string;
  readonly unit: string;
  readonly target: number;
  readonly value?: number;
}

export interface PoPositionResult {
  readonly measurementUnavailable?: number;
  readonly positionId: string;
  readonly health: 'blocked' | 'falling' | 'unknown' | 'steady';
  /** The objective that needs a look first. Numbers of different objectives are never added together. */
  readonly objective?: PoPositionObjective;
  /** How many more objectives the position has. */
  readonly more?: number;
}

/** A problem the owner's rules say to tell them about at once. It carries no number and no assistant text. */
export interface PoPositionAlert {
  readonly alertId: string;
  readonly positionId: string;
  readonly kind: 'missed' | 'falling' | 'blocked';
  /** Re-checked before a deferred delivery; false or a thrown error drops the alert. */
  readonly stillValid?: () => boolean;
}

export interface PoPositionResultsService {
  /** Business data of every position on this host. Show it to the host owner only. Rejects while it cannot be read. */
  read(): Promise<readonly PoPositionResult[]>;
  /** Called after a number, a health or an objective changed. */
  onChanged(listener: () => void): () => void;
  /** Called once for each new problem. Tell the host owner only. Absent on an older provider. */
  onAlert?(listener: (alert: PoPositionAlert) => void): () => void;
}

export const PO_POSITION_RESULTS_SERVICE = 'po/position-results';

export const PO_POSITION_RESULTS_CONTRACT = defineServiceContract<PoPositionResultsService>()(
  PO_POSITION_RESULTS_SERVICE,
  {
    scope: 'host',
    description: 'Read the objective, proven number and health of each org chart position, for the host owner.',
  },
);
