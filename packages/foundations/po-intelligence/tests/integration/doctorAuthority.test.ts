import { createCodemodeRegistry } from '@agimon-ai/po-codemode';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import type { PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import type { IntelligenceAuthorityContext } from '@agimon-ai/po-core/intelligence';
import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { expect, it, vi } from 'vitest';

import { createIntelligenceDoctorNamespace } from '../../src/services/intelligenceDoctorNamespace';
import type { Finding } from '../../src/services/operationalDiagnostics';
import * as storage from '../../src/services/storage';

function fixture() {
  const state = { help: true, suspended: false, trusted: true };
  const registry = createCodemodeRegistry({ matches: (when) => when === PO_HELP_WHEN && state.help });
  const auth = {
    workspaceId: 'w',
    sessionId: 's',
    sessionGeneration: '1',
    trustedAssistant: true,
    partitionKey: 'workspace:w',
    grants: ['intelligenceDoctor:managed:po-blocker'],
  } as IntelligenceAuthorityContext;
  const [seat, direct, indirect] = ['s', 'd', 'i'].map((holderSessionId) => ({
    id: holderSessionId + '-seat',
    workspaceId: 'w',
    holderSessionId,
    tenureOpen: true,
    tenure: 1,
  }));
  const positions = [seat, direct, indirect];
  const chart = {
    list: () => positions,
    verifyCaller: ({ sessionId }: { sessionId: string }) => ({
      ok: state.trusted,
      position: positions.find((p) => p?.holderSessionId === sessionId),
    }),
    route: (id: string) => {
      const steps = (id === direct?.id ? ['s-seat'] : ['d-seat', 's-seat']).map((positionId) => ({ positionId }));
      return state.suspended ? { steps: [], skipped: steps } : { steps, skipped: [] };
    },
  } as unknown as PoPositionsService;
  const all = vi.fn(async (partition: string) => {
    const [, sessionId] = JSON.parse(partition);
    const row = {
      id: sessionId,
      positionId: sessionId + '-seat',
      tenure: 1,
      sourceId: 'po-blocker',
      category: 'overdue',
      entities: ['private:' + sessionId],
      evidence: ['secret:' + sessionId],
      firstObservedAt: 1,
      lastObservedAt: 3,
      action: 'verify',
      requiredAuthority: 'owner',
      verification: 'check',
    };
    return [row, { ...row, id: 'old', tenure: 0 }, { ...row, id: 'task:' + sessionId, sourceId: 'po-task' }].map(
      (value) => ({ payload: JSON.stringify(value) }),
    );
  });
  const db = {} as ScopedPoDbTransaction;
  vi.spyOn(storage, 'currentFindings').mockImplementation(async (source, partition) => {
    expect(source).toBe(db);
    return all(partition);
  });
  const namespace = createIntelligenceDoctorNamespace({
    registry,
    resolve: () => auth,
    connection: () => db,
    chart: () => chart,
    sessionId: 's',
  });
  const registration = registry.register('@agimon-ai/po-intelligence', namespace);
  const controller = new AbortController();
  let dispose: () => void | Promise<void> = () => {};
  const bind = (override: Partial<PoCodemodeRun> = {}) =>
    namespace.bind({
      caller: 'main',
      sessionId: 's',
      signal: controller.signal,
      onDispose(fn) {
        dispose = fn;
      },
      ...override,
    } as PoCodemodeRun) as {
      scan(input: { scope: string; depth?: number }): Promise<{ issues: Finding[]; aggregates: unknown[] }>;
      issues(): Promise<Finding[]>;
      explain(input: { issueId: string }): Promise<Finding | null>;
      trace(input: { id: string }): Promise<Finding[]>;
      compare(input: { from: number; to: number }): Promise<{ firstObserved: string[]; lastObserved: string[] }>;
      recommend(input: { issueId: string }): Promise<unknown>;
    };
  return { state, auth, seat: seat!, registry, registration, bind, all, controller, dispose: () => dispose() };
}

it('enforces main-only Help generation including retained runs after reactivation', async () => {
  const f = fixture();
  const api = f.bind();
  expect(f.registry.list()).toMatchObject([{ name: 'intelligenceDoctor', access: { caller: 'main', effect: 'read' } }]);
  for (const caller of ['child', 'fork-readonly'] as const) await expect(f.bind({ caller }).issues()).rejects.toThrow();
  await expect(f.bind({ sessionId: 'foreign' }).issues()).rejects.toThrow();
  f.state.help = false;
  f.registry.refresh();
  expect(f.registry.list()).toEqual([]);
  await expect(api.issues()).rejects.toThrow();
  f.state.help = true;
  f.registry.refresh();
  await expect(api.issues()).rejects.toThrow();
  const current = f.bind();
  f.registration.dispose();
  await expect(current.issues()).rejects.toThrow();
  expect(f.all).not.toHaveBeenCalled();
});

it('rejects unentitled scopes, stale tenure, authority changes, cancellation and teardown', async () => {
  const f = fixture();
  const api = f.bind();
  for (const scope of ['workspace', 'host', 'unknown']) await expect(api.scan({ scope })).rejects.toThrow();
  await expect(api.scan({ scope: 'managed', depth: -1 })).rejects.toThrow();
  f.state.trusted = false;
  await expect(api.issues()).rejects.toThrow();
  f.state.trusted = true;
  f.seat.tenure++;
  await expect(api.issues()).rejects.toThrow();
  const next = f.bind();
  f.auth.sessionGeneration = '2';
  await expect(next.issues()).rejects.toThrow();
  const closed = f.bind();
  await f.dispose();
  await expect(closed.issues()).rejects.toThrow();
  const aborted = f.bind();
  f.controller.abort();
  await expect(aborted.issues()).rejects.toThrow();
  expect(f.all).not.toHaveBeenCalled();
});

it('redacts before counting, requires source grants and removes suspended routes from historical reads', async () => {
  const f = fixture();
  const api = f.bind();
  const result = await api.scan({ scope: 'managed' });
  expect(result.issues.map((row) => row.id)).toEqual(['s', 'task:s', 'd']);
  expect(result.aggregates).toEqual([{ category: 'overdue', count: 1 }]);
  expect(JSON.stringify(result)).not.toMatch(/private:[di]|secret:[di]|i-seat/);
  expect((await api.scan({ scope: 'managed', depth: 1 })).aggregates).toEqual([]);
  expect(await api.trace({ id: 'd' })).toHaveLength(1);
  expect(await api.recommend({ issueId: 'd' })).toEqual({
    action: 'verify',
    requiredAuthority: 'owner',
    verification: 'check',
  });
  expect(await api.compare({ from: 0, to: 2 })).toEqual({ firstObserved: ['s', 'task:s', 'd'], lastObserved: [] });
  f.state.suspended = true;
  expect(await api.trace({ id: 'd' })).toEqual([]);
  expect(await api.explain({ issueId: 'd' })).toBeNull();
  expect((await api.compare({ from: 1, to: 3 })).lastObserved).toEqual(['s', 'task:s']);
  f.state.suspended = false;
  f.auth.grants.length = 0;
  await expect(api.issues()).rejects.toThrow();
  expect((await f.bind().issues()).map((row) => row.id)).toEqual(['s', 'task:s']);
});

it('discards in-flight results on reporting or mode changes', async () => {
  const f = fixture();
  const api = f.bind();
  const pending = api.trace({ id: 'd' });
  f.state.suspended = true;
  await expect(pending).rejects.toThrow();
  const next = api.issues();
  f.state.help = false;
  f.registry.refresh();
  await expect(next).rejects.toThrow();
});
