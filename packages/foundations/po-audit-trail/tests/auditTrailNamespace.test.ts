import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { AuditEntry, AuditHistoryQuery, AuditTrailService } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it, vi } from 'vitest';

import {
  type AuditTrailHistoryResult,
  createAuditTrailNamespace,
  mountAuditNamespace,
} from '../src/services/auditTrailNamespace';

function makeRun(overrides: Partial<PoCodemodeRun> = {}): PoCodemodeRun & { dispose(): void; abort(): void } {
  const controller = new AbortController();
  const listeners: Array<() => void> = [];
  return {
    sessionId: 'sess-caller',
    caller: 'main',
    signal: controller.signal,
    onDispose(listener: () => void) {
      listeners.push(listener);
    },
    dispose() {
      for (const listener of listeners) listener();
    },
    abort() {
      controller.abort(new Error('aborted'));
    },
    ...overrides,
  };
}

function makeEntry(overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    entryId: 'ent-1',
    resource: { kind: 'workspace.file', scope: 'ws-1', id: 'docs/spec.md' },
    actor: { kind: 'assistant', sessionId: 'sess-peer', trusted: true, profileRef: 'prof-1' },
    action: 'update',
    producer: 'po-edit',
    occurredAt: 1_700_000_000_000,
    revisionRef: 'rev-1',
    ...overrides,
  };
}

function makeTrail(response: Awaited<ReturnType<AuditTrailService['history']>> = { entries: [] }) {
  const queries: AuditHistoryQuery[] = [];
  const trail: Pick<AuditTrailService, 'history'> = {
    async history(input) {
      queries.push(input);
      return response;
    },
  };
  return { trail, queries };
}

