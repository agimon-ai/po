import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { serverPlugin as audit } from '@agimon-ai/po-audit-trail/extensions/server';
import { createCodemodeRegistry } from '@agimon-ai/po-codemode';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import {
  createPoServerHost,
  PO_AUDIT_RESOURCE_CONTRACT,
  PO_AUDIT_STORE_CONTRACT,
  PO_AUDIT_TRAIL_CONTRACT,
  PoServerScope,
} from '@agimon-ai/po-core/serverPlugin';
import { serverPlugin as database } from '@agimon-ai/po-db/extensions/server';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it } from 'vitest';

import migrations from '../../../../foundations/po-audit-trail/dist/extensions/migrations.sqlite.mjs';
import auditModels from '../../../../foundations/po-audit-trail/dist/extensions/models.sqlite.mjs';

async function openHost(home: string) {
  const platform = {
    ...createNodePlatform({ homeDirectory: home, temporaryDirectory: home }),
    dbMigrationSources: [{ ownerPackage: audit.name, required: true, contributions: migrations, models: auditModels }],
  };
  const context = {
    cwd: home,
    homeDirectory: home,
    environment: { HOME: home, PO_HOME: home },
    onNotice: console.warn,
  };
  const root = await PoServerScope.open('host');
  const host = createPoServerHost({ scope: 'host', context: { ...context, scope: 'host' } });
  const hosts = [host];
  async function close() {
    try {
      await root.dispose();
    } finally {
      for (const router of hosts.reverse()) router.dispose();
    }
  }
  try {
    await root.serve({ host, platform });
    await root.install([database, audit]);
    await expect.poll(() => root.resolve(PO_AUDIT_STORE_CONTRACT)).toBeDefined();
  } catch (error) {
    await close();
    throw error;
  }

  async function session(sessionId: string, workspaceId = 'workspace', parentSessionId?: string) {
    const scope = await PoServerScope.open('session', root);
    const router = createPoServerHost({
      scope: 'session',
      context: {
        ...context,
        scope: 'session',
        workspaceId,
        sessionId,
        sessionContext: { workspaceId, sessionId, cwd: home, checkoutRoot: home, workspaceRoot: home, parentSessionId },
      },
    });
    hosts.push(router);
    await scope.serve({ host: router, platform });
    const registry = createCodemodeRegistry();
    await scope.bind(PO_CODEMODE_CONTRACT, registry);
    await scope.bind(PoHeadlessHost, {
      registerResource: () => ({ dispose() {} }),
      context: {
        selection: {},
        currentChildRun: () =>
          parentSessionId ? { runId: sessionId, parentSessionId, agent: 'developer' } : undefined,
      },
    } as unknown as PoHeadlessHostService);
    await scope.install([audit]);
    const denied = new Set<string>();
    scope.resolve(PO_AUDIT_RESOURCE_CONTRACT)!.register({
      kind: 'workspace.file',
      async canonicalize({ id, scope }) {
        if (id && (!scope || scope === workspaceId)) return { kind: 'workspace.file', scope: workspaceId, id };
        return undefined;
      },
      async canRead(ref) {
        return ref.scope === workspaceId && !denied.has(ref.id);
      },
    });
    scope.resolve(PO_AUDIT_RESOURCE_CONTRACT)!.register({
      kind: 'calendar.event',
      async canonicalize({ id }) {
        return id ? { kind: 'calendar.event', scope: `workspace:${workspaceId}`, id } : undefined;
      },
      async canRead(ref) {
        return ref.scope === `workspace:${workspaceId}` && !denied.has(ref.id);
      },
    });
    const namespace = registry.list().find((entry) => entry.name === 'auditTrail')!;
    const api = namespace.bind({ sessionId, caller: 'main', signal: new AbortController().signal, onDispose() {} });
    return { trail: scope.resolve(PO_AUDIT_TRAIL_CONTRACT)!, denied, api };
  }
  return { session, close };
}

const resource = { kind: 'workspace.file', id: 'notes.md' };
const producer = 'fixture';
const calendar = { kind: 'calendar.event', id: 'event-1' };

