import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { expect, it } from 'vitest';

import { createPositionMembers } from '../../../src/services/positionMembers';
import { createPositionService } from '../../../src/services/positionService';
import type { PositionChange } from '../../../src/services/positionStore/type';
import { createSessionsNamespace } from '../../../src/services/sessionsNamespace';
import type { SessionsNamespaceOptions } from '../../../src/services/sessionsNamespace/type';
import { positionDatabase } from '../../positionDatabase';

const save = (id: string, workspaceId: string, reportsTo?: string): PositionChange => ({
  kind: 'save',
  position: { id, title: `Title ${id}`, workspaceId, role: 'member', ...(reportsTo ? { reportsTo } : {}) },
});
const assign = (positionId: string, sessionId: string): PositionChange => ({ kind: 'assign', positionId, sessionId });

async function setup() {
  const places: Record<string, string> = { boss: 'hq', mira: 'sales', noor: 'sales', rival: 'legal' };
  const service = await createPositionService({
    connection: await positionDatabase(),
    session: (id) =>
      places[id] ? { state: 'live', trusted: true, workspaceId: places[id], name: id.toUpperCase() } : undefined,
    workspaces: () => ['hq', 'sales', 'legal', 'field'].map((id) => ({ id, home: false, available: true })),
    onError: () => undefined,
  });
  await service.apply(0, [
    save('ceo', 'hq'),
    save('sales', 'sales', 'ceo'),
    save('rep', 'field', 'sales'),
    save('legal', 'legal', 'ceo'),
    assign('ceo', 'boss'),
    assign('sales', 'mira'),
    assign('legal', 'rival'),
  ]);
  const namespace = (sessionId: string) =>
    createSessionsNamespace({
      sessionId,
      operations: { list: async () => [] },
      assertAvailable: () => undefined,
      positions: createPositionMembers({ sessionId, workspaceId: places[sessionId], service: () => service }),
    } as unknown as SessionsNamespaceOptions);
  const bind = (sessionId: string, extra: object = {}) =>
    namespace(sessionId).bind({
      sessionId,
      caller: 'main',
      signal: new AbortController().signal,
      onDispose: () => undefined,
      ...extra,
    } as never) as Record<'position' | 'chart' | 'proposeChart', (...args: unknown[]) => Promise<never>>;
  return { service, namespace, bind };
}

it('shows an assistant its position, supervisors and own inbox without session IDs', async () => {
  const { service, bind } = await setup();
  service.registerInboxSource({
    id: 'decisions',
    openFor: async ({ id }) => [{ id: `for-${id}`, revision: 1, kind: 'decision', title: 'Raise a target' }],
  });
  const read = await bind('mira').position();
  expect(read).toMatchObject({
    assigned: true,
    position: { id: 'sales', filled: true },
    supervisors: [{ positionId: 'ceo', title: 'Title ceo', state: 'live' }],
    endsAt: 'owner',
    items: [{ id: 'for-sales', source: 'decisions' }],
    unavailable: [],
  });
  expect(JSON.stringify(read)).not.toMatch(/boss|for-legal/u);
  expect(await bind('noor').position()).toEqual({ assigned: false, reason: 'not-assigned' });
  await expect(bind('mira', { caller: 'child' }).position()).rejects.toThrow('main agent');
});

it('shows only the own workspace, supervisors and team on the chart', async () => {
  const { bind } = await setup();
  const ids = async (sessionId: string) => {
    const { positions } = (await bind(sessionId).chart()) as { positions: { id: string }[] };
    return positions.map(({ id }) => id);
  };
  expect(await ids('mira')).toEqual(['ceo', 'rep', 'sales']);
  expect(await ids('noor')).toEqual(['sales']);
  expect(await ids('boss')).toEqual(['ceo', 'legal', 'rep', 'sales']);
});

it('saves a suggested change only after the host owner approves the exact change', async () => {
  const { service, namespace, bind } = await setup();
  const write = { expectedRevision: 1, changes: [assign('sales', 'noor')] };
  const policy = namespace('mira').approval!.proposeChart!;
  expect(policy).toMatchObject({ requirement: 'human', ownerOnly: true });
  const args = (await policy.resolve!([write])) as unknown[];
  const card = await policy.describe(undefined as never, { arguments: args } as never);
  expect(card.content).toContain('filled by: MIRA (mira) -> NOOR (noor)');
  expect(card.content).toContain('- Title ceo [ceo]: BOSS (boss)');
  await expect(bind('mira').proposeChart(write)).rejects.toThrow('host owner');
  expect(service.snapshot().revision).toBe(1);
  const approved = { approvedCall: { approvalId: 'a' } };
  expect(await bind('mira', approved).proposeChart(write)).toEqual({ revision: 2 });
  // The approved revision is spent: replaying it, or describing it again, is refused.
  await expect(bind('mira', approved).proposeChart(write)).rejects.toThrow('changed');
  await expect(policy.describe(undefined as never, { arguments: args } as never)).rejects.toThrow('changed');
  expect(() => policy.resolve!([{ changes: [] }])).toThrow('Nothing was saved');
});

it('keeps a truthful discovery contract, and adds nothing on hosts without positions', async () => {
  const { namespace } = await setup();
  const run = { sessionId: 'mira', caller: 'main', signal: new AbortController().signal, onDispose() {} } as const;
  assertCodemodeContract({
    namespace: namespace('mira'),
    run,
    examples: `
sessions.position().then(read => read.assigned && read.items[0]?.title);
sessions.chart().then(chart => sessions.proposeChart({ expectedRevision: chart.revision, changes: [{ kind: 'retire', positionId: 'a' }] }));
`,
  });
  const plain = createSessionsNamespace({
    sessionId: 'mira',
    operations: { list: async () => [] },
    assertAvailable: () => undefined,
  } as unknown as SessionsNamespaceOptions);
  expect(plain.approval).toBeUndefined();
  expect(plain.declarations).not.toContain('proposeChart');
});

it('puts a new 100-position, five-layer organization on one readable card', async () => {
  const { service, namespace } = await setup();
  const changes = Array.from({ length: 100 }, (_, index): PositionChange => ({
    kind: 'save',
    position: {
      id: `p${index}`,
      title: `Position ${index}`,
      responsibility: 'Every new lead gets a verified follow-up within two days.',
      workspaceId: 'field',
      role: 'member',
      reportsTo: index === 0 ? 'ceo' : `p${Math.floor((index - 1) / 4)}`,
    },
  }));
  const policy = namespace('boss').approval!.proposeChart!;
  const args = [{ expectedRevision: 1, changes }];
  const { content } = await policy.describe(undefined as never, { arguments: args } as never);
  expect(content).toContain('          - Position 99 [p99]: vacant, field, member');
  expect(content!.match(/\* new/gu)).toHaveLength(100);
  expect(service.snapshot().revision).toBe(1);
});

it('refuses a broken chart before asking the owner', async () => {
  const { namespace } = await setup();
  const describe = (...changes: PositionChange[]) =>
    namespace('mira').approval!.proposeChart!.describe(
      undefined as never,
      { arguments: [{ expectedRevision: 1, changes }] } as never,
    );
  await expect(describe(save('ceo', 'hq', 'sales'))).rejects.toThrow('loop');
  await expect(describe(assign('ceo', 'mira'))).rejects.toThrow('own workspace');
  await expect(describe(assign('ceo', 'gone'))).rejects.toThrow('no longer exists');
});
