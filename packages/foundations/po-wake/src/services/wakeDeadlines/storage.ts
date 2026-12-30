import type { ModelQuery, ScopedPoDbTransaction } from '@agimon-ai/po-db';

import type { WakeModel } from './model';

export function storage(tx: ScopedPoDbTransaction): ModelQuery<WakeModel> {
  return tx.query<WakeModel>('wake');
}
