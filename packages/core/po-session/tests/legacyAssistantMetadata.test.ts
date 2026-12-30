import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createSession } from '@agimon-ai/po-agent';
import { parseStoredAssistant } from '@agimon-ai/po-core/hubChannel';
import { DURABLE_BACKGROUND_CONTEXT as context, createNodePlatform } from '@agimon-ai/po-host-node';
import { SessionMetadataDoc } from '@agimon-ai/po-persist';
import { describe, expect, it } from 'vitest';

import { parseRecord } from '../src/services/openSessionRegistry/openSessionRecords';

// po-assistant-terminology: ignore - these fixtures pin the persisted legacy keys `bot` and `botRevision`
describe('legacy trusted assistant metadata', () => {
  it('loads a v1 po.session.metadata document carrying the legacy marker keys', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'po-legacy-assistant-'));
    try {
      const sessions = createNodePlatform({ sessionsRoot: path.join(directory, 'sessions') }).sessions;
      const write = async (sessionId: string, patch: Record<string, unknown>, drop: readonly string[] = []) => {
        const writer = await sessions.open({ sessionId }, context);
        await createSession(writer.storage).commit(async (tx) => {
          const doc = (await tx.doc(SessionMetadataDoc)) as Record<string, unknown>;
          Object.assign(doc, patch);
          for (const key of drop) delete doc[key];
        }, context);
        await writer.release(context);
      };
      const read = async (sessionId: string) => {
        const storage = await sessions.openReadOnly(sessionId, context);
        return createSession(storage).snapshot(SessionMetadataDoc, context);
      };
      await write('trusted', { name: 'Trusted', bot: { wakePeriodMs: 60 * 60 * 1000 }, botRevision: 3 });
      // A document written before the marker existed has neither key.
      await write('older', { name: 'Older' }, ['bot', 'botRevision']);
      const trusted = await read('trusted');
      expect(trusted).toMatchObject({ name: 'Trusted', bot: { wakePeriodMs: 3_600_000 }, botRevision: 3 });
      expect(parseStoredAssistant(trusted?.bot)).toEqual({ wakePeriodMs: 3_600_000 });
      const older = await read('older');
      expect(older?.name).toBe('Older');
      expect(parseStoredAssistant(older?.bot)).toBeUndefined();
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('loads legacy open session records with and without the marker', () => {
    const base = { workspaceId: 'w', cwd: '/repo', name: 'S', createdAt: 'now' };
    const records = [
      { ...base, sessionId: 'trusted', bot: { wakePeriodMs: 3_600_000 }, botRevision: 2 },
      { ...base, sessionId: 'ordinary' },
      { ...base, sessionId: 'removed', botRevision: 4 },
    ].map((value) => parseRecord(value, path.isAbsolute)!);
    expect(records.find((record) => record.sessionId === 'trusted')).toMatchObject({
      bot: { wakePeriodMs: 3_600_000 },
      botRevision: 2,
    });
    expect(records.find((record) => record.sessionId === 'removed')).toEqual({
      ...base,
      sessionId: 'removed',
      botRevision: 4,
    });
    expect(records.find((record) => record.sessionId === 'ordinary')).not.toHaveProperty('bot');
  });
});
