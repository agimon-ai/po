import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createSession } from '@agimon-ai/po-agent';
import type { RegistryOpenSession } from '@agimon-ai/po-contract/registry';
import type { HeadlessHubSession, HeadlessWorkspace } from '@agimon-ai/po-core/headlessHub';
import { COORDINATOR_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import type { PoSessionStorage } from '@agimon-ai/po-core/platform';
import { DURABLE_BACKGROUND_CONTEXT as context, SessionIdentityDoc } from '@agimon-ai/po-host-node';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { DurableNavigationDoc, SessionMetadataDoc } from '@agimon-ai/po-persist';
import { listSavedSessionRecords } from '@agimon-ai/po-persist/history';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createOpenSessionRegistry, type OpenSessionRecord } from '../src/services/openSessionRegistry';
import { moveSessionWorkspace } from '../src/services/sessionWorkspaceMove';
import type { SessionWorkspaceMoveOptions } from '../src/services/sessionWorkspaceMove/type';

const temporary: string[] = [];
const releases: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const release of releases.splice(0)) await release();
  for (const directory of temporary.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

async function fixture(live = true) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'po-session-move-'));
  temporary.push(directory);
  const sessions = createNodePlatform({ sessionsRoot: path.join(directory, 'sessions') }).sessions;
  const records = createOpenSessionRegistry(path);
  const rows = new Map<string, RegistryOpenSession>();
  const save = async (row: RegistryOpenSession) => {
    rows.set(row.sessionId, row);
    return true;
  };
  await records.hydrate(
    {
      list: async () => [...rows.values()],
      get: async (id) => rows.get(id) ?? null,
      create: save,
      update: save,
      remove: async (id) => rows.delete(id),
    },
    directory,
  );
  const source: HeadlessWorkspace = { id: 'source', root: path.join(directory, 'source') };
  const destination: HeadlessWorkspace = { id: 'destination', root: path.join(directory, 'destination') };
  const workspaces = [source, destination];
  const record: OpenSessionRecord = {
    sessionId: 'saved',
    workspaceId: source.id,
    cwd: source.root,
    repoRoot: source.root,
    groupingRoot: source.root,
    name: 'Conversation to keep',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  const execution = (workspace: HeadlessWorkspace) =>
    JSON.stringify({
      cwd: workspace.root,
      repoRoot: workspace.root,
      groupingRoot: workspace.root,
      workspaceId: workspace.id,
      interaction: 'interactive',
    });
  let writer: PoSessionStorage | undefined = await sessions.open({ sessionId: record.sessionId }, context);
  await createSession(writer.storage).commit(async (tx) => {
    Object.assign(await tx.doc(SessionMetadataDoc), {
      name: record.name,
      workspaceRoot: source.root,
      execution: execution(source),
    });
    const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } });
    (await tx.doc(DurableNavigationDoc)).activeConversationId = conversation.id;
    await tx.appendEntry(conversation.id, {
      kind: 'user',
      model: [{ role: 'user', content: 'Keep my conversation', timestamp: 100 }],
    });
    await tx.appendEntry(conversation.id, { kind: 'test-reply', data: { text: 'Keep this reply too' } });
  }, context);
  await writer.release(context);
  writer = live ? await sessions.open({ sessionId: record.sessionId, existing: true }, context) : undefined;
  releases.push(async () => {
    await writer?.release(context);
  });
  await records.add(record);
  const view = (saved: OpenSessionRecord): HeadlessHubSession => ({
    ...saved,
    id: saved.sessionId,
    phase: 'idle',
    // Only the hub's admission and lifecycle surface is used by the helper, not the runtime host.
    host: {} as HeadlessHubSession['host'],
  });
  let current = live ? view(record) : undefined;
  const otherLive: HeadlessHubSession[] = [];
  const closeSession = vi.fn(async () => {
    current = undefined;
    await writer?.release(context);
    writer = undefined;
  });
  const open = vi.fn(async (saved: OpenSessionRecord, workspace: HeadlessWorkspace) => {
    writer = await sessions.open({ sessionId: saved.sessionId, existing: true }, context);
    await createSession(writer.storage).commit(async (tx) => {
      Object.assign(await tx.doc(SessionMetadataDoc), {
        workspaceRoot: workspace.root,
        execution: execution(workspace),
      });
    }, context);
    await records.add(saved);
    current = view(saved);
  });
  const options: SessionWorkspaceMoveOptions = {
    sessions,
    records,
    open,
    validateDestination: vi.fn(async () => {}),
    hub: {
      session: () => current,
      snapshot: () => [...(current === undefined ? [] : [current]), ...otherLive],
      workspaces: () => workspaces,
      closeSession,
    },
  };
  const read = async () => {
    const storage = await sessions.openReadOnly(record.sessionId, context);
    const session = createSession(storage);
    try {
      const navigation = await session.snapshot(DurableNavigationDoc, context);
      return {
        identity: await session.snapshot(SessionIdentityDoc, context),
        metadata: await session.snapshot(SessionMetadataDoc, context),
        navigation,
        entries: await storage.scanEntries(
          { conversationId: navigation!.activeConversationId!, order: 'ascending' },
          100,
          undefined,
          context,
        ),
      };
    } finally {
      await session.close(context);
    }
  };
  const savedIn = (workspace: HeadlessWorkspace) =>
    listSavedSessionRecords(sessions, workspace.root, new Set(), workspace.id);
  return {
    options,
    record,
    records,
    source,
    destination,
    workspaces,
    closeSession,
    open,
    read,
    savedIn,
    otherLive,
    view,
    persistedRecords: () => [...rows.values()].map((row) => row.recovery),
    setCurrent: (value: HeadlessHubSession | undefined) => {
      current = value;
    },
  };
}

