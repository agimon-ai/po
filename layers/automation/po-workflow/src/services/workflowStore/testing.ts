import { testNamespace } from '@agimon-ai/po-db/testing';

import { PoDbWorkflowStoreService } from '.';
import migrations, { models } from '../../../generated/migrations';

type TestDatabase = Parameters<typeof testNamespace>[0];

export function workflowNamespace(db: TestDatabase) {
  return testNamespace(db, migrations[0], models);
}
export async function openWorkflowStore({ db, now }: { db: TestDatabase; now?: () => number }) {
  return PoDbWorkflowStoreService.attach({ namespace: await workflowNamespace(db), now });
}
