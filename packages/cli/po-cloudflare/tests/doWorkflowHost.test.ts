import type { PoSessionStarter } from '@agimon-ai/po-core/packageApi';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { describe, expect, it, vi } from 'vitest';

import { DoFileStore } from '../src/composition/doFileSystem';
import {
  bindDoWorkflowAuthority,
  bindDoWorkflowStepAuthority,
  createDoWorkflowHost,
  readWorkflowLaunchAuthority,
} from '../src/composition/doWorkflowHost';
import { SessionBlobs } from '../src/composition/sessionBlobs';
import { fileFixture as fixture } from './support/fileFixture';

describe('DO SQLite workflow host', () => {
  it.each([
    'valid',
    'missing',
    'wrong profile',
    'revoked',
    'changed during admission',
    'owner replaced',
    'legacy grant',
    'changed predecessor fingerprint',
    'changed successor fingerprint',
  ] as const)('hands off the exact predecessor authority before dispatch: %s', async (scenario) => {
    const { storage, files, database } = fixture();
    const original = { issuer: 'https://accounts.example', subject: 'original-member', org: 'the-org' };
    const pin = {
      ref: { scope: 'org' as const, id: 'writer' },
      version: 3,
      personaPrompt: 'Original persona',
      identity: { name: 'Writer v3' },
    };
    const current = { ...pin, version: 4, personaPrompt: 'New parent persona', identity: { name: 'Writer v4' } };
    const fingerprint = 'a'.repeat(64);
    const changed = 'b'.repeat(64);
    try {
      const active = createDoWorkflowHost(storage, files).durable!;
      const authority = bindDoWorkflowAuthority(
        storage,
        'launcher',
        original.org,
        pin.ref.id,
        active.assertOwnership,
        async () => pin,
      );
      if (scenario === 'legacy grant') {
        database.exec(
          'CREATE TABLE po_workflow_launch_authority (run_id TEXT PRIMARY KEY, member TEXT NOT NULL, pin TEXT NOT NULL)',
        );
        database
          .prepare('INSERT INTO po_workflow_launch_authority VALUES (?, ?, ?)')
          .run('predecessor', JSON.stringify(original), JSON.stringify(pin));
        expect(readWorkflowLaunchAuthority(storage, 'predecessor')?.pin).toBe(JSON.stringify(pin));
        await expect(authority.prepareRecoveryAuthority('predecessor', 'launcher', fingerprint)).rejects.toThrow(
          'inheritance is unavailable',
        );
      } else {
        await authority.registerLaunchAuthority('predecessor', 'launcher', original, fingerprint);
      }
      await authority.registerLaunchAuthority(
        'unrelated',
        'launcher',
        { ...original, subject: 'another-member' },
        changed,
      );
      // Rebuild the host on the same disk. Today's pin is only an admission check.
      const replacement = createDoWorkflowHost(storage, files).durable!;
      const admit = vi.fn<(member: PoSessionStarter) => Promise<typeof pin | undefined>>(async () => current);
      const recovering = bindDoWorkflowAuthority(
        storage,
        'launcher',
        original.org,
        pin.ref.id,
        replacement.assertOwnership,
        admit,
      );
      const launch = vi.fn(() => readWorkflowLaunchAuthority(storage, 'successor'));
      const handoff = async () => {
        const id = scenario === 'missing' ? 'no-such-run' : 'predecessor';
        const publish = await recovering.prepareRecoveryAuthority(
          id,
          'launcher',
          scenario === 'changed predecessor fingerprint' ? changed : fingerprint,
        );
        if (scenario === 'revoked') admit.mockResolvedValueOnce(undefined);
        if (scenario === 'changed during admission')
          admit.mockImplementationOnce(async () => {
            database
              .prepare('UPDATE po_workflow_launch_authority SET pin = ? WHERE run_id = ?')
              .run(JSON.stringify(current), id);
            return current;
          });
        if (scenario === 'owner replaced') createDoWorkflowHost(storage, files);
        await publish('successor', scenario === 'changed successor fingerprint' ? changed : fingerprint);
        return launch();
      };
      if (scenario === 'wrong profile')
        database
          .prepare('UPDATE po_workflow_launch_authority SET pin = ? WHERE run_id = ?')
          .run(JSON.stringify({ ...pin, ref: { ...pin.ref, id: 'other' } }), 'predecessor');
      if (scenario === 'valid') {
        expect(await handoff()).toEqual({ member: JSON.stringify(original), pin: JSON.stringify(pin), fingerprint });
        expect(admit.mock.calls).toEqual([[original], [original]]);
        expect(launch).toHaveBeenCalledOnce();
      } else {
        await expect(handoff()).rejects.toThrow(
          scenario === 'owner replaced' ? 'ownership changed' : 'inheritance is unavailable',
        );
        expect(readWorkflowLaunchAuthority(storage, 'successor')).toBeUndefined();
        expect(launch).not.toHaveBeenCalled();
      }
    } finally {
      database.close();
    }
  });

  it('rechecks the exact child binding, member and owner before model dispatch', async () => {
    const { storage, files, database } = fixture();
    const original = { issuer: 'https://accounts.example', subject: 'original-member', org: 'the-org' };
    const pin = { ref: { scope: 'org' as const, id: 'writer' }, version: 3, personaPrompt: 'Original persona' };
    const refreshed = { ...pin, version: 4, personaPrompt: 'New parent persona' };
    const request = {
      org: original.org,
      profile: pin.ref.id,
      runId: 'run',
      childId: 'child',
      stepKey: 'step',
      reopen: false,
    };
    const unavailable = 'inheritance is unavailable';
    try {
      const host = createDoWorkflowHost(storage, files).durable!;
      const grant = bindDoWorkflowAuthority(
        storage,
        'launcher',
        original.org,
        pin.ref.id,
        host.assertOwnership,
        async () => pin,
      );
      await grant.registerLaunchAuthority(request.runId, 'launcher', original, 'a'.repeat(64));
      const admit = vi.fn<(member: PoSessionStarter) => Promise<typeof pin | undefined>>(async () => refreshed);
      const bind = (child: typeof request) => bindDoWorkflowStepAuthority(storage, child, host.assertOwnership, admit);
      (await bind(request)).commit();
      await expect(bind({ ...request, reopen: true, stepKey: 'other' })).rejects.toThrow(unavailable);
      const { actor, operationModelPrompt } = await bind({ ...request, reopen: true });
      expect(actor).toEqual({ kind: 'member', issuer: original.issuer, subject: original.subject });
      await expect(operationModelPrompt([actor], BACKGROUND_CONTEXT, pin.version)).resolves.toEqual({
        version: pin.version,
        content: pin.personaPrompt,
      });
      expect(admit.mock.calls).toEqual([[original], [original], [original]]);
      await expect(operationModelPrompt([{ ...actor, subject: 'other' }], BACKGROUND_CONTEXT)).rejects.toThrow(
        unavailable,
      );
      await expect(operationModelPrompt([actor], BACKGROUND_CONTEXT, refreshed.version)).rejects.toThrow(unavailable);
      admit.mockResolvedValueOnce(undefined);
      await expect(operationModelPrompt([actor], BACKGROUND_CONTEXT)).rejects.toThrow(unavailable);
      admit.mockImplementationOnce(async () => {
        createDoWorkflowHost(storage, files);
        return refreshed;
      });
      await expect(operationModelPrompt([actor], BACKGROUND_CONTEXT)).rejects.toThrow('ownership changed');
    } finally {
      database.close();
    }
  });

  it('binds a parked handoff once to the exact run, child, step and approval', async () => {
    const { storage, files, database } = fixture();
    const member = { issuer: 'https://accounts.example', subject: 'enabler', org: 'org' };
    const pin = { ref: { scope: 'org' as const, id: 'writer' }, version: 1, personaPrompt: 'Original persona' };
    const fingerprint = 'a'.repeat(64);
    const request = {
      org: member.org,
      profile: pin.ref.id,
      runId: 'initial',
      childId: 'child',
      stepKey: JSON.stringify(['job', 'step', 0]),
      reopen: false,
    };
    const entry = {
      slot: 'main/0',
      stepName: 'step',
      sessionId: request.childId,
      approvalIds: ['approved'],
      timeoutAttempt: 0,
    };
    const parked = {
      parkedRunId: request.runId,
      epoch: 'epoch',
      job: 'job',
      jobAttempt: 1,
      matrixIndex: 0,
      entries: [entry],
    };
    const unavailable = 'inheritance is unavailable';
    try {
      const { assertOwnership } = createDoWorkflowHost(storage, files).durable!;
      const admit = vi.fn(async (_member: PoSessionStarter) => pin);
      const grant = bindDoWorkflowAuthority(storage, 'launcher', member.org, pin.ref.id, assertOwnership, admit);
      await grant.registerLaunchAuthority(request.runId, 'launcher', member, fingerprint);
      const bind = (child: typeof request) => bindDoWorkflowStepAuthority(storage, child, assertOwnership, admit);
      const original = await bind(request);
      original.commit();
      const prepare = (wait: typeof parked) =>
        grant.prepareRecoveryAuthority(request.runId, 'launcher', fingerprint, wait);
      for (const invalid of [
        { ...parked, parkedRunId: 'different' },
        { ...parked, matrixIndex: 1 },
        { ...parked, entries: [{ ...entry, sessionId: 'unbound' }] },
        { ...parked, entries: [{ ...entry, approvalIds: ['approved', 'other'] }] },
      ])
        await expect(prepare(invalid)).rejects.toThrow(unavailable);
      const publish = await prepare(parked);
      await publish('successor', fingerprint);
      await expect(publish('duplicate', fingerprint)).rejects.toThrow(unavailable);
      await expect(original.verify()).rejects.toThrow(unavailable);
      const successor = { ...request, runId: 'successor', reopen: true };
      await expect(bind({ ...successor, reopen: false })).rejects.toThrow(unavailable);
      await expect(bind({ ...successor, childId: 'different' })).rejects.toThrow(unavailable);
      await expect(bind({ ...successor, childId: 'different', reopen: false })).rejects.toThrow(unavailable);
      const resumed = await bind(successor);
      const checks = admit.mock.calls.length;
      expect(() => resumed.verifyApproval('other')).toThrow(unavailable);
      expect(admit.mock.calls).toHaveLength(checks);
      await expect(resumed.verifyApproval(entry.approvalIds[0]!)).resolves.toBeUndefined();
      expect(admit).toHaveBeenLastCalledWith(member);
      const later = await bind({
        ...successor,
        childId: 'later',
        stepKey: JSON.stringify(['job', 'later', 0]),
        reopen: false,
      });
      later.commit();
      await expect(later.verifyApproval('later approval')).resolves.toBeUndefined();
      expect(readWorkflowLaunchAuthority(storage, 'successor')?.pin).toBe(JSON.stringify(later.pin));
      expect(later.actor).toEqual(resumed.actor);
    } finally {
      database.close();
    }
  });

  it('journals before effects, reuses completed steps and refuses an unknown outcome after eviction', async () => {
    const { storage, files, database } = fixture();
    const request = { env: { WORKFLOW_RUN_KEY: 'run', WORKFLOW_JOB_NAME: 'job' }, stepName: 'done', attempt: 1 };
    let effects = 0;
    try {
      const first = createDoWorkflowHost(storage, files).durable!;
      const completed = await first.executeStep!(request, async () => {
        expect(first.interruptionReason!('run')).toBeDefined();
        effects++;
        return { completion: Promise.resolve({ exitCode: 0 }), stop: async () => {} };
      });
      expect(await completed.completion).toEqual({ exitCode: 0 });
      expect(first.interruptionReason!('run')).toBeUndefined();
      await first.executeStep!({ ...request, stepName: 'unknown' }, async () => {
        effects++;
        return { completion: new Promise(() => {}), stop: async () => {} };
      });
      const replacement = createDoWorkflowHost(storage, files).durable!;
      const start = async () => {
        effects++;
        return { completion: Promise.resolve({ exitCode: 0 }), stop: async () => {} };
      };
      expect(await (await replacement.executeStep!(request, start)).completion).toMatchObject({ exitCode: 0 });
      const unknown = await replacement.executeStep!({ ...request, stepName: 'unknown' }, start);
      expect(await unknown.completion).toMatchObject({
        error: expect.objectContaining({
          message: 'This step may have executed before the host restarted. Recovery requires confirmation.',
        }),
      });
      expect(replacement.interruptionReason!('run')).toBe(
        'This step may have executed before the host restarted. Recovery requires confirmation.',
      );
      expect(effects).toBe(2);
      await expect(first.executeStep!({ ...request, stepName: 'fenced' }, start)).rejects.toThrow('ownership changed');
      expect(effects).toBe(2);
    } finally {
      database.close();
    }
  });

  it('publishes exclusively, pins artifact bytes and fences obsolete owners', async () => {
    const { storage, files, database } = fixture();
    try {
      const first = createDoWorkflowHost(storage, files);
      await first.writeExclusive('/home/po/run.json', 'one');
      await expect(first.writeExclusive('/home/po/run.json', 'two')).rejects.toHaveProperty('code', 'EEXIST');
      await first.publishExclusive('/home/po/run.json', '/home/po/published.json');
      await expect(first.publishExclusive('/home/po/run.json', '/home/po/published.json')).rejects.toHaveProperty(
        'code',
        'EEXIST',
      );
      expect(database.prepare('SELECT inline_bytes_total FROM po_fs_meta').get()).toEqual({ inline_bytes_total: 6 });
      expect(
        database.prepare("SELECT COUNT(DISTINCT file_rev) AS n FROM po_fs_entries WHERE parent = '/home/po'").get(),
      ).toEqual({ n: 2 });
      expect(
        database.prepare("SELECT sql FROM sqlite_master WHERE name='po_workflow_attempts_pending'").get()?.sql,
      ).toContain('WHERE result IS NULL');
      const artifact = await first.openArtifact('/home/po/published.json');
      await files.view().writeFile('/home/po/published.json', 'replacement', BACKGROUND_CONTEXT);
      expect(new TextDecoder().decode(await artifact!.readRange(0, 2))).toBe('one');
      await artifact!.close();
      expect(await artifact!.readRange(0, 2)).toBeUndefined();
      const second = createDoWorkflowHost(storage, files);
      expect(second.durable!.owner.generation).toBe(first.durable!.owner.generation + 1);
      expect(second.durable!.isOwnerAlive(first.durable!.owner)).toBe(false);
      await expect(first.writeExclusive('/home/po/stale', 'no')).rejects.toThrow('ownership changed');
      expect(files.get('/home/po/stale')).toBeUndefined();
    } finally {
      database.close();
    }
  });

  it('fences recovery release and refuses non-SQLite publication', async () => {
    const { storage, files, database } = fixture();
    try {
      const first = createDoWorkflowHost(storage, files);
      const release = await first.acquireRecoveryLock('/claim', {});
      await expect(first.acquireRecoveryLock('/claim', {})).rejects.toHaveProperty('code', 'ELOCKED');
      const second = createDoWorkflowHost(storage, files);
      const releaseSecond = await second.acquireRecoveryLock('/claim', {});
      await expect(release()).rejects.toThrow('ownership changed');
      await expect(second.acquireRecoveryLock('/claim', {})).rejects.toHaveProperty('code', 'ELOCKED');
      await releaseSecond();
      await (
        await second.acquireRecoveryLock('/claim', {})
      )();
      await expect(second.writeExclusive('/workspace/routed', 'no')).rejects.toThrow(
        'routed Computer and R2 paths are not supported',
      );
      expect(files.get('/workspace/routed')).toBeUndefined();
    } finally {
      database.close();
    }
  });
});

