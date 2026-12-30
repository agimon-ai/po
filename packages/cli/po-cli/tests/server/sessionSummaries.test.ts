import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { RegistryOpenSession } from '@agimon-ai/po-contract/registry';
import { type OpenSessionRecord } from '@agimon-ai/po-core/history';
import type { PoSessionMemberStatus } from '@agimon-ai/po-core/hubChannel';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createOpenSessionRegistry } from '../../src/builders/server/openSessionRegistry';
import { createSessionSummaries, recordCarryOver } from '../../src/builders/server/sessionSummaries';

function sessionStore(directory: string) {
  const rows = new Map<string, RegistryOpenSession>();
  const write = async (row: RegistryOpenSession) => {
    rows.set(row.sessionId, row);
    return true;
  };
  return async () => {
    const registry = createOpenSessionRegistry();
    await registry.hydrate(
      {
        list: async () => [...rows.values()],
        get: async (id) => rows.get(id) ?? null,
        create: write,
        update: write,
        remove: async (id) => rows.delete(id),
      },
      directory,
    );
    return registry;
  };
}

const cleanup: string[] = [];
afterEach(async () => {
  for (const directory of cleanup.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe('session summaries', () => {
  it('persists a published summary and restores it after a revival rewrites the record', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'po-summaries-'));
    cleanup.push(directory);
    const reopen = sessionStore(directory);
    const registry = await reopen();
    const record: OpenSessionRecord = {
      sessionId: 'worker',
      workspaceId: 'ws',
      cwd: directory,
      name: 'worker',
      createdAt: '2020-01-01T00:00:00.000Z',
      coordinator: { profile: 'ada', name: 'ada-site' },
    };
    expect(await registry.add(record)).toBe(true);
    // Stands in for the hub: it normalizes like setSessionSummary and forgets everything on restart.
    let shown = new Map<string, string>();
    const summaries = createSessionSummaries({
      setSessionSummary: (sessionId, summary) => {
        const next = summary?.trim();
        if (next) shown.set(sessionId, next);
        else shown.delete(sessionId);
      },
      currentSummary: (sessionId) => shown.get(sessionId),
      records: () => registry.list(),
      patchSummary: (id, summary) => registry.patchSummary(id, { summary }),
      saveRecord: (next) => registry.add(next),
      notice: () => undefined,
    });

    summaries.publish('worker', '  Fixing the login bug  ');
    await registry.drain();
    expect(shown.get('worker')).toBe('Fixing the login bug');
    expect((await reopen()).get('worker')?.summary).toBe('Fixing the login bug');

    // A restart: the hub forgets, the revival rewrites the record the way recordLiveSession does.
    shown = new Map();
    const previous = registry.list().find((entry) => entry.sessionId === 'worker');
    const { summary: _summary, coordinator: _coordinator, ...fresh } = record;
    await registry.add({ ...fresh, ...recordCarryOver(previous) });
    const revived = (await reopen()).get('worker');
    expect(revived?.summary).toBe('Fixing the login bug');
    expect(revived?.coordinator).toEqual({ profile: 'ada', name: 'ada-site' });
    summaries.restore(revived as OpenSessionRecord);
    expect(shown.get('worker')).toBe('Fixing the login bug');

    summaries.publish('worker', undefined);
    await registry.drain();
    expect((await reopen()).get('worker')?.summary).toBeUndefined();
  });

  it('publishes for a live session without a record and never writes one', () => {
    const saved: OpenSessionRecord[] = [];
    const shown = new Map<string, string>();
    createSessionSummaries({
      setSessionSummary: (sessionId, summary) => shown.set(sessionId, summary ?? ''),
      currentSummary: (sessionId) => shown.get(sessionId),
      records: () => [],
      patchSummary: () => expect.fail('unexpected summary patch'),
      saveRecord: (record) => saved.push(record) > 0,
      notice: () => undefined,
    }).publish('mirror', 'hello');
    expect(shown.get('mirror')).toBe('hello');
    expect(saved).toEqual([]);
  });

  it('persists member status, restores before expiry with original expiresAt, skips after expiry, and survives summary updates', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-06T00:00:00.000Z'));
      const directory = await mkdtemp(join(tmpdir(), 'po-status-'));
      cleanup.push(directory);
      const reopen = sessionStore(directory);
      const registry = await reopen();
      const record: OpenSessionRecord = {
        sessionId: 'worker',
        workspaceId: 'ws',
        cwd: directory,
        name: 'worker',
        createdAt: '2026-12-06T00:00:00.000Z',
      };
      expect(await registry.add(record)).toBe(true);

      const shownSummary = new Map<string, string>();
      let shownStatus = new Map<string, PoSessionMemberStatus>();
      const setSessionStatus = (
        sessionId: string,
        input: { text?: string; busy?: boolean } | undefined,
        expiresAt?: string,
      ): PoSessionMemberStatus | undefined => {
        if (input === undefined) {
          shownStatus.delete(sessionId);
          return undefined;
        }
        const next: PoSessionMemberStatus = {
          ...(input.text === undefined ? {} : { text: input.text.trim() }),
          ...(input.busy ? { busy: true as const } : {}),
          expiresAt: expiresAt ?? new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString(),
        };
        shownStatus.set(sessionId, next);
        return { ...next };
      };

      let allowSave = true;
      const commit = Promise.withResolvers<void>();
      const summaries = createSessionSummaries({
        setSessionSummary: (sessionId, summary) => {
          const next = summary?.trim();
          if (next) shownSummary.set(sessionId, next);
          else shownSummary.delete(sessionId);
        },
        setSessionStatus,
        currentSummary: (sessionId) => shownSummary.get(sessionId),
        records: () => registry.list(),
        patchSummary: (id, summary) => registry.patchSummary(id, { summary }),
        saveRecord: async (next) => {
          await commit.promise;
          return allowSave ? registry.add(next) : false;
        },
        notice: () => undefined,
      });

      const pending = summaries.publishStatus('worker', { busy: true, text: 'Reviewing billing retries' });
      const acknowledged = vi.fn();
      void pending.then(acknowledged);
      await Promise.resolve();
      expect(acknowledged).not.toHaveBeenCalled();
      expect(registry.get('worker')?.memberStatus).toBeUndefined();
      commit.resolve();
      const receipt = await pending;
      expect(receipt).toEqual({
        status: {
          busy: true,
          text: 'Reviewing billing retries',
          expiresAt: '2026-12-06T04:00:00.000Z',
        },
        persisted: true,
      });

      // Automatic summary publication leaves member status intact.
      summaries.publish('worker', 'ok continue');
      await registry.drain();
      expect((await reopen()).get('worker')?.memberStatus).toEqual(receipt.status);
      expect(shownStatus.get('worker')).toEqual(receipt.status);

      // Revival one minute before expiry preserves original expiresAt.
      vi.setSystemTime(new Date('2026-12-06T03:59:00.000Z'));
      shownStatus = new Map();
      const previous = registry.list().find((entry) => entry.sessionId === 'worker');
      await registry.add({ ...record, ...recordCarryOver(previous) });
      const revived = (await reopen()).get('worker') as OpenSessionRecord;
      summaries.restore(revived);
      expect(shownStatus.get('worker')).toEqual(receipt.status);

      // Failed clear reports persisted: false; restart restores old status only until original expiry.
      allowSave = false;
      const failedClear = await summaries.publishStatus('worker', undefined);
      expect(failedClear).toEqual({ status: null, persisted: false });
      expect(shownStatus.get('worker')).toBeUndefined();
      allowSave = true;
      summaries.restore((await reopen()).get('worker') as OpenSessionRecord);
      expect(shownStatus.get('worker')).toEqual(receipt.status);

      // Revival after expiry skips restoring the status.
      vi.setSystemTime(new Date('2026-12-06T04:00:01.000Z'));
      shownStatus = new Map();
      summaries.restore((await reopen()).get('worker') as OpenSessionRecord);
      expect(shownStatus.get('worker')).toBeUndefined();

      // Live session with no record returns persisted: false.
      const unrecorded = await summaries.publishStatus('ephemeral', { busy: true });
      expect(unrecorded.persisted).toBe(false);
      expect(unrecorded.status?.busy).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