describe('moveSessionWorkspace durable storage', () => {
  it('keeps identity and the complete conversation while changing durable workspace filters', async () => {
    const f = await fixture();
    const before = await f.read();
    await moveSessionWorkspace(f.options, f.record.sessionId, f.destination.id);
    const after = await f.read();
    expect(after.identity).toEqual(before.identity);
    expect(after.navigation).toEqual(before.navigation);
    expect(after.entries).toEqual(before.entries);
    expect(after.metadata?.workspaceRoot).toBe(f.destination.root);
    expect(await f.savedIn(f.source)).toEqual([]);
    expect(await f.savedIn(f.destination)).toEqual([
      expect.objectContaining({
        summary: expect.objectContaining({ id: f.record.sessionId, firstMessage: 'Keep my conversation' }),
      }),
    ]);
    expect(f.persistedRecords()).toEqual([
      expect.objectContaining({
        sessionId: f.record.sessionId,
        workspaceId: f.destination.id,
        cwd: f.destination.root,
        repoRoot: f.destination.root,
        groupingRoot: f.destination.root,
      }),
    ]);
    expect(f.options.hub.session(f.record.sessionId)?.workspaceId).toBe(f.destination.id);
  });

  it.each([true, false])(
    'restores durable ownership, registry and source state after destination rewrite (live=%s)',
    async (live) => {
      const f = await fixture(live);
      const before = await f.read();
      const failure = new Error('Destination startup failed after publishing metadata');
      const reopen = f.options.open;
      f.options.open = vi.fn(async (record, workspace) => {
        await reopen(record, workspace);
        if (workspace.id === f.destination.id) throw failure;
      });
      await expect(moveSessionWorkspace(f.options, f.record.sessionId, f.destination.id)).rejects.toBe(failure);
      const after = await f.read();
      expect(after).toEqual(before);
      expect(f.persistedRecords()).toEqual([f.record]);
      expect(await f.savedIn(f.destination)).toEqual([]);
      expect(await f.savedIn(f.source)).toEqual([
        expect.objectContaining({ summary: expect.objectContaining({ id: f.record.sessionId }) }),
      ]);
      expect(f.options.hub.session(f.record.sessionId)?.workspaceId).toBe(live ? f.source.id : undefined);
      expect(f.open).toHaveBeenCalledTimes(live ? 2 : 1);
    },
  );

  it('does not reopen the source when the registry rejects restoration', async () => {
    const f = await fixture();
    const open = vi.fn(async () => {
      throw new Error('Destination startup failed');
    });
    vi.spyOn(f.records, 'add').mockResolvedValueOnce(false);
    await expect(moveSessionWorkspace({ ...f.options, open }, f.record.sessionId, f.destination.id)).rejects.toThrow(
      AggregateError,
    );
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('leaves the source live when the durable ownership snapshot does not match its workspace', async () => {
    const f = await fixture();
    const before = await f.read();
    const live = f.options.hub.session(f.record.sessionId);
    f.workspaces[0] = { ...f.source, root: path.join(f.source.root, 'changed') };

    await expect(moveSessionWorkspace(f.options, f.record.sessionId, f.destination.id)).rejects.toThrow(
      'Saved session does not belong to this workspace',
    );

    expect(f.closeSession).not.toHaveBeenCalled();
    expect(f.open).not.toHaveBeenCalled();
    expect(f.options.hub.session(f.record.sessionId)).toBe(live);
    expect(f.persistedRecords()).toEqual([f.record]);
    expect(await f.read()).toEqual(before);
  });

  it.each(['turn', 'compaction', 'retry'] as const)('rejects busy phase %s without closing', async (phase) => {
    const f = await fixture();
    f.setCurrent({ ...f.view(f.record), phase });
    await expect(moveSessionWorkspace(f.options, f.record.sessionId, f.destination.id)).rejects.toThrow(
      'Stop the current run',
    );
    expect(f.closeSession).not.toHaveBeenCalled();
    expect(f.open).not.toHaveBeenCalled();
  });

  it('rechecks busy state after asynchronous destination validation', async () => {
    const f = await fixture();
    f.options.validateDestination = async () => {
      f.setCurrent({ ...f.view(f.record), phase: 'turn' });
    };
    await expect(moveSessionWorkspace(f.options, f.record.sessionId, f.destination.id)).rejects.toThrow(
      'Stop the current run',
    );
    expect(f.closeSession).not.toHaveBeenCalled();
  });

  it.each([
    'source container',
    'destination container',
    'session workspace',
    'parent',
    'saved child',
    'live child',
    'saved coordinator',
    'live coordinator',
  ])('rejects %s before close', async (invalid) => {
    const f = await fixture();
    if (invalid === 'source container') f.workspaces[0] = { ...f.source, sandbox: 'docker' };
    if (invalid === 'destination container') f.workspaces[1] = { ...f.destination, sandbox: 'docker' };
    if (invalid === 'session workspace') f.workspaces[1] = { ...f.destination, kind: 'session' };
    if (invalid === 'parent') await f.records.add({ ...f.record, parentSessionId: 'parent' });
    if (invalid.endsWith('child')) {
      const child = { ...f.record, sessionId: 'child', parentSessionId: f.record.sessionId };
      if (invalid === 'saved child') await f.records.add(child);
      else f.otherLive.push(f.view(child));
    }
    if (invalid.endsWith('coordinator')) {
      await f.records.add({ ...f.record, sessionProvenance: COORDINATOR_SESSION_PROVENANCE });
      const coordinator = {
        ...f.record,
        sessionId: 'coordinator',
        workspaceId: f.destination.id,
        sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
      };
      if (invalid === 'saved coordinator') await f.records.add(coordinator);
      else f.otherLive.push(f.view(coordinator));
    }
    const before = await f.read();
    await expect(moveSessionWorkspace(f.options, f.record.sessionId, f.destination.id)).rejects.toThrow(
      invalid.includes('container') || invalid === 'session workspace'
        ? 'non-container'
        : invalid.endsWith('coordinator')
          ? 'already has a coordinator'
          : 'parent or child',
    );
    expect(f.closeSession).not.toHaveBeenCalled();
    expect(f.open).not.toHaveBeenCalled();
    expect(await f.read()).toEqual(before);
  });
});