it.each(['copy', 'ownership', 'source', 'destination'])('guards hybrid workflow publication: %s', async (scenario) => {
  const { database, storage, files } = fixture();
  const acquire = vi.fn();
  const put = vi.fn().mockResolvedValue({});
  const cancel = vi.fn();
  const blobs = new SessionBlobs(storage, {
    org: 'one',
    workspace: 'ws',
    bucket: { put } as unknown as SessionBlobs['access']['bucket'],
    acquire,
    cancel,
    schedule: vi.fn(),
    release: vi.fn(),
  });
  const host = createDoWorkflowHost(storage, files, blobs).durable!;
  const src = '/home/po/src';
  const dst = '/home/po/dst';
  try {
    await host.writeExclusive(src, 'x');
    expect(put).not.toHaveBeenCalled();
    const large = new Uint8Array(131073);
    if (scenario === 'copy') {
      await host.writeExclusive(dst, large);
      await host.publishExclusive(dst, dst + '2');
      await expect(host.publishExclusive(dst, dst + '2')).rejects.toHaveProperty('code', 'EEXIST');
      expect(put).toHaveBeenCalledOnce();
      expect(acquire).toHaveBeenCalledOnce();
      expect(database.prepare('SELECT ref_count FROM po_fs_session_blob_counts').get()).toEqual({ ref_count: 2 });
      database.prepare('DELETE FROM po_fs_entries WHERE path=?').run(dst);
      expect(database.prepare('SELECT ref_count FROM po_fs_session_blob_counts').get()).toEqual({ ref_count: 1 });
      expect(database.prepare('SELECT storage_mode,size FROM po_fs_entries WHERE path=?').get(dst + '2')).toEqual({
        storage_mode: 'r2',
        size: large.length,
      });
      return;
    }
    if (scenario === 'source') {
      database.exec('UPDATE po_fs_meta SET inline_bytes_total=16777216');
      acquire.mockImplementationOnce(() => files.put(src, 'file', new Uint8Array([120])));
      await expect(host.publishExclusive(src, dst)).rejects.toThrow('Source changed');
    } else if (scenario === 'ownership') {
      acquire.mockImplementationOnce(() => createDoWorkflowHost(storage, files, blobs));
      await expect(host.writeExclusive(dst, large)).rejects.toThrow('ownership changed');
    } else {
      acquire.mockImplementationOnce(() => host.writeExclusive(dst, ''));
      await expect(host.writeExclusive(dst, large)).rejects.toHaveProperty('code', 'EEXIST');
    }
    expect(database.prepare('SELECT size FROM po_fs_entries WHERE path=?').get(dst)).toEqual(
      scenario === 'destination' ? { size: 0 } : undefined,
    );
    expect(database.prepare('SELECT ref_count FROM po_fs_session_blob_counts').all()).toEqual([]);
    await blobs.flush();
    expect(cancel).toHaveBeenCalledOnce();
  } finally {
    database.close();
  }
});

