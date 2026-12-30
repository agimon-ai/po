import { type PoDb, scopedNamespace } from '@agimon-ai/po-db';

import migrations from '../../../../../layers/automation/po-workflow/generated/migrations.sqlite';
import models from '../../../../../layers/automation/po-workflow/generated/models.sqlite';
import { PoDbWorkflowStoreService } from '../../../../../layers/automation/po-workflow/src/services/workflowStore';

/** The workflow store on its SQLite half only. The package's own test helper also loads PostgreSQL, which a Worker refuses. */
export async function openWorkflowStore({ db, now }: { db: PoDb; now?: () => number }) {
  const [{ ownerPackage, prefix, migrations: history }] = migrations;
  const namespace = db.namespace(prefix, { ownerPackage });
  await namespace.migrate(history, { sqlite: models });
  return PoDbWorkflowStoreService.attach({ namespace: scopedNamespace(namespace, db), now });
}
