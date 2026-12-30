import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import { onTestFinished } from 'vitest';

import { replayDatabase } from './replayDatabase';

export async function positionDatabase(): Promise<ScopedPoDbNamespace> {
  const connection = await replayDatabase();
  onTestFinished(connection.close);
  return connection;
}
