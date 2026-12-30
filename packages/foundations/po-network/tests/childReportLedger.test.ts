import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PO_CHILD_REPORT_TYPE, type PoChildReportSink } from '@agimon-ai/po-core/hubChannel';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createDirectHarnessRuntime, type DirectHarnessRuntimeOptions } from '@agimon-ai/po-core/server';
import { createHistoryOwnership, createNodePlatform } from '@agimon-ai/po-host-node';
import { createChildReportLedger, type ChildReportSessions } from '@agimon-ai/po-session';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { reportStorage } from '../src/services/networkDatabase/reports';
import { replayDatabase } from './replayDatabase';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

async function setup() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-child-report-'));
  directories.push(directory);
  const live = new Set(['child']);
  const sessions: ChildReportSessions = {
    isLive: (id) => live.has(id),
    scopes: () =>
      [...live].map((sessionId) => ({
        sessionId,
        cwd: '/',
        workspaceId: 'ws',
        parentSessionId: sessionId === 'child' ? 'parent' : undefined,
        name: sessionId,
      })),
    dormant: () => (live.has('parent') ? [] : [{ sessionId: 'parent', name: 'parent', workspaceId: 'ws' }]),
    directoryReady: () => true,
    revive: vi.fn(async (id: string) => {
      live.add(id);
      return 'revived' as const;
    }),
    release: vi.fn(async () => undefined),
  };
  const notices: string[] = [];
  const reopen = async () => {
    const db = await replayDatabase(path.join(directory, 'child-reports.sqlite'));
    const database = db.raw;

    const ledger = await createChildReportLedger({
      storage: { ...reportStorage(db), close: db.close },
      sessions,
      onNotice: (text) => notices.push(text),
      sweepMs: 0,
    });
    return { database, ledger };
  };
  return { ...(await reopen()), sessions, notices, live, reopen, directory };
}

