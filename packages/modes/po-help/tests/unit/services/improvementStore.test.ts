import type { PoImprovementProposal } from '@agimon-ai/po-core/help';
import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { createTestPoDb, scopedNamespace } from '@agimon-ai/po-db/testing';
import { afterEach, describe, expect, it } from 'vitest';

import migrations, { models } from '../../../generated/migrations';
const [contribution] = migrations;
import {
  createImprovementStore,
  IMPROVEMENT_API_DIFF_LIMIT,
  readImprovementProposals,
} from '../../../src/services/improvementStore';

const proposal = (index: number, extra: Partial<PoImprovementProposal> = {}): PoImprovementProposal => ({
  proposalId: `p${String(index).padStart(4, '0')}`,
  sessionId: index % 2 ? 'odd' : 'even',
  target: 'skill',
  path: '.po/skills/a/SKILL.md',
  gap: 'g',
  rationale: 'r',
  verification: 'v',
  state: 'pending',
  beforeHash: '',
  afterSha256: 'h',
  diff: '+x\n',
  createdAt: new Date(1_000_000 + index).toISOString(),
  outcomes: [],
  ...extra,
});

describe.each([
  { dialect: 'sqlite', open: () => createTestPoDb() },
  { dialect: 'postgres', open: async () => createTestPoDb(await openPgliteConnection()) },
])('improvement store on $dialect', { timeout: 30_000 }, ({ open }) => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });
  async function openStore(retention?: number) {
    const db = await open();
    close = () => db.close();
    const namespace = db.namespace(contribution.prefix, { ownerPackage: '@agimon-ai/po-help' });
    await namespace.migrate(contribution.migrations, models);
    return createImprovementStore(scopedNamespace(namespace), retention);
  }

  it('saves, updates and keeps the prior-bytes snapshot', async () => {
    const store = await openStore();
    await store.save(proposal(1), { exists: true, content: 'old' });
    await store.save(proposal(1, { state: 'applied' }));
    expect(await store.get('p0001')).toEqual({
      proposal: proposal(1, { state: 'applied' }),
      snapshot: { exists: true, content: 'old' },
    });
    expect(await store.get('missing')).toBeUndefined();
  });

  it('caps retention, oldest first, and lists newest first', async () => {
    const store = await openStore(5);
    for (let index = 1; index <= 8; index++) await store.save(proposal(index));
    expect((await store.list({ limit: 50 })).map((row) => row.proposalId)).toEqual([
      'p0008',
      'p0007',
      'p0006',
      'p0005',
      'p0004',
    ]);
    expect((await store.list({ sessionId: 'odd' })).map((row) => row.proposalId)).toEqual(['p0007', 'p0005']);
    expect(await store.get('p0001')).toBeUndefined();
  });

  it('offers bounded proposals for an HTTP route and refuses without po/db', async () => {
    const store = await openStore();
    await store.save(proposal(1, { diff: 'x'.repeat(IMPROVEMENT_API_DIFF_LIMIT + 10) }), {
      exists: true,
      content: 's',
    });
    const { proposals } = await readImprovementProposals(store);
    expect(proposals[0]!.diff).toContain('[diff cut at');
    expect(JSON.stringify(proposals)).not.toContain('snapshot');
    await expect(readImprovementProposals(undefined)).rejects.toThrow('po/db');
  });

  it('isolates reload receipts and rejects late queued writes after completion', async () => {
    const operations = (await openStore()).operations!;
    const queued = { operationId: 'same', scope: 'host', state: 'queued' } as const;
    const failed = { ...queued, state: 'failed', error: 'reload failed' } as const;
    await operations.save('a', queued);
    expect(await operations.get('b', 'same')).toBeUndefined();
    await operations.save('b', queued);
    await operations.save('a', failed);
    await operations.save('a', queued);
    expect(await operations.get('a', 'same')).toEqual(failed);
    expect(await operations.list('a')).toEqual([failed]);
    expect(await operations.list('b')).toEqual([queued]);
  });

  it('keeps queued receipts plus the latest 20 finished per session', async () => {
    const operations = (await openStore()).operations!;
    const queued = { operationId: 'waiting', scope: 'session', state: 'queued' } as const;
    const other = { ...queued, operationId: '0', state: 'partial' } as const;
    await operations.save('a', queued);
    await operations.save('a', { ...queued, operationId: 'slow' });
    await operations.save('b', other);
    for (let i = 0; i < 21; i++) {
      await operations.save('a', { ...queued, operationId: String(i), state: 'applied' });
    }
    await operations.save('a', { ...queued, operationId: 'slow', state: 'partial' });
    expect((await operations.list('a')).map((row) => row.operationId)).toEqual([
      'slow',
      ...Array.from({ length: 19 }, (_, i) => String(20 - i)),
      'waiting',
    ]);
    expect(await operations.get('a', '0')).toBeUndefined();
    expect(await operations.list('b')).toEqual([other]);
  });
});
