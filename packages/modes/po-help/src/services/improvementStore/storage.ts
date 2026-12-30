import type { PortableQuery, ScopedPoDbTransaction } from '@agimon-ai/po-db';

import type { SelfImproveModel } from './model';

/** The common CRUD builders only. */
export function storage(tx: ScopedPoDbTransaction): Pick<PortableQuery<SelfImproveModel['sqlite']>, 'db' | 'tables'> {
  return tx.query<SelfImproveModel>('selfImprove');
}