describe('child report ledger', () => {
  it('shares migrated storage without DDL or ownership and settles concurrent reports once', async () => {
    const { directory, sessions, ledger: standalone } = await setup();
    await standalone.close();
    const db = await replayDatabase(path.join(directory, 'shared.sqlite'));
    const connection = db.raw;

    const exec = vi.spyOn(connection, 'exec');
    const close = vi.spyOn(connection, 'close');
    const ledger = await createChildReportLedger({
      storage: reportStorage(db),
      sessions,
      onNotice: vi.fn(),
      sweepMs: 0,
    });
    try {
      const input = { childSessionId: 'child', outcome: 'done' as const, text: 'Finished.' };
      await Promise.all([ledger.openEpisode('child'), ledger.openEpisode('child')]);
      const results = await Promise.all([ledger.reportFromChild(input), ledger.reportFromChild(input)]);
      expect(results.filter((result) => !result.duplicate)).toHaveLength(1);
      await ledger.sweep();
      expect(await connection.all('SELECT episode FROM agimon_ai_po_network_32181186_reports')).toEqual([
        { episode: 1 },
      ]);
    } finally {
      await ledger.close();
      expect(close).not.toHaveBeenCalled();
      expect(exec).not.toHaveBeenCalled();
      await db.close();
    }
  });

  it('reopens the ledger and keeps comma-bearing keys distinct from a batch', async () => {
    const { ledger, database, live, reopen } = await setup();
    try {
      await database.exec(`

        INSERT INTO agimon_ai_po_network_32181186_reports (report_key,parent_session_id,workspace_id,state,reported_at,updated_at)
        VALUES ('a','parent','ws','reported',1,1),('b','parent','ws','reported',1,1);`);
    } finally {
      await ledger.close();
    }
    const next = await reopen();
    try {
      live.add('parent');
      const admit = vi.fn<PoChildReportSink['admit']>(async () => undefined);
      next.ledger.attachParentSink({ sessionId: 'parent', workspaceId: 'ws' }, { admit });
      await next.ledger.sweep();
      expect(admit.mock.calls[0]?.[1]).toBe('child-report:a,b');
      await next.ledger.reportFromHost({
        key: 'a,b',
        parentSessionId: 'parent',
        workspaceId: 'ws',
        outcome: 'done',
        summary: 'Separate report.',
      });
      await next.ledger.sweep();
      expect(admit).toHaveBeenCalledTimes(2);
      expect(admit.mock.calls[1]?.[1]).not.toBe('child-report:a,b');
      expect(
        await next.database.get(
          "SELECT COUNT(*) AS n FROM agimon_ai_po_network_32181186_reports WHERE state='delivered'",
        ),
      ).toEqual({
        n: 3,
      });
    } finally {
      await next.ledger.close();
    }
  });

  it('does not release a replacement parent when the original turn settles', async () => {
    const { ledger, sessions } = await setup();
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const parent = { sessionId: 'parent', workspaceId: 'ws' };
    try {
      const sink = { admit: async () => ({ settled }) };
      const detach = ledger.attachParentSink(parent, sink);
      await ledger.reportFromChild({ childSessionId: 'child', outcome: 'done', text: 'Original.' });
      await ledger.sweep();
      expect(sessions.revive).toHaveBeenCalledOnce();
      expect((await ledger.currentEpisode('child'))?.state).toBe('delivered');
      detach();
      // Even a reused sink object has a new attachment lifetime.
      ledger.attachParentSink(parent, sink);
      settle();
      await ledger.sweep();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(sessions.release).not.toHaveBeenCalled();
    } finally {
      settle();
      await ledger.close();
    }
  });
  it('closes without waiting for a held parent turn and never releases a detached parent', async () => {
    const { ledger, sessions } = await setup();
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    try {
      const detach = ledger.attachParentSink(
        { sessionId: 'parent', workspaceId: 'ws' },
        { admit: async () => ({ settled }) },
      );
      await ledger.reportFromChild({ childSessionId: 'child', outcome: 'done', text: 'Held.' });
      await ledger.sweep();
      expect((await ledger.currentEpisode('child'))?.state).toBe('delivered');
      detach();
      const closed = vi.fn();
      void ledger.close().then(closed);
      await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
    } finally {
      settle();
      await ledger.close();
    }
    expect(sessions.release).not.toHaveBeenCalled();
  });

  it('remembers the merged workflow key after restart without reopening a completed episode', async () => {
    const { ledger, reopen } = await setup();
    const input = {
      childSessionId: 'child',
      parentSessionId: 'parent',
      workspaceId: 'ws',
      key: 'workflow:first',
      summary: 'First.',
      outcome: 'failed' as const,
      awaitChild: true,
    };
    try {
      expect(await ledger.reportFromHost(input)).toBe('merged');
      expect(await ledger.reportFromHost(input)).toBe('merged');
      await expect(ledger.reportFromHost({ ...input, outcome: 'done' })).rejects.toThrow('conflict');
      await ledger.reportFromChild({ childSessionId: 'child', outcome: 'blocked', text: 'Diagnosed.' });
    } finally {
      await ledger.close();
    }
    const next = await reopen();
    try {
      expect(await next.ledger.reportFromHost(input)).toBe('skipped');
      await expect(next.ledger.reportFromHost({ ...input, outcome: 'blocked' })).rejects.toThrow('conflict');
      await expect(next.ledger.reportFromHost({ ...input, context: { runId: 'different' } })).rejects.toThrow(
        'conflict',
      );
      expect(await next.ledger.currentEpisode('child')).toMatchObject({ episode: 1, state: 'reported' });
    } finally {
      await next.ledger.close();
    }
  });

  it.each([{ expectedEpisode: 1 }, { expectedHostKey: 'workflow:first' }])(
    'ignores a late fallback for %o after a new episode opens',
    async (target) => {
      const { ledger } = await setup();
      const base = {
        childSessionId: 'child',
        parentSessionId: 'parent',
        workspaceId: 'ws',
        summary: 'Failed.',
        outcome: 'failed' as const,
        awaitChild: true,
      };
      try {
        await ledger.reportFromHost({ ...base, key: 'workflow:first' });
        await ledger.reportFromChild({ childSessionId: 'child', outcome: 'failed', text: 'First.' });
        await ledger.reportFromHost({ ...base, key: 'workflow:second' });
        expect(
          await ledger.reportFromChild({
            ...target,
            childSessionId: 'child',
            outcome: 'failed',
            text: 'Late.',
            fallback: { errorClass: 'faulted' },
          }),
        ).toEqual({ duplicate: true });
        expect(await ledger.currentEpisode('child')).toMatchObject({ episode: 2, state: 'open' });
        expect(
          await ledger.reportFromChild({
            expectedHostKey: 'workflow:second',
            childSessionId: 'child',
            outcome: 'failed',
            text: 'Current.',
            fallback: { errorClass: 'faulted' },
          }),
        ).toEqual({ duplicate: false });
      } finally {
        await ledger.close();
      }
    },
  );

  it('does not overwrite a pending diagnosis with another workflow or workspace', async () => {
    const { ledger, database } = await setup();
    const base = {
      childSessionId: 'child',
      parentSessionId: 'parent',
      workspaceId: 'ws',
      summary: 'First.',
      outcome: 'failed' as const,
      awaitChild: true,
    };
    try {
      expect(await ledger.reportFromHost({ ...base, key: 'workflow:first' })).toBe('merged');
      await expect(ledger.reportFromHost({ ...base, workspaceId: 'other', key: 'workflow:foreign' })).rejects.toThrow(
        'owner',
      );
      expect(await ledger.reportFromHost({ ...base, key: 'workflow:second', summary: 'Second.' })).toBe('accepted');
      expect(await ledger.currentEpisode('child')).toMatchObject({ episode: 1, state: 'open' });
      expect(await database.all('SELECT summary FROM agimon_ai_po_network_32181186_reports ORDER BY rowid')).toEqual([
        { summary: 'First.' },
        { summary: 'Second.' },
      ]);
    } finally {
      await ledger.close();
    }
  });
  it.each(['stopped', 'switch_failed'] as const)(
    'replays the original parent receipt after lost acknowledgement and another episode: %s',
    async (holdReason) => {
      const { ledger, database, live, reopen, notices, directory } = await setup();
      const parent = { sessionId: 'parent', workspaceId: 'ws' };
      live.add(parent.sessionId);
      const streamSimple = vi.fn();
      const openParent = async (resume: boolean) => {
        const runtime = await createDirectHarnessRuntime({
          sessionId: parent.sessionId,
          resume,
          cwd: directory,
          platform: createNodePlatform({ sessionsRoot: directory, historyOwnership: createHistoryOwnership() }),
          // No provider is available even after explicit release.
          models: {
            getModels: () => [],
            getModel: () => undefined,
            getAvailable: async () => [],
            getAuth: vi.fn(),
            streamSimple,
          } as unknown as DirectHarnessRuntimeOptions['models'],
        });
        if (holdReason === 'switch_failed') runtime.reserveSettingsSwitch!('settings').release(false);
        return runtime;
      };
      let runtime = await openParent(false);
      const admit = vi.fn<PoChildReportSink['admit']>(async (message, requestId) => {
        const input = await runtime.submitInternalMessage(
          {
            role: 'custom',
            customType: message.type,
            content: message.text,
            display: message.display,
            details: message.details,
            timestamp: 1,
          },
          'followUp',
          requestId,
        );
        await input.admitted;
        return input;
      });
      const receipt = (requestId: string) =>
        runtime.harness.commit((tx) => tx.submissionByRequest(runtime.lane.id, requestId), BACKGROUND_CONTEXT);
      const firstId = 'child-report:episode:child:1';
      let original: Awaited<ReturnType<typeof receipt>>;
      try {
        if (holdReason === 'stopped') {
          // Stop the real cleanup episode after a local no-model failure. Only the initial host issues Stop.
          let finish!: () => void;
          const cleanup = new Promise<void>((resolve) => {
            finish = resolve;
          });
          const detach = runtime.onEvent(async (event) => {
            if (event.type === 'run_end') await cleanup;
          });
          try {
            const active = await runtime.submitPrompt('No model configured.');
            const failed = expect(active.settled).rejects.toThrow('no_model');
            await vi.waitFor(async () => expect((await runtime.readLifecycle()).operation?.id).toMatch(/^settling:/));
            await runtime.abort((await runtime.readLifecycle()).operation!.id);
            finish();
            await failed;
          } finally {
            finish();
            detach();
          }
        }
        await database.exec(`CREATE TEMP TRIGGER lose_ack BEFORE UPDATE OF state ON agimon_ai_po_network_32181186_reports
        WHEN NEW.state = 'delivered' BEGIN SELECT RAISE(ABORT, 'admission acknowledgement lost'); END`);
        const detach = ledger.attachParentSink(parent, { admit });
        await ledger.reportFromChild({ childSessionId: 'child', outcome: 'done', text: 'First.' });
        await ledger.sweep();
        expect(notices.join(' ')).toContain('acknowledgement lost');
        original = await receipt(firstId);
        expect(original?.status).toBe('queued');
        expect(await runtime.readLifecycle()).toMatchObject({ holdReason, heldMessageCount: 1 });
        detach();
        await ledger.openEpisode('child');
        await ledger.reportFromChild({ childSessionId: 'child', outcome: 'done', text: 'Second.' });
      } finally {
        await ledger.close();
        await runtime.dispose();
      }
      const next = await reopen();
      try {
        runtime = await openParent(true);
        admit.mockClear();
        next.ledger.attachParentSink(parent, { admit });
        await next.ledger.sweep();
        const secondId = 'child-report:episode:child:2';
        expect(admit.mock.calls.map(([, id]) => id)).toEqual([firstId, secondId]);
        expect(await receipt(firstId)).toEqual(original);
        expect((await receipt(secondId))?.status).toBe('queued');
        expect(await runtime.readLifecycle()).toMatchObject({ holdReason, heldMessageCount: 2 });
        expect(JSON.stringify(await runtime.readEntries())).not.toContain('First.');
        expect(
          await next.database.get(
            "SELECT COUNT(*) AS n FROM agimon_ai_po_network_32181186_reports WHERE state='delivered'",
          ),
        ).toEqual({
          n: 2,
        });
        if (holdReason === 'stopped') await runtime.resumeQueue();
        else runtime.reserveSettingsSwitch!('retry').release(true);
        await vi.waitFor(async () => {
          const entries = (await runtime.readEntries()).entries.filter(
            (e) => e.type === 'message' && e.message.role === 'custom' && e.message.customType === PO_CHILD_REPORT_TYPE,
          );
          expect(entries).toHaveLength(2);
          expect(JSON.stringify(entries[0])).toContain('First.');
          expect(JSON.stringify(entries[1])).toContain('Second.');
        });
        expect(streamSimple).not.toHaveBeenCalled();
      } finally {
        await next.ledger.close();
        await runtime.dispose();
      }
    },
  );

  it('rechecks automatic revival after restart without bypassing a paused parent', async () => {
    const { ledger, sessions, live, reopen } = await setup();
    try {
      await ledger.reportFromChild({ childSessionId: 'child', outcome: 'done', text: 'Pending.' });
      await ledger.sweep();
      expect(sessions.revive).toHaveBeenCalledOnce();
    } finally {
      await ledger.close();
    }
    live.delete('parent');
    const next = await reopen();
    try {
      vi.mocked(sessions.revive!).mockResolvedValueOnce('paused');
      await next.ledger.sweep();
      expect(live.has('parent')).toBe(false);
      expect((await next.ledger.currentEpisode('child'))?.state).toBe('reported');
      await next.ledger.sweep();
      expect(live.has('parent')).toBe(true);
      const admit = vi.fn<PoChildReportSink['admit']>(async () => undefined);
      next.ledger.attachParentSink({ sessionId: 'parent', workspaceId: 'ws' }, { admit });
      await next.ledger.sweep();
      expect(admit).toHaveBeenCalledOnce();
    } finally {
      await next.ledger.close();
    }
  });

  it('never mixes another workspace into a parent admission', async () => {
    const { ledger, database, live } = await setup();
    try {
      live.add('parent');
      await database.exec(
        "INSERT INTO agimon_ai_po_network_32181186_reports (report_key,parent_session_id,workspace_id,state,reported_at,updated_at) VALUES ('ours','parent','ws','reported',1,1),('foreign','parent','elsewhere','reported',2,2),('more','parent','ws','reported',3,3)",
      );
      const received: string[] = [];
      ledger.attachParentSink(
        { sessionId: 'parent', workspaceId: 'ws' },
        {
          async admit(message) {
            received.push(...(message.details.reports as { key: string }[]).map((r) => r.key));
          },
        },
      );
      await ledger.sweep();
      expect(received).toEqual(['ours', 'more']);
      expect(
        await database.get("SELECT state FROM agimon_ai_po_network_32181186_reports WHERE report_key='foreign'"),
      ).toEqual({
        state: 'unavailable',
      });
    } finally {
      await ledger.close();
    }
  });
  it('keeps reports queued across paused sweeps and delivers once after manual Wake', async () => {
    const { ledger, sessions, live, notices } = await setup();
    try {
      vi.mocked(sessions.revive!).mockResolvedValue('paused');
      await ledger.openEpisode('child');
      await ledger.reportFromChild({ childSessionId: 'child', outcome: 'done', text: 'Finished.' });
      for (let i = 0; i < 3; i++) await ledger.sweep();
      expect(sessions.revive).toHaveBeenCalled();
      live.add('parent');
      const admit = vi.fn<PoChildReportSink['admit']>(async () => undefined);
      ledger.attachParentSink({ sessionId: 'parent', workspaceId: 'ws' }, { admit });
      await ledger.sweep();
      await ledger.sweep();
      expect(admit).toHaveBeenCalledTimes(1);
      expect(admit.mock.calls[0]![1]).toBe('child-report:episode:child:1');
      expect(sessions.release).not.toHaveBeenCalled();
      expect(notices).toEqual([]);
    } finally {
      await ledger.close();
    }
  });

  it('delivers one report per episode, reviving and then releasing a dormant parent', async () => {
    const { ledger, sessions } = await setup();
    expect(await ledger.openEpisode('child')).toEqual({ episode: 1, state: 'open', steers: 0 });
    expect(await ledger.recordSteer('child', 1)).toBe(1);
    expect(
      await ledger.reportFromHost({
        key: 'calendar:occ-1',
        childSessionId: 'child',
        parentSessionId: 'parent',
        workspaceId: 'ws',
        outcome: 'failed',
        summary: 'Calendar event failed.',
        context: { source: 'calendar', title: 'Nightly\nsync', error: 'x'.repeat(500) },
      }),
    ).toBe('merged');

    expect(
      await ledger.reportFromChild({ childSessionId: 'child', outcome: 'blocked', text: 'Need a token.' }),
    ).toEqual({
      duplicate: false,
    });
    expect(await ledger.reportFromChild({ childSessionId: 'child', outcome: 'done', text: 'again' })).toEqual({
      duplicate: true,
    });
    await ledger.sweep();
    expect(sessions.revive).toHaveBeenCalledWith('parent', { automatic: true });

    let settle!: () => void;
    const admit = vi.fn<PoChildReportSink['admit']>(async () => ({ settled: new Promise<void>((r) => (settle = r)) }));
    ledger.attachParentSink({ sessionId: 'parent', workspaceId: 'ws' }, { admit });
    await ledger.sweep();
    expect(admit).toHaveBeenCalledTimes(1);
    const [message, requestId] = admit.mock.calls[0]!;
    expect(message.type).toBe(PO_CHILD_REPORT_TYPE);
    expect(message.text).toContain('ended: blocked');
    expect(message.text).toContain('Report: Need a token.');
    expect(message.text).toContain('Calendar event failed.');
    expect(message.text).toContain('calendar "Nightly sync"');
    expect(message.text).not.toContain('x'.repeat(301));
    expect(message.details.notice).toMatch(/^Child report · .+ blocked$/);
    expect(message.text).toContain(
      'Close it with sessions.close only once its work is finished; closing is final for you.',
    );
    expect(message.text).not.toContain('If no more work is needed');
    expect(requestId).toBe('child-report:episode:child:1');

    expect(sessions.release).not.toHaveBeenCalled();
    settle();
    await vi.waitFor(() => expect(sessions.release).toHaveBeenCalledWith('parent', { onlyIfIdle: true }));

    await ledger.sweep();
    expect(admit).toHaveBeenCalledTimes(1);
    expect(
      await ledger.reportFromHost({
        key: 'calendar:occ-1b',
        childSessionId: 'child',
        parentSessionId: 'parent',
        workspaceId: 'ws',
        outcome: 'done',
        summary: 'Late host report.',
        unlessChildReportedSince: 0,
      }),
    ).toBe('skipped');
    expect(await ledger.openEpisode('child')).toEqual({ episode: 2, state: 'open', steers: 0 });
    await ledger.close();
  });

  it('files a host report for a run without a session once, by key', async () => {
    const { ledger, sessions } = await setup();
    const admit = vi.fn<PoChildReportSink['admit']>(async () => undefined);
    await sessions.revive?.('parent', { automatic: true });
    ledger.attachParentSink({ sessionId: 'parent', workspaceId: 'ws' }, { admit });
    const input = {
      key: 'calendar:occ-2',
      parentSessionId: 'parent',
      workspaceId: 'ws',
      outcome: 'failed' as const,
      summary: 'Could not start.',
      context: { errorClass: 'prelaunch' as const },
    };
    expect(await ledger.reportFromHost(input)).toBe('accepted');
    expect(await ledger.reportFromHost(input)).toBe('skipped');
    await expect(ledger.reportFromHost({ ...input, context: {} })).rejects.toThrow('conflict');
    await ledger.sweep();
    expect(admit).toHaveBeenCalledTimes(1);
    expect(sessions.release).not.toHaveBeenCalled();
    await ledger.close();
  });

  it('delivers now for a child with no open episode, and waits on the child only when asked to', async () => {
    const { ledger } = await setup();
    const base = { childSessionId: 'child', parentSessionId: 'parent', workspaceId: 'ws', summary: 'Run ended.' };
    // A child that never took a turn never idles; the report must not wait on it.
    expect(await ledger.reportFromHost({ ...base, key: 'workflow:k:1', outcome: 'done' })).toBe('accepted');
    // Filed as a reported episode, so a settle landing after it does not steer the child to report again.
    expect(await ledger.currentEpisode('child')).toMatchObject({ episode: 1, state: 'reported' });
    // Right before steering the child, the host opens an episode and parks its outcome there.
    expect(await ledger.reportFromHost({ ...base, key: 'workflow:k:2', outcome: 'failed', awaitChild: true })).toBe(
      'merged',
    );
    expect(await ledger.currentEpisode('child')).toMatchObject({ episode: 2, state: 'open' });
    // The child never reports: the fallback keeps the host's outcome, not a generic interruption.
    await ledger.reportFromChild({
      childSessionId: 'child',
      outcome: 'interrupted',
      text: '',
      fallback: { errorClass: 'steer_cap' },
    });
    const admit = vi.fn<PoChildReportSink['admit']>(async () => undefined);
    ledger.attachParentSink({ sessionId: 'parent', workspaceId: 'ws' }, { admit });
    await ledger.sweep();
    expect(admit.mock.calls.flatMap(([message]) => message.details.reports as { outcome: string }[])).toEqual([
      expect.objectContaining({ key: 'workflow:k:1', outcome: 'done' }),
      expect.objectContaining({ key: 'episode:child:2', outcome: 'failed' }),
    ]);
    await ledger.close();
  });

  it('ends a page with a close hint only when every child on it is done', async () => {
    const { ledger } = await setup();
    try {
      const admit = vi.fn<PoChildReportSink['admit']>(async () => undefined);
      ledger.attachParentSink({ sessionId: 'parent', workspaceId: 'ws' }, { admit });
      await ledger.openEpisode('child');
      await ledger.reportFromChild({ childSessionId: 'child', outcome: 'done', text: 'Shipped.' });
      await ledger.sweep();
      const done = admit.mock.calls.at(-1)![0].text;
      expect(done).toContain('close the child with sessions.close({ sessionId })');
      expect(done).toContain('Closing is final for you');
      expect(done).not.toContain('Resolve any blocker');

      const base = { parentSessionId: 'parent', workspaceId: 'ws', summary: 'Calendar run ended.' };
      expect(await ledger.reportFromHost({ ...base, key: 'calendar:no-session', outcome: 'done' })).toBe('accepted');
      await ledger.sweep();
      const run = admit.mock.calls.at(-1)![0].text;
      expect(run).toContain('A run you started ended: done.');
      expect(run).not.toContain('sessions.close');
      expect(run).toContain('Resolve any blocker it reports, or continue the work.');
    } finally {
      await ledger.close();
    }
  });
  it('admits only one terminal report when the child and fallback race', async () => {
    const { ledger, sessions } = await setup();
    try {
      await sessions.revive?.('parent', { automatic: true });
      const admit = vi.fn<PoChildReportSink['admit']>(async () => undefined);
      ledger.attachParentSink({ sessionId: 'parent', workspaceId: 'ws' }, { admit });
      await ledger.openEpisode('child');
      const decisions = await Promise.all([
        ledger.reportFromChild({ childSessionId: 'child', outcome: 'done', text: 'Done.' }),
        ledger.reportFromChild({
          childSessionId: 'child',
          outcome: 'interrupted',
          text: '',
          fallback: { errorClass: 'steer_cap' },
        }),
      ]);
      expect(decisions.filter(({ duplicate }) => !duplicate)).toHaveLength(1);
      await ledger.sweep();
      expect(admit).toHaveBeenCalledTimes(1);
      expect(admit.mock.calls[0]?.[1]).toBe('child-report:episode:child:1');
    } finally {
      await ledger.close();
    }
  });

  it('bounds concurrent live and recovery delivery, paging across tied timestamps and parent IDs', async () => {
    const { ledger, database, live, notices } = await setup();
    const parents = Array.from({ length: 70 }, (_, i) => `p${i}`);
    const expected: string[] = [];
    const received: string[] = [];
    const batches: number[] = [];
    let active = 0;
    let peak = 0;
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    try {
      await database.transaction(async (sql) => {
        for (const parent of parents) {
          live.add(parent);
          for (let i = 0; i < (parent === 'p0' ? 99 : 1); i++) {
            const key = `${parent}:${i}`;
            expected.push(key);
            await sql.run(
              `INSERT INTO agimon_ai_po_network_32181186_reports (report_key,parent_session_id,workspace_id,state,reported_at,updated_at)
              VALUES (?, ?, 'ws', 'reported', 1, 1)`,
              key,
              parent,
            );
          }
        }
      });
      for (const sessionId of parents)
        ledger.attachParentSink(
          { sessionId, workspaceId: 'ws' },
          {
            async admit(message) {
              peak = Math.max(peak, ++active);
              const reports = message.details.reports as { key: string }[];
              batches.push(reports.length);
              await blocked;
              received.push(...reports.map((r) => r.key));
              active--;
            },
          },
        );
      const recovery = ledger.sweep();
      await vi.waitFor(() => expect(active).toBe(4));
      unblock();
      await recovery;
      await ledger.sweep();
      expect(peak).toBe(4);
      expect(Math.max(...batches)).toBe(32);
      expect(received.filter((k) => k.startsWith('p0:'))).toEqual(expected.slice(0, 99));
      expect(received.sort()).toEqual(expected.sort());
      expect(notices).toEqual([]);
    } finally {
      unblock();
      await ledger.close();
    }
  });

  it('recovers multiple pages of stale open children only after two consecutive observations', async () => {
    const { ledger, database, live } = await setup();
    try {
      live.add('parent');
      await database.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 70)
        INSERT INTO agimon_ai_po_network_32181186_reports (report_key,child_session_id,episode,parent_session_id,workspace_id,state,updated_at)
        SELECT 'episode:c'||i||':1','c'||i,1,'parent','ws','open',1 FROM n`);
      const admit = vi.fn<PoChildReportSink['admit']>(async () => undefined);
      ledger.attachParentSink({ sessionId: 'parent', workspaceId: 'ws' }, { admit });
      await ledger.sweep();
      expect(admit).not.toHaveBeenCalled();
      live.add('c33');
      await ledger.sweep();
      expect(admit.mock.calls.map(([m]) => (m.details.reports as unknown[]).length)).toEqual([32, 32, 5]);
      expect(await ledger.currentEpisode('c33')).toMatchObject({ state: 'open' });
    } finally {
      await ledger.close();
    }
  });

  it('retries a rejected page without acknowledging later rows or releasing before all turns settle', async () => {
    const { ledger, database, sessions } = await setup();
    let settle!: () => void;
    const last = new Promise<void>((resolve) => {
      settle = resolve;
    });
    let reject = true;
    const admitted: string[] = [];
    try {
      await database.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 66)
        INSERT INTO agimon_ai_po_network_32181186_reports (report_key,parent_session_id,workspace_id,state,reported_at,updated_at)
        SELECT 'r'||i,'parent','ws','reported',1,1 FROM n`);
      ledger.attachParentSink(
        { sessionId: 'parent', workspaceId: 'ws' },
        {
          async admit(message) {
            if (reject) throw new Error('not admitted');
            admitted.push(...(message.details.reports as { key: string }[]).map((r) => r.key));
            return { settled: admitted.length === 66 ? last : Promise.resolve() };
          },
        },
      );
      await ledger.sweep();
      expect(
        await database.get(
          `SELECT COUNT(*) AS total FROM agimon_ai_po_network_32181186_reports WHERE state='reported'`,
        ),
      ).toEqual({
        total: 66,
      });
      expect(
        await database.get(
          `SELECT COUNT(*) AS total FROM agimon_ai_po_network_32181186_reports WHERE admit_failures > 0`,
        ),
      ).toEqual({
        total: 32,
      });
      reject = false;
      await ledger.sweep();
      expect(admitted).toEqual(Array.from({ length: 66 }, (_, i) => `r${i + 1}`));
      expect(sessions.release).not.toHaveBeenCalled();
      settle();
      await vi.waitFor(() => expect(sessions.release).toHaveBeenCalledTimes(1));
    } finally {
      settle();
      await ledger.close();
    }
  });
});
