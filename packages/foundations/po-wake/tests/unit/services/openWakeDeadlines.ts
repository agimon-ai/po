import type { PoDb } from '@agimon-ai/po-db';
import { scopedNamespace } from '@agimon-ai/po-db/testing';

import migrations, { models } from '../../../generated/migrations';
const [migration] = migrations;
import { bindWakeDeadlines } from '../../../src/services/wakeDeadlines';

export async function openWakeDeadlines(db: PoDb) {
  const namespace = db.namespace(migration.prefix, { ownerPackage: '@agimon-ai/po-wake' });
  await namespace.migrate(migration.migrations, models);
  return bindWakeDeadlines(scopedNamespace(namespace));
}