it('streams pinned workflow blobs on demand with bounded reads and stable validators', async () => {
  const { database, storage } = fixture();
  const get = vi.fn(async (_key: string, { range }: { range: { length: number } }) => ({
    body: {},
    arrayBuffer: async () => new ArrayBuffer(range.length),
  }));
  const blobs = new SessionBlobs(storage, {
    org: 'one',
    workspace: 'ws',
    bucket: { put: vi.fn().mockResolvedValue({}), get } as unknown as SessionBlobs['access']['bucket'],
    acquire: vi.fn(),
    cancel: vi.fn(),
    release: vi.fn(),
    schedule: vi.fn(),
  });
  try {
    const files = new DoFileStore(storage, 'workflow', {}, blobs);
    const host = createDoWorkflowHost(storage, files, blobs);
    const target = '/home/po/artifact';
    const limit = 1024 * 1024;
    await host.writeExclusive(target, new Uint8Array(limit + 5));
    const first = (await host.openArtifact(target))!;
    const second = (await host.openArtifact(target))!;
    expect(first.version).toEqual(second.version);
    expect(get).not.toHaveBeenCalled();
    expect(await first.readRange(0, limit)).toBeUndefined();
    const reader = first.stream(0, limit + 4).getReader();
    expect((await reader.read()).value).toHaveLength(limit);
    expect((await reader.read()).value).toHaveLength(5);
    expect((await reader.read()).done).toBe(true);
    expect(get.mock.calls.map(([, options]) => options.range)).toEqual([
      { offset: 0, length: limit },
      { offset: limit, length: 5 },
    ]);
    await files.put(target, 'file', new Uint8Array());
    expect(await second.readRange(0, 1)).toBeUndefined();
    await first.close();
    await second.close();
  } finally {
    database.close();
  }
});