describe('auditTrailNamespace', () => {
  it('passes assertCodemodeContract with typed examples and detached fixtures', () => {
    const { trail } = makeTrail();
    const namespace = createAuditTrailNamespace(trail);
    const run = makeRun();

    assertCodemodeContract({
      namespace,
      run,
      examples: `
        async function sample() {
          const page = await auditTrail.history({
            resource: { kind: 'file', path: '/workspace/a.ts' },
            limit: 10,
            includeLineage: true,
            includeContacts: true,
          });
          const latest = await auditTrail.latest({
            resource: { kind: 'calendar.event', scope: 'primary', id: 'evt_1' },
            excludeSelf: true,
          });
          return { count: page.entries.length, latestId: latest.entry?.entryId, degraded: latest.degraded };
        }
      `,
      fixtures: [
        {
          member: 'history',
          args: "{ resource: { kind: 'file', path: '/workspace/a.ts' } }",
          result: {
            entries: [
              {
                entryId: 'ent-1',
                resource: { kind: 'workspace.file', scope: 'ws-1', id: 'a.ts' },
                previousResource: { kind: 'workspace.file', scope: 'ws-1', id: 'old.ts' },
                actor: { kind: 'assistant', sessionId: 'sess-peer', trusted: true },
                action: 'move',
                producer: 'po-edit',
                occurredAt: 1700000000000,
                contact: {
                  channel: 'network.ask',
                  available: true,
                  target: 'sess-peer',
                  reason: 'trusted_assistant',
                  guidance: 'Ask the exact session.',
                },
              },
            ],
            cursor: 'cur-1',
            degraded: true,
          },
        },
        {
          member: 'latest',
          args: "{ resource: { kind: 'calendar.event', scope: 'primary', id: 'evt_1' } }",
          result: {
            entry: {
              entryId: 'ent-2',
              resource: { kind: 'calendar.event', scope: 'primary', id: 'evt_1' },
              actor: { kind: 'human', profileId: 'human-1' },
              action: 'update',
              producer: 'po-calendar',
              occurredAt: 1700000000001,
              contact: {
                channel: 'feedback.ask',
                available: true,
                reason: 'verified_human',
                guidance: 'Ask via feedback.ask.',
              },
            },
          },
        },
      ],
    });
  });

  it('exposes only read-only history and latest methods', () => {
    const { trail } = makeTrail();
    const namespace = createAuditTrailNamespace(trail);
    expect(namespace.portable).toBe(true);
    expect(namespace.name).toBe('auditTrail');
    expect(namespace.access).toEqual({ effect: 'read' });

    const bound = namespace.bind(makeRun()) as Record<string, unknown>;
    expect(Object.keys(bound).sort()).toEqual(['history', 'latest']);
  });

  it('applies defaults, clamps limit to 50, and detaches returned entries', async () => {
    const entry = makeEntry();
    const { trail, queries } = makeTrail({ entries: [entry], cursor: 'next', degraded: true });
    const namespace = createAuditTrailNamespace(trail, {
      getContactContext: () => ({
        sessionId: 'sess-caller',
        permissions: { networkAsk: true },
        communication: {
          describePeer: (id) => (id === 'sess-peer' ? { sessionId: id, name: id, sharedGroups: [] } : undefined),
        },
      }),
    });
    const bound = namespace.bind(makeRun()) as {
      history(input: unknown): Promise<{
        entries: Array<{ resource: { id: string }; contact?: { channel: string; target?: string } }>;
        cursor?: string;
        degraded?: boolean;
      }>;
    };

    const result = await bound.history({
      resource: { kind: 'file', path: '/workspace/docs/spec.md' },
      limit: 500,
    });
    expect(queries[0]).toEqual({
      resource: { kind: 'file', path: '/workspace/docs/spec.md' },
      limit: 50,
      includeLineage: true,
    });
    expect(result.cursor).toBe('next');
    expect(result.degraded).toBe(true);
    expect(result.entries[0]?.contact).toMatchObject({ channel: 'network.ask', available: true, target: 'sess-peer' });

    // Mutating returned object does not mutate source entry.
    result.entries[0]!.resource.id = 'mutated';
    expect(entry.resource.id).toBe('docs/spec.md');
  });

  it('omits contacts when includeContacts is false and defaults excludeSelf to true for latest', async () => {
    const { trail, queries } = makeTrail({ entries: [makeEntry()] });
    const namespace = createAuditTrailNamespace(trail);
    const bound = namespace.bind(makeRun()) as {
      history(input: unknown): Promise<{ entries: Array<{ contact?: unknown }> }>;
      latest(input: unknown): Promise<{ entry?: { entryId: string } }>;
    };

    const history = await bound.history({
      resource: { kind: 'file', path: '/workspace/docs/spec.md' },
      includeContacts: false,
    });
    expect(history.entries[0]?.contact).toBeUndefined();

    const latest = await bound.latest({
      resource: { kind: 'file', path: '/workspace/docs/spec.md' },
    });
    expect(queries[1]).toEqual({
      resource: { kind: 'file', path: '/workspace/docs/spec.md' },
      limit: 1,
      includeLineage: true,
      excludeSelf: true,
    });
    expect(latest.entry?.entryId).toBe('ent-1');
  });

  it('propagates run.caller child restriction into contact resolution', async () => {
    const { trail } = makeTrail({ entries: [makeEntry()] });
    const namespace = createAuditTrailNamespace(trail, {
      getContactContext: () => ({
        sessionId: 'sess-caller',
        permissions: { networkAsk: true, escalateParent: true },
        communication: {
          describePeer: (id) => ({ sessionId: id, name: id, sharedGroups: [] }),
        },
      }),
    });
    const bound = namespace.bind(makeRun({ caller: 'child' })) as {
      latest(input: unknown): Promise<{ entry?: { contact?: { channel: string } } }>;
    };
    const latest = await bound.latest({ resource: { kind: 'file', path: '/workspace/a.ts' } });
    expect(latest.entry?.contact?.channel).toBe('parent');
  });

  it('rejects malformed values with member/invalid_args and notes trivial fixes instead of failing', async () => {
    const { trail, queries } = makeTrail();
    const namespace = createAuditTrailNamespace(trail);
    const notes: string[] = [];
    const bound = namespace.bind(makeRun({ note: (message) => notes.push(message) })) as {
      history(input: unknown): Promise<unknown>;
      latest(input: unknown): Promise<unknown>;
    };

    await expect(bound.history({ resource: { kind: 'file' } })).rejects.toThrow(/path/);
    await expect(bound.history({ resource: { kind: 'calendar.event' } })).rejects.toThrow(/id/);
    await expect(bound.history({ resource: { kind: 'file', path: '/a' }, limit: 0 })).rejects.toThrow(/limit/);
    await expect(bound.history({ resource: { kind: 'file', path: '/a\0b' } })).rejects.toThrow(/resource\.path/);
    await expect(bound.history({ resource: { kind: 'file' } })).rejects.toMatchObject({ code: 'member/invalid_args' });
    expect(notes).toEqual([]);

    await expect(bound.history({ resource: { kind: 'file', path: '/a' }, limit: 1.5 })).resolves.toBeDefined();
    await expect(bound.history({ resource: { kind: 'file', path: '/a' }, limit: 500 })).resolves.toBeDefined();
    await expect(bound.history({ resource: { kind: 'file', path: '/a' }, tenantId: 'evil' })).resolves.toBeDefined();
    await expect(bound.latest({ resource: { kind: 'file', path: '/a' }, extra: true })).resolves.toBeDefined();
    await expect(bound.history({ path: '/a', includeContacts: 'false' })).resolves.toBeDefined();
    await expect(bound.latest({ resource: '/a' })).resolves.toBeDefined();
    expect(queries.map((query) => query.limit)).toContain(50);
    expect(queries.map((query) => query.limit)).toContain(1);
    expect(notes.join('\n')).toMatch(/rounded limit 1.5 down to 1/);
    expect(notes.join('\n')).toMatch(/capped limit 500 to 50/);
    expect(notes.join('\n')).toMatch(/ignored unexpected history input field\(s\): tenantId/);
    expect(notes.join('\n')).toMatch(/ignored unexpected latest input field\(s\): extra/);
    expect(notes.join('\n')).toMatch(/top-level resource fields/);
    expect(notes.join('\n')).toMatch(/includeContacts 'false' as a boolean/);
    expect(notes.join('\n')).toMatch(/string resource as a file path/);
  });

  it('enforces sessionId binding, disposal, and cancellation', async () => {
    const { trail } = makeTrail();
    const namespace = createAuditTrailNamespace(trail, { sessionId: 'sess-owner' });
    expect(() => namespace.bind(makeRun({ sessionId: 'sess-other' }))).toThrow(/another session/);

    const disposedRun = makeRun({ sessionId: 'sess-owner' });
    const boundDisposed = namespace.bind(disposedRun) as { history(input: unknown): Promise<unknown> };
    disposedRun.dispose();
    await expect(boundDisposed.history({ resource: { kind: 'file', path: '/a' } })).rejects.toThrow(/disposed/);

    const abortedRun = makeRun({ sessionId: 'sess-owner' });
    const boundAborted = namespace.bind(abortedRun) as { latest(input: unknown): Promise<unknown> };
    abortedRun.abort();
    await expect(boundAborted.latest({ resource: { kind: 'file', path: '/a' } })).rejects.toThrow(/aborted/);
  });

  it('refreshes live channel grants and native team membership without sending inquiries', async () => {
    const { trail } = makeTrail({
      entries: [
        makeEntry(),
        makeEntry({ actor: { kind: 'assistant', sessionId: 'sess-caller', runId: 'run-1' } }),
        makeEntry({ actor: { kind: 'human', profileId: 'person' } }),
      ],
    });
    const ask = vi.fn();
    const members = vi.fn(() => [{ role: 'subagent', runId: 'run-1' }]);
    let voice = false;
    let network = true;
    let permitted = true;
    const channels = [
      { name: 'network', eligible: () => network, bind: () => ({ ask }) },
      { name: 'team', bind: () => ({ ask, members }) },
      { name: 'feedback', bind: () => ({ ask }) },
    ];
    const register = vi.fn((_owner: string, _namespace: PoCodemodeNamespace) => ({ dispose: vi.fn() }));
    const scope = {
      follow: ((_contract: unknown, listener: (svc: unknown) => () => void) =>
        listener({
          register,
          list: () => channels,
          isActive: (_ns: unknown, path: string) => path !== 'ask' || permitted,
        })) as Parameters<typeof mountAuditNamespace>[0]['follow'],
    };
    const stop = mountAuditNamespace(scope, trail, {
      voiceActive: () => voice,
      context: {
        sessionCommunication: {
          sessionId: 'sess-caller',
          close: vi.fn(),
          publish: () => false,
          subscribe: () => () => {},
          onPeerReady: () => () => {},
          describePeer: (sessionId) => ({ sessionId, name: sessionId, sharedGroups: [] }),
        },
      },
    });
    const namespace = register.mock.calls[0]![1];
    const bind = (run: PoCodemodeRun) => {
      const bound = namespace.bind(run) as { history(input: unknown): Promise<AuditTrailHistoryResult> };
      return async () =>
        (await bound.history({ resource: { kind: 'file', path: '/a' } })).entries.map(
          (entry) => entry.contact?.channel,
        );
    };
    const read = bind(makeRun());
    expect(await read()).toEqual(['network.ask', 'team.ask', 'feedback.ask']);
    expect(await bind(makeRun({ background: true }))()).toEqual(['network.ask', 'team.ask', 'unavailable']);
    expect(await bind(makeRun({ caller: 'child' }))()).toEqual(['parent', 'parent', 'parent']);
    members.mockReturnValue([]);
    network = false;
    voice = true;
    expect(await read()).toEqual(['unavailable', 'unavailable', 'unavailable']);
    network = true;
    voice = false;
    members.mockReturnValue([{ role: 'subagent', runId: 'run-1' }]);
    permitted = false;
    expect(await read()).toEqual(['unavailable', 'unavailable', 'unavailable']);
    expect(ask).not.toHaveBeenCalled();
    stop();
  });

  it('registers and disposes cleanly via mountAuditNamespace', () => {
    const { trail } = makeTrail();
    const dispose = vi.fn();
    const register = vi.fn((_owner: string, _namespace: unknown) => ({ dispose }));
    let teardown: (() => void) | undefined;
    const stopFollow = vi.fn(() => {
      teardown?.();
    });
    const scope = {
      follow: ((contract: unknown, listener: (svc: unknown) => void | (() => void)) => {
        expect(contract).toBe(PO_CODEMODE_CONTRACT);
        const result = listener({ register });
        teardown = typeof result === 'function' ? result : undefined;
        return stopFollow;
      }) as Parameters<typeof mountAuditNamespace>[0]['follow'],
    };

    const stop = mountAuditNamespace(scope, trail);
    expect(register).toHaveBeenCalledTimes(1);
    expect(register.mock.calls[0]?.[0]).toBe('@agimon-ai/po-audit-trail');
    stop();
    expect(stopFollow).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
