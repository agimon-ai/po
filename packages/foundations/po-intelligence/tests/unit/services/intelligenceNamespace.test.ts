import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeNamespace, PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import {
  defineIntelligenceContributor,
  PO_INTELLIGENCE_SERVICE,
  type IntelligenceAuthorityContext,
  type IntelligenceInspectionHandle,
  type IntelligenceInspectionResult,
  type PoIntelligenceEngineService,
  type PoIntelligenceService,
} from '@agimon-ai/po-core/intelligence';
import { describe, expect, it, vi } from 'vitest';

import { IntelligenceNamespaceError } from '../../../src/dataTypes/intelligenceNamespaceErrors';
import { buildIntelligenceAuthorityContext } from '../../../src/services/authority';
import { createContributorRegistry } from '../../../src/services/contributorRegistry';
import {
  createIntelligenceNamespace,
  INTELLIGENCE_NAMESPACE_DEFAULT_SOURCE,
  INTELLIGENCE_NAMESPACE_GUIDE,
  INTELLIGENCE_NAMESPACE_NAME,
  mountIntelligenceNamespace,
  type IntelligenceNamespaceApi,
} from '../../../src/services/intelligenceNamespace';

const NOW = '2026-12-21T00:00:00.000Z';
const FUTURE = '2026-12-21T01:00:00.000Z';
const PAST = '2026-12-20T23:59:59.000Z';

function makeAuthority(overrides?: { sessionGeneration?: string; workspaceId?: string }): IntelligenceAuthorityContext {
  const workspaceId = overrides?.workspaceId ?? 'ws-alpha';
  return buildIntelligenceAuthorityContext({
    environmentKind: 'local',
    principal: { issuer: 'local', subject: 'owner', identityKind: 'local-owner' },
    workspaceAdmission: { workspaceId, admitted: true, visibleWorkspaceIds: [workspaceId] },
    partition: { kind: 'workspace', workspaceId },
    constituency: 'personal',
    lane: 'private',
    sessionId: 'sess-1',
    sessionGeneration: overrides?.sessionGeneration ?? 'gen-1',
    trustedAssistant: true,
    grants: ['intelligence:read'],
    permittedDestinations: ['private-session'],
  });
}

function makeRun(overrides?: Partial<PoCodemodeRun>): PoCodemodeRun {
  const controller = new AbortController();
  return {
    sessionId: 'sess-1',
    signal: controller.signal,
    onDispose: () => {},
    ...overrides,
  };
}

function makeRegistryWithContributor(
  id: string,
  opts?: { namespace?: string; operation?: string; description?: string },
) {
  const registry = createContributorRegistry({ generation: 'gen-1' });
  const ns = opts?.namespace ?? 'task';
  const op = opts?.operation ?? 'summary';
  registry.register(
    defineIntelligenceContributor({
      id,
      label: `Label ${id}`,
      version: '1.0.0',
      description: opts?.description ?? `Description for ${id}`,
      families: ['signal', 'inspection'],
      inspections: [
        {
          namespace: ns,
          operation: op,
          argumentSchema: { type: 'object' },
          resultSchema: { type: 'object' },
          limits: { maxCalls: 2, maxBytes: 4096, timeoutMs: 250 },
          appliesTo: [{ namespace: ns, resourceType: 'task', resourceId: 't-1', revision: 'r-1' }],
        },
      ],
      collect: () => ({
        items: [],
        removedIds: [],
        nextCursor: 'c-1',
        isDelta: false,
      }),
    }),
  );
  return registry;
}

function makeHandle(
  authority: IntelligenceAuthorityContext,
  overrides?: Partial<IntelligenceInspectionHandle>,
): IntelligenceInspectionHandle {
  return {
    handleId: 'hdl-opaque-1',
    contributorId: 'alpha-contributor',
    namespace: 'task',
    operation: 'summary',
    authorityFingerprint: authority.authorityFingerprint,
    partitionKey: authority.partitionKey,
    expiresAt: FUTURE,
    limits: { maxCalls: 2, maxBytes: 4096, timeoutMs: 250 },
    ...overrides,
  };
}

