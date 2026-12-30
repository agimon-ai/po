import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { createCalendarCloudAuthority } from '../../../src/exports/edge';
import type { CalendarCloudSessions } from '../../../src/services/calendarCloud/type';
import { FEDERATION_CLIENT } from '../../../src/services/calendarRoot';
import { FEDERATION_CLIENT as edgeFederationClient } from '../../../src/services/calendarRoot/index.edge';
import { createCalendarScheduler } from '../../../src/services/calendarScheduler';
import { eventInput, fixtureStore } from './calendarTestSupport';

it('shares the host federation contract across Calendar roots', () => {
  expect(edgeFederationClient).toBeDefined();
  expect(edgeFederationClient).toBe(FEDERATION_CLIENT);
});

describe('edge calendar alarms', () => {
  it('resumes by interrupting stale running occurrences without dropping due work', async () => {
    const f = await fixtureStore();
    const arm = vi.fn();
    const dispatch = vi.fn(async () => undefined);
    const scheduler = createCalendarScheduler({ store: f.store, now: f.now, arm, dispatch, onError: vi.fn() });
    try {
      const running = await f.store.create(eventInput());
      const due = await f.store.create(eventInput());
      const claim = (await f.store.claim(running.id, f.now()))!;
      await f.store.setOccurrence(claim.occurrence.id, { state: 'running' }, 'queued');
      f.setNow(f.now() + 1000);
      await scheduler.resume();
      expect(await f.store.getOccurrence(claim.occurrence.id)).toMatchObject({ state: 'interrupted' });
      expect(await f.store.get(due.id)).toMatchObject({ nextDueAt: 100000, status: 'active' });
      expect(arm).toHaveBeenLastCalledWith(100000);
      await scheduler.tick();
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally {
      scheduler.stop();
      await f.store.close();
    }
  });
  it('arms the outbox retry even when no schedule is due', async () => {
    const f = await fixtureStore();
    const arm = vi.fn();
    const scheduler = createCalendarScheduler({
      store: f.store,
      now: f.now,
      arm,
      nextRetry: async () => 105000,
      dispatch: vi.fn(),
      onError: vi.fn(),
    });
    try {
      await scheduler.resume();
      expect(arm).toHaveBeenLastCalledWith(105000);
    } finally {
      scheduler.stop();
      await f.store.close();
    }
  });
  it('serves C8 calls from the org authority, every list page included', async () => {
    const f = await fixtureStore();
    const authority = await createCalendarCloudAuthority({
      database: f.poDb.database,
      hostId: 'cloud',
      sessionDirectory: '/workspace',
      now: f.now,
      arm: vi.fn(),
      client: { hostId: () => 'cloud', saveGrant: vi.fn(), fire: vi.fn() },
      sessions: {
        workspaces: () => [{ id: 'workspace', name: 'Workspace' }],
        sessions: () => [{ sessionId: 'session', workspaceId: 'workspace', name: 'One', live: false }],
      } as unknown as CalendarCloudSessions,
      onError: vi.fn(),
    });
    const owner = { level: 'workspace' as const, workspaceId: 'workspace' };
    const draft = {
      title: 'Local',
      prompt: 'Check',
      schedule: { kind: 'once', at: f.now() + 60_000, tz: 'UTC' },
      target: { kind: 'existingSession', sessionId: 'session' },
    };
    try {
      // Local targets fire into the org's own sessions now, so the C8 API takes them.
      const first = (await authority.federated('create', owner, draft)) as { id: string };
      await authority.federated('create', owner, draft);
      const listed = (await authority.federated('list', owner, {
        from: f.now(),
        to: f.now() + 3_600_000,
        filters: { limit: 1 },
      })) as { events: unknown[] };
      expect(listed.events).toHaveLength(2);
      expect(await authority.federated('get', owner, { id: first.id })).toMatchObject({ id: first.id });
      await expect(
        authority.federated('get', { level: 'workspace', workspaceId: 'other' }, { id: first.id }),
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        authority.federated('action', owner, { id: first.id, action: 'pause', destinationHostId: 'elsewhere' }),
      ).rejects.toMatchObject({ status: 400 });
    } finally {
      await authority.close();
    }
  });
  it('has no node builtin import in its source runtime graph', async () => {
    const visited = new Set<string>();
    const visit = async (file: string): Promise<void> => {
      if (visited.has(file)) return;
      visited.add(file);
      const source = await readFile(file, 'utf8');
      const runtime = source.replace(/import\s+type\s+[\s\S]*?from\s+['"][^'"]+['"];?/g, '');
      expect(runtime, file).not.toMatch(/(?:from\s*|import\s*\()['"]node:/);
      for (const match of runtime.matchAll(/(?:from\s*|import\s*\()['"](\.[^'"]+)['"]/g)) {
        const base = path.resolve(path.dirname(file), match[1]!);
        let child = `${base}.ts`;
        try {
          await readFile(child);
        } catch {
          child = path.join(base, 'index.ts');
        }
        await visit(child);
      }
    };
    await visit(fileURLToPath(new URL('../../../src/exports/edge.ts', import.meta.url)));
    expect(visited.size).toBeGreaterThan(5);
  });

  it('declares session publishes and edge host inject contracts accurately', async () => {
    const [
      { default: edgeHostRoot },
      { default: sessionRoot },
      { PO_LOOP_LAUNCHERS_CONTRACT },
      { PO_SERVER_SCOPE_CONTRACT },
    ] = await Promise.all([
      import('../../../src/extensions/(backend)/root.server.edge'),
      import('../../../src/extensions/workspaces/sessions/(backend)/root.server'),
      import('../../../src/schemas/loopLaunchers'),
      import('@agimon-ai/po-core/serverPlugin'),
    ]);
    const { default: launchers } =
      await import('../../../src/extensions/workspaces/sessions/(backend)/contract/loop-launchers.server');
    const { default: events } =
      await import('../../../src/extensions/workspaces/sessions/(backend)/contract/calendar-events.server');
    const { PO_CALENDAR_EVENTS_CONTRACT } = await import('../../../src/schemas/calendarEvents');
    expect(launchers).toBe(PO_LOOP_LAUNCHERS_CONTRACT);
    expect(events).toBe(PO_CALENDAR_EVENTS_CONTRACT);
    expect(sessionRoot.services).toHaveLength(2);
    expect(edgeHostRoot.inject).toContain(PO_SERVER_SCOPE_CONTRACT);
  });
});
