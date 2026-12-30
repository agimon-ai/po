import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';

import { createPortableSessionMcpActivityStore } from './portable';
import { openActivityDatabase, type SessionMcpActivityHost } from './sync';

export type { SessionMcpActivityHost } from './sync';

export { sessionMcpPreview } from './calls';

export async function createSessionMcpActivityStore(
  stateDir: string,
  provider?: () => Promise<ScopedPoDbNamespace>,
  host?: SessionMcpActivityHost,
) {
  if (provider) return createPortableSessionMcpActivityStore(await provider());
  if (!host) throw new Error('Session MCP activity store requires an activityDb provider or injected host services.');
  const db = await openActivityDatabase(stateDir, host);
  try {
    const store = await createPortableSessionMcpActivityStore(db);
    return {
      ...store,
      async close() {
        await store.close();
        await db.close();
      },
    };
  } catch (error) {
    await db.close();
    throw error;
  }
}

export type SessionMcpActivityStore = Awaited<ReturnType<typeof createSessionMcpActivityStore>>;
