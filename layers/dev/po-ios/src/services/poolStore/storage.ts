import type { ModelQuery, ScopedPoDbTransaction } from '@agimon-ai/po-db';

import type { IosModel } from './model';

export function storage(tx: ScopedPoDbTransaction): ModelQuery<IosModel> {
  return tx.query<IosModel>('ios');
}
