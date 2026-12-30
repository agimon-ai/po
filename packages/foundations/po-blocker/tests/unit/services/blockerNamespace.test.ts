import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoOperationalBlockersService, PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import { expect, it, vi } from 'vitest';

import { blockerOrigin } from '../../../src/services/blockerAuthority';
import { createBlockerNamespace } from '../../../src/services/blockerNamespace';

const report = { requestId: 'r', action: 'Publish', category: 'access' };
const target = { blockerId: 'b', expectedRevision: 2 };
const partition = '["w","s"]';
function bind(sessionId = 's', caller: PoCodemodeRun['caller'] = 'main') {
  const disposers: (() => void)[] = [];
  const controller = new AbortController();
  const run: PoCodemodeRun = {
    sessionId,
    caller,
    signal: controller.signal,
    onDispose: (dispose) => disposers.push(dispose),
  };
  const page = { coverage: { sourceId: 'source', state: 'ready', sourceRevision: 1 }, records: [] } as const;
  const service = {
    report: vi.fn<PoOperationalBlockersService['report']>().mockResolvedValue({ status: 'unavailable' }),
    mutate: vi
      .fn<PoOperationalBlockersService['mutate']>()
      .mockResolvedValue({ status: 'conflict', currentRevision: 3 }),
    list: vi.fn().mockResolvedValue(page),
    history: vi.fn().mockResolvedValue(page),
    onChanged: vi.fn(),
  };
  const verifyCaller = vi
    .fn<PoPositionsService['verifyCaller']>()
    .mockReturnValue({ ok: false, reason: 'not-assigned' });
  const verifyLink = vi.fn<import('../../../src/services/blockerAuthority').VerifyLink>();
  const namespace = createBlockerNamespace({
    sessionId: 's',
    verifyLink,
    assertAvailable: vi.fn(),
    origin: () => blockerOrigin('w', 's', { verifyCaller }),
    service: () => service,
  });
  const members = namespace.bind(run) as Record<string, (input?: unknown) => Promise<unknown>>;
  return {
    namespace,
    verifyLink,
    run,
    members,
    service,
    verifyCaller,
    page,
    controller,
    dispose: () => disposers.forEach((dispose) => dispose()),
  };
}