it('persists attribution across Node host restarts and isolates workspace and session queries', async ({
  onTestFinished,
}) => {
  const home = await mkdtemp(join(tmpdir(), 'po-audit-'));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const first = await openHost(home);
  try {
    const { trail } = await first.session('writer', 'workspace', 'parent');
    const mutation = { resource, producer, action: 'update' as const, mutationKey: 'commit-1', turnRef: 'turn-1' };
    await trail.recordCommitted(mutation);
    await trail.recordCommitted(mutation);
    await trail.recordCommitted({ resource: calendar, action: 'create', producer: 'po-calendar' });
  } finally {
    await first.close();
  }
  const second = await openHost(home);
  try {
    const { trail, api } = await second.session('reader');
    const other = await second.session('other', 'different');
    expect(await other.trail.history({ resource })).toEqual({ entries: [] });
    expect((await trail.history({ resource: calendar })).entries).toMatchObject([
      { producer: 'po-calendar', actor: { sessionId: 'writer' } },
    ]);
    expect((await other.trail.history({ resource: calendar })).entries).toEqual([]);
    expect(await other.trail.history({ resource: { ...resource, scope: 'workspace' } })).toEqual({ entries: [] });
    await trail.recordCommitted({ resource, producer, action: 'update' });
    expect(Object.keys(api).sort()).toEqual(['history', 'latest']);
    const latest = api.latest as (input: unknown) => Promise<unknown>;
    expect(await latest({ resource })).toMatchObject({ entry: { actor: { sessionId: 'writer' } } });
    expect(await latest({ resource, excludeSelf: false })).toMatchObject({ entry: { actor: { sessionId: 'reader' } } });
    const page = await trail.history({ resource, limit: 1 });
    expect(page.entries).toMatchObject([{ actor: { kind: 'assistant', sessionId: 'reader' } }]);
    expect(page.cursor).toBeTruthy();
    const older = await trail.history({ resource, cursor: page.cursor });
    expect(older.entries).toMatchObject([
      {
        resource: { ...resource, scope: 'workspace' },
        producer,
        action: 'update',
        turnRef: 'turn-1',
        actor: {
          kind: 'assistant',
          sessionId: 'writer',
          parentSessionId: 'parent',
          runId: 'writer',
          agent: 'developer',
        },
      },
    ]);
    expect(await trail.history({ resource, excludeSelf: true })).toEqual(older);
    const peer = await second.session('peer');
    expect(await peer.trail.history({ resource, cursor: page.cursor })).toEqual({ entries: [] });
    expect((await peer.trail.history({ resource })).entries).toHaveLength(2);
  } finally {
    await second.close();
  }
});

it('rechecks move lineage access on continuation and never follows a copy', async ({ onTestFinished }) => {
  const home = await mkdtemp(join(tmpdir(), 'po-audit-'));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const host = await openHost(home);
  try {
    const writer = await host.session('writer');
    const { trail, denied } = await host.session('reader');
    const previousResource = { ...resource, id: 'old.md' };
    await writer.trail.recordCommitted({ resource: previousResource, producer, action: 'create', caller: null });
    await writer.trail.recordCommitted({ resource, previousResource, producer, action: 'move' });
    // Separate commits at the same path so millisecond timestamp ties cannot reorder them.
    await setTimeout(2);
    await writer.trail.recordCommitted({
      resource: previousResource,
      producer,
      action: 'create',
      systemService: 'sync',
    });
    expect((await trail.history({ resource: previousResource })).entries).toMatchObject([
      { actor: { kind: 'system', service: 'sync' } },
    ]);
    expect((await trail.history({ resource })).entries).toMatchObject([
      { action: 'move', previousResource },
      { action: 'create', actor: { kind: 'unknown' } },
    ]);
    expect((await trail.history({ resource, includeLineage: false })).entries).toHaveLength(1);
    const copy = { ...resource, id: 'copy.md' };
    await writer.trail.recordCommitted({ resource: copy, previousResource: resource, producer, action: 'copy' });
    expect((await trail.history({ resource: copy })).entries).toMatchObject([
      { action: 'copy', previousResource: resource },
    ]);
    const { cursor } = await trail.history({ resource, limit: 1 });
    expect(cursor).toBeTruthy();
    denied.add(previousResource.id);
    expect(await trail.history({ resource, cursor })).toEqual({ entries: [] });
    const redacted = await trail.history({ resource });
    expect(redacted.entries).toHaveLength(1);
    expect(redacted.entries[0]).not.toHaveProperty('previousResource');
    denied.add(resource.id);
    expect(await trail.history({ resource })).toEqual({ entries: [] });
  } finally {
    await host.close();
  }
});