function bindApi(ns: PoCodemodeNamespace, run: PoCodemodeRun = makeRun()): IntelligenceNamespaceApi {
  return ns.bind(run) as unknown as IntelligenceNamespaceApi;
}

describe('intelligenceNamespace', () => {
  it('matches the intelligence discovery contract with bound members and live results', async () => {
    const authority = makeAuthority();
    const registry = makeRegistryWithContributor('alpha-contributor');
    const run = makeRun({ caller: 'main' });
    const namespace = createIntelligenceNamespace({
      sessionId: run.sessionId,
      resolveIntelligence: () => registry,
      resolveAuthority: () => authority,
      now: () => NOW,
    });
    const api = bindApi(namespace, run);
    assertCodemodeContract({
      namespace,
      run,
      fixtures: [
        { member: 'contributors', result: await api.contributors() },
        { member: 'contributor', result: await api.contributor('alpha-contributor') },
        { member: 'inspect', result: await api.inspect({ handleId: 'missing' }) },
      ],
      exceptions: [
        {
          member: 'inspect',
          fieldPath: '$.data',
          reason: 'Each contributor defines its own inspection result schema.',
        },
      ],
    });
  });

  it('exposes portable read-only metadata with zero registration/mutation members', () => {
    const authority = makeAuthority();
    const registry = makeRegistryWithContributor('alpha-contributor');
    const ns = createIntelligenceNamespace({
      sessionId: 'sess-1',
      resolveIntelligence: () => registry,
      resolveAuthority: () => authority,
      now: () => NOW,
    });

    expect(ns.name).toBe(INTELLIGENCE_NAMESPACE_NAME);
    expect(ns.portable).toBe(true);
    expect(ns.guide).toBe(INTELLIGENCE_NAMESPACE_GUIDE);
    expect(ns.equivalentService).toBe(PO_INTELLIGENCE_SERVICE);
    expect(ns.access?.childScope).toBe('session-only');
    expect(ns.access?.members).toEqual({
      context: { effect: 'read' },
      objectives: { effect: 'read' },
      routines: { effect: 'read' },
      blockers: { effect: 'read' },
      dependencies: { effect: 'read' },
      health: { effect: 'read' },
      related: { effect: 'read' },
      explain: { effect: 'read' },
      contributors: { effect: 'read', forkReadonly: 'steering' },
      contributor: { effect: 'read' },
      inspect: { effect: 'read', forkReadonly: 'steering' },
    });

    const bound = ns.bind(makeRun());
    expect(Object.keys(bound).sort()).toEqual([
      'blockers',
      'context',
      'contributor',
      'contributors',
      'dependencies',
      'explain',
      'health',
      'inspect',
      'objectives',
      'related',
      'routines',
    ]);
    expect(() => ns.bind(makeRun({ sessionId: 'other-session' }))).toThrow(IntelligenceNamespaceError);
  });

  it('lists deterministically sorted, paginated, detached contributor metadata and resolves live service per call', async () => {
    const authority = makeAuthority();
    const registryA = createContributorRegistry({ generation: 'gen-1' });
    for (const id of ['zeta', 'alpha', 'middle']) {
      registryA.register(
        defineIntelligenceContributor({
          id,
          label: id,
          version: '1.0.0',
          description: `desc-${id}`,
          families: ['signal'],
          collect: () => ({ items: [], removedIds: [], nextCursor: 'c', isDelta: false }),
        }),
      );
    }

    let currentService: PoIntelligenceService = registryA;
    const ns = createIntelligenceNamespace({
      sessionId: 'sess-1',
      resolveIntelligence: () => currentService,
      resolveAuthority: () => authority,
      now: () => NOW,
    });

    const api = bindApi(ns);
    const page1 = await api.contributors({ limit: 2 });
    expect(page1.total).toBe(3);
    expect(page1.truncated).toBe(true);
    expect(page1.nextCursor).toBeDefined();
    expect(page1.contributors.map((c) => c.id)).toEqual(['alpha', 'middle']);
    expect(Object.isFrozen(page1)).toBe(true);
    expect(Object.isFrozen(page1.contributors)).toBe(true);
    expect(Object.isFrozen(page1.contributors[0])).toBe(true);

    const page2 = await api.contributors({ limit: 2, cursor: page1.nextCursor });
    expect(page2.total).toBe(3);
    expect(page2.truncated).toBe(false);
    expect(page2.nextCursor).toBeUndefined();
    expect(page2.contributors.map((c) => c.id)).toEqual(['zeta']);

    // Swap live service between calls; previously bound api must observe the new service.
    const registryB = makeRegistryWithContributor('beta');
    currentService = registryB;
    const afterSwap = await api.contributors();
    expect(afterSwap.total).toBe(1);
    expect(afterSwap.contributors.map((c) => c.id)).toEqual(['beta']);

    const found = await api.contributor('beta');
    expect(found.found).toBe(true);
    expect(found.contributor?.id).toBe('beta');

    const missing = await api.contributor('alpha');
    expect(missing).toEqual({ found: false, checkedAt: NOW });
  });

  it('strips unexpected descriptor properties and rejects invalid pagination/id inputs', async () => {
    const authority = makeAuthority();
    const sneakyService: PoIntelligenceService = {
      generation: 'gen-1',
      register: () => ({ id: 'x', generation: 'gen-1', dispose: () => {} }),
      describe: () => [
        {
          id: 'sneaky',
          label: 'Sneaky',
          version: '1.0.0',
          description: 'x'.repeat(20),
          families: ['signal'],
          secretOrgName: 'do-not-leak',
        } as unknown as ReturnType<PoIntelligenceService['describe']>[number],
      ],
    };

    const ns = createIntelligenceNamespace({
      sessionId: 'sess-1',
      resolveIntelligence: () => sneakyService,
      resolveAuthority: () => authority,
      now: () => NOW,
      limits: { maxStringLength: 8 },
    });

    const api = bindApi(ns);
    const page = await api.contributors();
    expect(page.truncated).toBe(true);
    expect(page.contributors[0]?.description).toBe('xxxxxxxx');
    expect('secretOrgName' in (page.contributors[0] as Record<string, unknown>)).toBe(false);

    await expect(api.contributors({ cursor: '-1' })).rejects.toMatchObject({ code: 'invalid-input' });
    await expect(api.contributors({ cursor: 'abc' })).rejects.toMatchObject({ code: 'invalid-input' });
    await expect(api.contributors({ limit: 0 })).rejects.toMatchObject({ code: 'invalid-input' });
    await expect(api.contributors({ limit: 1, extra: true } as unknown as { limit?: number })).rejects.toMatchObject({
      code: 'invalid-input',
    });
    await expect(api.contributor('   ')).rejects.toMatchObject({ code: 'invalid-input' });
  });

  it('inspects via opaque handleId under live authority and bounds/detaches payload', async () => {
    const authority = makeAuthority();
    const registry = makeRegistryWithContributor('alpha-contributor');
    const handle = makeHandle(authority);
    const circular: Record<string, unknown> = { ok: true, note: 'hello world' };
    circular.self = circular;

    const inspectEvidence = vi.fn<PoIntelligenceEngineService['inspectEvidence']>(async () => ({
      ok: true,
      handleId: handle.handleId,
      data: {
        summary: 'a'.repeat(120),
        nested: circular,
        items: [1, 2, 3, 4, 5],
        fn: () => 'strip-me',
      },
      checkedAt: NOW,
    }));

    const ns = createIntelligenceNamespace({
      sessionId: 'sess-1',
      resolveIntelligence: () => registry,
      resolveEngine: () => ({
        collectPacket: async () => {
          throw new Error('not used');
        },
        revalidate: async () => {
          throw new Error('not used');
        },
        inspectEvidence,
      }),
      resolveAuthority: () => authority,
      resolveHandle: (id) => (id === handle.handleId ? handle : undefined),
      now: () => NOW,
      limits: { maxStringLength: 16, maxArrayLength: 3, maxBytes: 4096 },
    });

    const api = bindApi(ns);
    const result = await api.inspect({ handleId: handle.handleId, args: { detail: 'compact' } });
    expect(result.ok).toBe(true);
    expect(result.handleId).toBe(handle.handleId);
    expect(result.truncated).toBe(true);
    expect(result.checkedAt).toBe(NOW);
    expect(inspectEvidence).toHaveBeenCalledTimes(1);

    const data = result.data as Record<string, unknown>;
    expect(data.summary).toBe('a'.repeat(16));
    expect(data.items).toEqual([1, 2, 3]);
    expect(data.fn).toBeUndefined();
    expect((data.nested as Record<string, unknown>).self).toBeUndefined();
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(data)).toBe(true);

    // Caller-supplied authority/partition/handle fields are rejected.
    await expect(
      api.inspect({ handleId: handle.handleId, authority } as unknown as { handleId: string }),
    ).rejects.toMatchObject({ code: 'invalid-input' });

    // Second call succeeds; third call exceeds handle.limits.maxCalls (2).
    const second = await api.inspect({ handleId: handle.handleId });
    expect(second.ok).toBe(true);
    const third = await api.inspect({ handleId: handle.handleId });
    expect(third.ok).toBe(false);
    expect(third.code).toBe('call-limit-exceeded');
  });

  it('fails closed on missing engine, unknown/stale/expired/cross-partition handles, inactive contributor, and undeclared inspection', async () => {
    const authA = makeAuthority({ workspaceId: 'ws-a' });
    const authB = makeAuthority({ workspaceId: 'ws-b' });
    const registry = makeRegistryWithContributor('alpha-contributor');
    const engine: PoIntelligenceEngineService = {
      collectPacket: async () => {
        throw new Error('not used');
      },
      revalidate: async () => {
        throw new Error('not used');
      },
      inspectEvidence: vi.fn(async (_h) => ({ ok: true, handleId: _h.handleId, data: { ok: true }, checkedAt: NOW })),
    };

    let currentEngine: PoIntelligenceEngineService | undefined = engine;
    let currentAuth: IntelligenceAuthorityContext | undefined = authA;
    let currentHandle: IntelligenceInspectionHandle | undefined = makeHandle(authA);

    const ns = createIntelligenceNamespace({
      sessionId: 'sess-1',
      resolveIntelligence: () => registry,
      resolveEngine: () => currentEngine,
      resolveAuthority: () => currentAuth,
      resolveHandle: () => currentHandle,
      now: () => NOW,
    });

    const api = bindApi(ns);

    // Missing engine
    currentEngine = undefined;
    expect(await api.inspect({ handleId: 'hdl-opaque-1' })).toMatchObject({ ok: false, code: 'engine-unavailable' });
    currentEngine = engine;

    // Missing authority
    currentAuth = undefined;
    expect(await api.inspect({ handleId: 'hdl-opaque-1' })).toMatchObject({ ok: false, code: 'authority-unavailable' });
    currentAuth = authA;

    // Unknown handle
    currentHandle = undefined;
    expect(await api.inspect({ handleId: 'hdl-opaque-1' })).toMatchObject({ ok: false, code: 'handle-not-found' });

    // Mismatched handleId
    currentHandle = makeHandle(authA, { handleId: 'other-id' });
    expect(await api.inspect({ handleId: 'hdl-opaque-1' })).toMatchObject({ ok: false, code: 'stale-handle' });

    // Expired handle
    currentHandle = makeHandle(authA, { expiresAt: PAST });
    expect(await api.inspect({ handleId: 'hdl-opaque-1' })).toMatchObject({ ok: false, code: 'expired-handle' });

    // Cross-partition handle
    currentHandle = makeHandle(authB);
    expect(await api.inspect({ handleId: 'hdl-opaque-1' })).toMatchObject({
      ok: false,
      code: 'cross-partition-access',
    });

    // Undeclared inspection operation
    currentHandle = makeHandle(authA, { operation: 'undeclaredOp' });
    expect(await api.inspect({ handleId: 'hdl-opaque-1' })).toMatchObject({
      ok: false,
      code: 'undeclared-inspection',
    });

    // Contributor disposed / inactive
    currentHandle = makeHandle(authA);
    registry.dispose();
    expect(await api.inspect({ handleId: 'hdl-opaque-1' })).toMatchObject({ ok: false, code: 'contributor-inactive' });

    expect(engine.inspectEvidence).not.toHaveBeenCalled();
  });

  it('rejects captured closures when authority changes mid-flight, when cancelled, or after mount disposal', async () => {
    const auth1 = makeAuthority({ sessionGeneration: 'gen-1' });
    const auth2 = makeAuthority({ sessionGeneration: 'gen-2' });
    const registry = makeRegistryWithContributor('alpha-contributor');
    let currentAuth = auth1;
    let resolvePending!: (value: IntelligenceInspectionResult) => void;

    const engine: PoIntelligenceEngineService = {
      collectPacket: async () => {
        throw new Error('not used');
      },
      revalidate: async () => {
        throw new Error('not used');
      },
      inspectEvidence: () =>
        new Promise<IntelligenceInspectionResult>((resolve) => {
          resolvePending = resolve;
        }),
    };

    const registered: Array<{ source: string; ns: PoCodemodeNamespace }> = [];
    const codemodeDispose = vi.fn();
    const registration = mountIntelligenceNamespace(
      {
        register: (source, ns) => {
          registered.push({ source, ns });
          return { dispose: codemodeDispose };
        },
      },
      {
        sessionId: 'sess-1',
        resolveIntelligence: () => registry,
        resolveEngine: () => engine,
        resolveAuthority: () => currentAuth,
        resolveHandle: (id, auth) => (id === 'hdl-opaque-1' ? makeHandle(auth) : undefined),
        now: () => NOW,
      },
    );

    expect(registered).toHaveLength(1);
    expect(registered[0]?.source).toBe(INTELLIGENCE_NAMESPACE_DEFAULT_SOURCE);

    const api = bindApi(registered[0]!.ns);
    const capturedInspect = api.inspect;
    const capturedContributors = api.contributors;

    // Mid-flight authority change invalidates the in-progress result.
    const pending = capturedInspect({ handleId: 'hdl-opaque-1' });
    currentAuth = auth2;
    resolvePending({ ok: true, handleId: 'hdl-opaque-1', data: { secret: 'stale' }, checkedAt: NOW });
    const midFlightResult = await pending;
    expect(midFlightResult.ok).toBe(false);
    expect(midFlightResult.code).toBe('authority-changed');

    // Disposing the mount immediately rejects captured closures (idempotent dispose).
    registration.dispose();
    registration.dispose();
    expect(codemodeDispose).toHaveBeenCalledTimes(1);
    await expect(capturedContributors()).rejects.toMatchObject({ code: 'namespace-inactive' });
    await expect(capturedInspect({ handleId: 'hdl-opaque-1' })).rejects.toMatchObject({ code: 'namespace-inactive' });

    // Pre-aborted signal fails immediately with 'cancelled'.
    const abortController = new AbortController();
    abortController.abort();
    const abortedApi = bindApi(
      createIntelligenceNamespace({
        sessionId: 'sess-1',
        resolveIntelligence: () => registry,
        resolveEngine: () => engine,
        resolveAuthority: () => auth1,
        resolveHandle: (id, auth) => makeHandle(auth, { handleId: id }),
        now: () => NOW,
      }),
      makeRun({ signal: abortController.signal }),
    );
    await expect(abortedApi.contributors()).rejects.toMatchObject({ code: 'cancelled' });
    await expect(abortedApi.inspect({ handleId: 'hdl-opaque-1' })).rejects.toMatchObject({ code: 'cancelled' });
  });
});