it('keeps discovery in sync with the bound members', async () => {
  const { namespace, run, members } = bind();
  assertCodemodeContract({
    namespace,
    run,
    examples: `
 await blockers.report({requestId:'r',category:'technical',action:'Publish',links:['session']});
 await blockers.get({blockerId:'b'});
 // @ts-expect-error no caller partition
 blockers.list({authorityPartition:'other'});
 // @ts-expect-error revision required
 blockers.cancel({blockerId:'b'});
 `,
    fixtures: [{ member: 'list', result: await members.list() }],
  });
});
it('rejects fabricated authority, links and missing fences before dispatch', async () => {
  const { members, service } = bind();
  for (const extra of [
    { origin: {} },
    { workspaceId: 'other' },
    { seat: {} },
    { authorityPartition: 'fake' },
    { links: [{ kind: 'task' }] },
  ])
    await expect(members.report({ ...report, ...extra })).rejects.toThrow(TypeError);
  await expect(members.attach({ ...target, link: { entity: { kind: 'session', id: 'other' } } })).rejects.toThrow(
    TypeError,
  );
  await expect(members.update({ ...target, changes: { seat: {} } })).rejects.toThrow(TypeError);
  await expect(members.retry({ blockerId: 'b' })).rejects.toThrow(TypeError);
  await expect(members.list({ authorityPartition: 'fake' })).rejects.toThrow(TypeError);
  expect(service.report).not.toHaveBeenCalled();
  expect(service.mutate).not.toHaveBeenCalled();
  expect(service.list).not.toHaveBeenCalled();
});
it('derives live tenure and canonical links and does not downgrade revoked authority', async () => {
  const { members, service, verifyCaller } = bind();
  const position = {
    id: 'p',
    title: 'Lead',
    role: 'lead',
    workspaceId: 'w',
    holderSessionId: 's',
    tenure: 3,
    tenureOpen: true,
    revision: 1,
  } as const;
  verifyCaller.mockReturnValue({ ok: true, position });
  await members.report({ ...report, links: ['session'] });
  const origin = {
    workspaceId: 'w',
    sessionId: 's',
    authorityPartition: partition,
    seat: { positionId: 'p', tenureId: '3' },
  };
  const link = {
    relation: 'blocks',
    entity: { kind: 'session', authorityPartition: partition, ownerType: 'workspace', ownerId: 'w', id: 's' },
  };
  expect(service.report).toHaveBeenCalledWith(origin, { ...report, links: [link] });
  await members.attach({ ...target, link: 'session' });
  expect(service.mutate).toHaveBeenCalledWith(origin, {
    ...target,
    kind: 'attach',
    authorityPartition: partition,
    link,
  });
  verifyCaller.mockReturnValue({ ok: false, reason: 'tenure-ended' });
  await expect(members.resolve(target)).rejects.toThrow('authority');
  verifyCaller.mockReturnValue({ ok: true, position: { ...position, workspaceId: 'elsewhere' } });
  await expect(members.report(report)).rejects.toThrow('authority');
});
it('partitions every read, detaches pages and propagates conflicts', async () => {
  const { members, service, page } = bind();
  expect(await members.list()).not.toBe(page);
  await members.get({ blockerId: 'b' });
  await members.history({ blockerId: 'b', limit: 5 });
  expect(service.list).toHaveBeenCalledWith({ authorityPartition: partition, limit: 25 });
  expect(service.list).toHaveBeenCalledWith({ authorityPartition: partition, limit: 1, blockerId: 'b' });
  expect(service.history).toHaveBeenCalledWith({ authorityPartition: partition, limit: 5, blockerId: 'b' });
  for (const kind of ['retry', 'resolve', 'cancel']) {
    await expect(members[kind](target)).resolves.toEqual({ status: 'conflict', currentRevision: 3 });
    expect(service.mutate).toHaveBeenCalledWith(blockerOrigin('w', 's'), {
      ...target,
      authorityPartition: partition,
      kind,
    });
  }
});
it('refuses cross-session, child, aborted and disposed runs', async () => {
  expect(() => bind('other')).toThrow();
  expect(() => bind('s', 'child')).toThrow();
  const aborted = bind();
  aborted.controller.abort();
  await expect(aborted.members.list()).rejects.toThrow();
  const disposed = bind();
  disposed.dispose();
  await expect(disposed.members.list()).rejects.toThrow('disposed');
});

it('verifies every task and objective before dispatch and derives task scope', async () => {
  const { members, verifyLink, service } = bind();
  const task = { kind: 'task', taskId: 3 };
  const objective = { kind: 'objective', ownerType: 'position', ownerId: 'p', objectiveId: 'o', revision: 1 };
  const links = [task, { ...task, taskId: 4 }, objective];
  verifyLink.mockResolvedValue(true);
  await members.report({ ...report, links });
  const origin = blockerOrigin('w', 's');
  expect(service.report).toHaveBeenCalledWith(origin, {
    ...report,
    links: links.map((ref) => ({
      relation: 'blocks',
      entity: ref.kind === 'task' ? { ...origin, ...ref } : { ...ref, authorityPartition: partition },
    })),
  });
  expect(verifyLink).toHaveBeenCalledTimes(3);
  await members.attach({ ...target, link: objective });
  expect(service.mutate).toHaveBeenCalledOnce();
  verifyLink.mockResolvedValue(false);
  await expect(members.report({ ...report, links: ['session', task] })).rejects.toThrow('authority');
  await expect(members.attach({ ...target, link: objective })).rejects.toThrow('authority');
  await expect(members.attach({ ...target, link: { ...task, sessionId: 'fake' } })).rejects.toThrow(TypeError);
  expect(service.report).toHaveBeenCalledOnce();
  expect(service.mutate).toHaveBeenCalledOnce();
});
