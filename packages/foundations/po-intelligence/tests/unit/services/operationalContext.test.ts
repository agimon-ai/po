import type {
  IntelligenceAuthorityContext,
  PoOperationalGraphIdentity as Entity,
  PoOperationalGraphRecord as Row,
} from '@agimon-ai/po-core/intelligence';
import { expect, it, vi } from 'vitest';

import { operationalContext, operationalContribution } from '../../../src/services/operationalContext';
const auth = {
  workspaceId: 'w',
  sessionId: 's',
  trustedAssistant: true,
  sessionGeneration: '1',
} as IntelligenceAuthorityContext;
const authorityPartition = JSON.stringify(['w', 's']);
const session = { authorityPartition, kind: 'session', ownerType: 'workspace', ownerId: 'w', id: 's' } as const;
const blocker = { ...session, kind: 'blocker', ownerType: 'session', ownerId: 's', id: 'b' } as const;
const task = { authorityPartition, kind: 'task', workspaceId: 'w', sessionId: 's', taskId: 1 } as const;
const objective = {
  authorityPartition,
  kind: 'objective',
  ownerType: 'position',
  ownerId: 'p',
  objectiveId: 'o',
  revision: 2,
} as const;
function edge(sourceId: string, from: Entity, to: Entity, relation: string): Row {
  return {
    kind: 'edge',
    sourceId,
    sourceRevision: 2,
    observedAt: 1,
    confidence: 'confirmed',
    approved: false,
    from,
    to,
    relation,
  };
}
const wake = { ...blocker, kind: 'wake', id: 'retry:100' } as const;
const records: Row[] = [
  edge('po-blocker', blocker, session, 'active'),
  edge('po-blocker', blocker, wake, 'due'),
  edge('po-task', task, wake, 'due'),
  edge('po-intelligence', session, objective, 'measurementUnavailable'),
  edge('po-task', task, blocker, 'blocks'),
  edge('po-routine', session, { ...blocker, kind: 'routine' }, 'applies'),
  { ...edge('po-blocker', blocker, session, 'active'), confidence: 'suggested' },
];
const signal = new AbortController().signal;
function fixture(rows = records) {
  const resolve = vi.fn<() => IntelligenceAuthorityContext | undefined>(() => auth);
  const query = vi.fn(async () => ({
    coverage: [{ sourceId: 'po-task', state: 'ready' as const, sourceRevision: 2 }],
    records: rows,
  }));
  return { resolve, query, read: operationalContext({ query }, resolve, () => undefined) };
}
it('summarizes owner observations without promoting unapproved links or suggestions', async () => {
  const { read } = fixture();
  const result = await read('context', signal);
  expect(result).toMatchObject({
    due: 1,
    activeBlockers: 1,
    measurementGaps: 1,
    recoveryDeadlines: [new Date(100).toISOString()],
    truncated: false,
  });
  expect(result.records[0]).toMatchObject({ approved: false });
  expect((await read('health', signal)).records).toEqual([]);
  for (const m of ['blockers', 'objectives', 'dependencies', 'routines'] as const)
    expect((await read(m, signal)).records.length).toBeGreaterThan(0);
  const id = result.records[0].entity.id;
  expect((await read('related', signal, id)).records).toHaveLength(4);
  expect((await read('explain', signal, id)).records[0]).toMatchObject({ source: 'po-blocker', sourceRevision: 2 });
  await expect(read('explain', signal, 'b')).rejects.toThrow();
  const prompt = operationalContribution(read, signal);
  expect(prompt.snapshot()).toBeUndefined();
  const text = await prompt.unstable_prompt?.();
  expect(text).toContain('active blockers: 1');
  expect(text?.length).toBeLessThanOrEqual(1500);
});
it('denies foreign identities, stale scopes and revoked bindings before returning data', async () => {
  for (const other of [
    { ...task, sessionId: 'x' },
    { ...task, workspaceId: 'x' },
    { ...blocker, ownerId: 'x' },
    { ...session, authorityPartition: 'x' },
  ])
    await expect(fixture([edge('po-task', other, session, 'due')]).read('context', signal)).rejects.toThrow();
  const { resolve, read, query } = fixture();
  resolve.mockReturnValueOnce(undefined);
  await expect(read('context', signal)).rejects.toThrow();
  expect(query).not.toHaveBeenCalled();
  query.mockImplementationOnce(async () => {
    resolve.mockReturnValue(undefined);
    return { coverage: [], records };
  });
  await expect(read('context', signal)).rejects.toThrow();
  expect(await operationalContribution(read, signal).unstable_prompt?.()).toBeUndefined();
  const stopped = AbortSignal.abort();
  expect(await operationalContribution(read, stopped).unstable_prompt?.()).toBeUndefined();
});
it('bounds long pages, omits tombstones and isolates handles after generation change', async () => {
  const node: Row = {
    kind: 'node',
    entity: objective,
    sourceId: 'po-intelligence',
    sourceRevision: 1,
    observedAt: 2,
    confidence: 'confirmed',
  };
  const { read, resolve } = fixture([{ ...node, tombstonedAt: 2 }, ...Array.from({ length: 50 }, () => node)]);
  const page = await read('context', signal);
  expect(page.records).toHaveLength(48);
  expect(page.truncated).toBe(true);
  expect(page.records[0].entity.revision).toBe(2);
  resolve.mockReturnValue({ ...auth, sessionGeneration: '2' });
  await expect(read('related', signal, page.records[0].entity.id)).rejects.toThrow();
});
