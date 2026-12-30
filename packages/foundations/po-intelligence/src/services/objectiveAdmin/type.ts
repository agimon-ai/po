import type { PoPositionsService } from '@agimon-ai/po-core/hubChannel';

import type { ObjectiveBook } from '../objectiveBook/type';

export interface ObjectiveAdminOptions {
  readonly sessionId: string;
  readonly book: () => ObjectiveBook | undefined;
  readonly positions: () => PoPositionsService | undefined;
  /** Services that are not running on this host. */
  readonly missing?: () => readonly ('blockers' | 'reviewer')[];
  readonly translate?: (key: string, fallback: string, vars?: Record<string, string | number>) => string;
}
