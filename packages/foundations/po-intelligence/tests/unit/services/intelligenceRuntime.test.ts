import { PO_CODEMODE_CONTRACT, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import {
  PO_INTELLIGENCE_AUTHORITY_CONTRACT,
  PO_INTELLIGENCE_CONTRACT,
  PO_INTELLIGENCE_ENGINE_CONTRACT,
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceAuthorityContext,
  type IntelligenceContribution,
  type IntelligenceSignal,
  type PoIntelligenceEngineService,
  type PoIntelligenceService,
  type SteeringPacket,
} from '@agimon-ai/po-core/intelligence';
import { PO_LATENT_CATALOG_CONTRACT, type PoLatentOfferReader } from '@agimon-ai/po-core/latentCatalog';
import {
  PO_HOST_SERVICES_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  type PoHostContribution,
  type PoHostServices,
  type PoServerHostService,
  type PoServerScopeService,
  type PoServiceContract,
} from '@agimon-ai/po-core/serverPlugin';
import type { hostTelemetryBackend } from '@agimon-ai/po-core/serverTelemetry';
import { Context, Effect, Exit, Layer, Logger, Scope, Tracer } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import hostRoot from '../../../src/extensions/(backend)/root.server';
import {
  createIntelligenceRuntime,
  IntelligenceRuntimeTag,
  services as sessionServices,
  type IntelligenceRuntime,
} from '../../../src/extensions/workspaces/sessions/(backend)/_lib/intelligenceRuntime';
import { buildIntelligenceAuthorityContext } from '../../../src/services/authority';
import { PO_INTELLIGENCE_HOST_LIMITER_CONTRACT } from '../../../src/services/collection/hostLimiter';
import { DEFAULT_COLLECTION_BUDGETS } from '../../../src/services/collection/types';
import { createIntelligenceTelemetry } from '../../../src/services/intelligenceTelemetry';
import { OBJECTIVE_PROFILE, OBJECTIVE_REGISTRY } from '../../../src/services/objectives/type';

const NOW = new Date(Date.now()).toISOString();
const EXPIRES = new Date(Date.now() + 60 * 60 * 1000).toISOString();

function makeAuthority(
  overrides: { sessionId?: string; sessionGeneration?: string } = {},
): IntelligenceAuthorityContext {
  const baseInput = {
    environmentKind: 'local' as const,
    principal: {
      issuer: 'local',
      subject: 'owner',
      identityKind: 'local-owner' as const,
    },
    workspaceAdmission: {
      workspaceId: 'ws-1',
      admitted: true,
    },
    partition: {
      kind: 'personal' as const,
      spaceId: 'space-1',
      workspaceId: 'ws-1',
    },
    constituency: 'personal' as const,
    lane: 'private' as const,
    sessionId: overrides.sessionId ?? 'sess-1',
    sessionGeneration: overrides.sessionGeneration ?? 'gen-1',
    grants: ['intelligence:collect'],
    trustedAssistant: false,
  };
  const probe = buildIntelligenceAuthorityContext({ ...baseInput, permittedDestinations: [] });
  return buildIntelligenceAuthorityContext({
    ...baseInput,
    permittedDestinations: [`private:${probe.partitionKey}`],
  });
}

function makeSignal(
  overrides: Partial<IntelligenceSignal> & { readonly partitionKey?: string } = {},
): IntelligenceSignal {
  const { partitionKey = 'personal:u-1', ...rest } = overrides;
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    kind: 'signal',
    id: 'sig-1',
    revision: 'rev-1',
    observedAt: NOW,
    expiresAt: EXPIRES,
    audience: { scope: 'personal', partitionKey },
    signalType: 'task-status',
    state: 'open',
    summary: 'Finish Task #81',
    references: [
      {
        namespace: 'tasks',
        resourceType: 'task',
        resourceId: 't-1',
        revision: 'task-r1',
      },
    ],
    correlationKeys: [{ namespace: 'tasks', kind: 'task', value: 't-1' }],
    ...rest,
  };
}

function makePacketFor(contributorId: string, generation: string): SteeringPacket {
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    packetId: `pkt-${contributorId}-${generation}`,
    sessionGeneration: generation,
    authorityFingerprint: 'fp-1',
    partitionKey: 'p-1',
    lane: 'private',
    state: 'actionable',
    collectedAt: NOW,
    validUntil: EXPIRES,
    directions: [],
    signals: [],
    guidance: [],
    opportunities: [],
    suppressions: [],
    inspections: [
      {
        handleId: 'h-1',
        contributorId,
        namespace: 'tasks',
        operation: 'listOpen',
        authorityFingerprint: 'fp-1',
        partitionKey: 'p-1',
        expiresAt: EXPIRES,
        limits: { maxCalls: 1 },
      },
    ],
    degradedContributors: [],
  };
}

interface FakeScopeHarness {
  readonly scope: PoServerScopeService;
  readonly provided: Map<string, unknown>;
}

function createFakeScope(level: 'host' | 'session', parent?: FakeScopeHarness): FakeScopeHarness {
  const provided = new Map<string, unknown>();
  const listeners = new Map<string, Set<(value: unknown) => (() => void) | void>>();
  const cleanups = new Map<string, Map<(value: unknown) => (() => void) | void, () => void>>();

  const resolve = <T>(contract: PoServiceContract<T>): T | undefined => {
    if (provided.has(contract.name)) {
      return provided.get(contract.name) as T;
    }
    return parent?.scope.resolve(contract);
  };

  const notify = (name: string, value: unknown): void => {
    const subs = listeners.get(name);
    if (!subs) return;
    let map = cleanups.get(name);
    if (!map) {
      map = new Map();
      cleanups.set(name, map);
    }
    for (const attach of subs) {
      map.get(attach)?.();
      const cleanup = attach(value);
      if (typeof cleanup === 'function') {
        map.set(attach, cleanup);
      } else {
        map.delete(attach);
      }
    }
  };

  const scope: PoServerScopeService = {
    id: `test-${level}`,
    level,
    owner: { packageName: '@agimon-ai/po-intelligence' } as unknown as PoServerScopeService['owner'],
    snapshot: () =>
      ({ level, services: [...provided.keys()] }) as unknown as ReturnType<PoServerScopeService['snapshot']>,
    provide: async <T>(contract: PoServiceContract<T>, value: T) => {
      provided.set(contract.name, value);
      notify(contract.name, value);
      return async () => {
        if (provided.get(contract.name) === value) {
          provided.delete(contract.name);
        }
      };
    },
    resolve,
    emit: () => {},
    broadcast: () => {},
    on: () => () => {},
    answer: () => () => {},
    ask: () => undefined,
    follow: <T>(contract: PoServiceContract<T>, attach: (value: T) => (() => void) | void) => {
      let subs = listeners.get(contract.name);
      if (!subs) {
        subs = new Set();
        listeners.set(contract.name, subs);
      }
      const typed = attach as (value: unknown) => (() => void) | void;
      subs.add(typed);
      const current = resolve(contract);
      if (current !== undefined) {
        const cleanup = attach(current);
        if (typeof cleanup === 'function') {
          let map = cleanups.get(contract.name);
          if (!map) {
            map = new Map();
            cleanups.set(contract.name, map);
          }
          map.set(typed, cleanup);
        }
      }
      return () => {
        subs?.delete(typed);
        cleanups.get(contract.name)?.get(typed)?.();
        cleanups.get(contract.name)?.delete(typed);
      };
    },
    own: () => {},
  };

  return { scope, provided };
}

function makeFakeHost(scopeLevel: 'host' | 'session'): PoServerHostService {
  return { scope: scopeLevel } as unknown as PoServerHostService;
}

async function mountHostRoot(
  hostScope: FakeScopeHarness,
  options: { readonly useHostServices?: boolean } = {},
): Promise<{ close: () => Promise<void> }> {
  if (options.useHostServices) {
    const hostServices: PoHostServices = {
      register: (_host: PoServerHostService, contribution: PoHostContribution) => {
        void contribution.activate({
          provide: hostScope.scope.provide,
          own: hostScope.scope.own,
        } as unknown as Parameters<PoHostContribution['activate']>[0]);
        return () => {};
      },
    } as unknown as PoHostServices;
    await hostScope.scope.provide(PO_HOST_SERVICES_CONTRACT, hostServices);
  }

  const effectScope = await Effect.runPromise(Scope.make());
  const deps = Layer.mergeAll(
    Layer.succeed(PO_SERVER_HOST_CONTRACT, makeFakeHost('host')),
    Layer.succeed(PO_SERVER_SCOPE_CONTRACT, hostScope.scope),
  );
  const layer = Layer.provide(hostRoot.layer, deps);
  await Effect.runPromise(Layer.buildWithScope(layer, effectScope));
  return {
    close: async () => {
      await Effect.runPromise(Scope.close(effectScope, Exit.void));
    },
  };
}

type HostTelemetryService = Parameters<typeof hostTelemetryBackend>[0];
const HostTelemetryRef = Context.Service<HostTelemetryService>('po/host-telemetry');

function makeFakeHostTelemetry(options: { readonly failFlush?: boolean } = {}) {
  const spans: Array<{ name: string; attributes: Record<string, unknown>; traceId: string; spanId: string }> = [];
  const logs: Array<{ message: unknown; annotations: Record<string, unknown> }> = [];
  let flushCount = 0;
  let spanSeq = 1;

  const tracer = Tracer.make({
    span: (options) => {
      const id = (spanSeq++).toString(16).padStart(16, '0');
      const parentSpan = options.parent._tag === 'Some' ? options.parent.value : undefined;
      const traceId =
        parentSpan?._tag === 'Span' || parentSpan?._tag === 'ExternalSpan' ? parentSpan.traceId : '1'.repeat(32);
      const attributes: Record<string, unknown> = {};
      const span: Tracer.Span = {
        _tag: 'Span',
        name: options.name,
        spanId: id,
        traceId,
        parent: options.parent,
        annotations: options.annotations,
        status: { _tag: 'Started', startTime: options.startTime },
        attributes: new Map(),
        links: options.links,
        sampled: options.sampled,
        kind: options.kind,
        end: () => {
          spans.push({ name: options.name, attributes: { ...attributes }, traceId, spanId: id });
        },
        attribute: (key, value) => {
          attributes[key] = value;
        },
        event: () => {},
        addLinks: () => {},
      };
      return span;
    },
  });

  const logger = Logger.make((opts) => {
    const message = Array.isArray(opts.message) ? opts.message[0] : opts.message;
    logs.push({ message, annotations: {} });
  });

  const flush = vi.fn(async () => {
    flushCount += 1;
    if (options.failFlush) throw new Error('flush failed');
  });

  const service: HostTelemetryService = {
    minimumLogLevel: 'debug',
    endpointSource: 'env',
    endpoint: 'http://127.0.0.1:4318',
    tracer,
    logger,
    flush,
  };

  return {
    service,
    spans,
    logs,
    flush,
    getFlushCount: () => flushCount,
  };
}

async function mountSessionRoot(
  sessionScope: FakeScopeHarness,
  options: {
    readonly hostTelemetry?: HostTelemetryService;
    readonly host?: PoServerHostService;
    readonly agent?: PoHeadlessHostService;
  } = {},
): Promise<{
  runtime: IntelligenceRuntime;
  intelligence: PoIntelligenceService;
  engine: PoIntelligenceEngineService;
  close: () => Promise<void>;
}> {
  const effectScope = await Effect.runPromise(Scope.make());
  const scopeLayer = Layer.succeed(PO_SERVER_SCOPE_CONTRACT, sessionScope.scope);
  const { host, agent } = options;
  const layer = Layer.provide(
    sessionServices[0],
    host && agent
      ? Layer.mergeAll(scopeLayer, Layer.succeed(PO_SERVER_HOST_CONTRACT, host), Layer.succeed(PoHeadlessHost, agent))
      : scopeLayer,
  );
  const context = await Effect.runPromise(
    options.hostTelemetry === undefined
      ? Layer.buildWithScope(layer, effectScope)
      : Layer.buildWithScope(layer, effectScope).pipe(Effect.provideService(HostTelemetryRef, options.hostTelemetry)),
  );
  return {
    runtime: Context.get(context, IntelligenceRuntimeTag).runtime,
    intelligence: Context.get(context, PO_INTELLIGENCE_CONTRACT),
    engine: Context.get(context, PO_INTELLIGENCE_ENGINE_CONTRACT),
    close: async () => {
      await Effect.runPromise(Scope.close(effectScope, Exit.void));
    },
  };
}

describe('createIntelligenceRuntime', () => {
  it('clears affected cursors and cached packets immediately on contributor disposal and reload', () => {
    const runtime = createIntelligenceRuntime({ generation: 'gen-1' });
    const tasks = runtime.registry.register({
      id: 'tasks',
      label: 'Tasks',
      version: '1.0.0',
      description: 'Tasks contributor.',
      families: ['signal'],
      collect: () => ({ items: [] }),
    });
    runtime.registry.register({
      id: 'calendar',
      label: 'Calendar',
      version: '1.0.0',
      description: 'Calendar contributor.',
      families: ['signal'],
      collect: () => ({ items: [] }),
    });

    const taskCursorKey = {
      contributorId: 'tasks',
      schemaVersion: '1',
      sessionGeneration: 'gen-1',
      partitionKey: 'p-1',
      authorityFingerprint: 'fp-1',
    };
    const calendarCursorKey = { ...taskCursorKey, contributorId: 'calendar' };
    const cacheKey = { sessionGeneration: 'gen-1', partitionKey: 'p-1', authorityFingerprint: 'fp-1' };

    runtime.cursorStore.set(taskCursorKey, 'cursor-tasks');
    runtime.cursorStore.set(calendarCursorKey, 'cursor-calendar');
    runtime.packetCache.set(cacheKey, makePacketFor('tasks', 'gen-1'));

    tasks.dispose();
    expect(runtime.cursorStore.get(taskCursorKey)).toBeUndefined();
    expect(runtime.cursorStore.get(calendarCursorKey)).toBe('cursor-calendar');
    expect(runtime.packetCache.get(cacheKey)).toBeUndefined();

    runtime.packetCache.set(cacheKey, makePacketFor('calendar', 'gen-1'));
    runtime.registry.reload('gen-2');
    expect(runtime.cursorStore.size).toBe(0);
    expect(runtime.packetCache.size).toBe(0);

    runtime.dispose();
    expect(runtime.registry.disposed).toBe(true);
  });

  it('shares a genuine host-scoped DI concurrency budget across sessions without globals', async () => {
    const hostAScope = createFakeScope('host');
    const hostBScope = createFakeScope('host');
    const hostA = await mountHostRoot(hostAScope);
    const hostB = await mountHostRoot(hostBScope);

    const hostALimiter = hostAScope.scope.resolve(PO_INTELLIGENCE_HOST_LIMITER_CONTRACT);
    const hostBLimiter = hostBScope.scope.resolve(PO_INTELLIGENCE_HOST_LIMITER_CONTRACT);
    expect(hostALimiter).toBeDefined();
    expect(hostBLimiter).toBeDefined();
    expect(hostALimiter).not.toBe(hostBLimiter);

    const s1Scope = createFakeScope('session', hostAScope);
    const s2Scope = createFakeScope('session', hostAScope);
    const sBScope = createFakeScope('session', hostBScope);
    const s1 = await mountSessionRoot(s1Scope);
    const s2 = await mountSessionRoot(s2Scope);
    const sB = await mountSessionRoot(sBScope);

    expect(s1.runtime.hostConcurrencyLimiter).toBe(hostALimiter);
    expect(s2.runtime.hostConcurrencyLimiter).toBe(hostALimiter);
    expect(sB.runtime.hostConcurrencyLimiter).toBe(hostBLimiter);

    const ac = new AbortController();
    const releases: Array<() => void> = [];
    for (let i = 0; i < DEFAULT_COLLECTION_BUDGETS.maxConcurrentPerHost; i += 1) {
      const release = await s1.runtime.hostConcurrencyLimiter.acquire(ac.signal);
      expect(release).toBeDefined();
      releases.push(release!);
    }

    // Host B is completely unaffected (no module globals).
    const hostBRelease = await sB.runtime.hostConcurrencyLimiter.acquire(ac.signal);
    expect(hostBRelease).toBeDefined();
    hostBRelease!();

    // Session 2 on Host A shares the exhausted 18-slot budget and must wait.
    let s2Acquired = false;
    const s2Wait = s2.runtime.hostConcurrencyLimiter.acquire(ac.signal).then((release) => {
      s2Acquired = true;
      return release;
    });
    await Promise.resolve();
    expect(s2Acquired).toBe(false);

    // Releasing one slot in session 1 unblocks session 2 immediately.
    releases.pop()!();
    const s2Release = await s2Wait;
    expect(s2Acquired).toBe(true);
    expect(s2Release).toBeDefined();
    s2Release!();

    // Disposing session 1 does not break session 2's shared host limiter.
    await s1.close();
    const afterCloseRelease = await s2.runtime.hostConcurrencyLimiter.acquire(ac.signal);
    expect(afterCloseRelease).toBeDefined();
    afterCloseRelease!();

    for (const release of releases) release();
    await s2.close();
    await sB.close();
    await hostA.close();
    await hostB.close();
  });

  it('publishes the host limiter through PO_HOST_SERVICES_CONTRACT when present', async () => {
    const hostScope = createFakeScope('host');
    const host = await mountHostRoot(hostScope, { useHostServices: true });
    const limiter = hostScope.scope.resolve(PO_INTELLIGENCE_HOST_LIMITER_CONTRACT);
    expect(limiter).toBeDefined();
    const s1 = await mountSessionRoot(createFakeScope('session', hostScope));
    expect(s1.runtime.hostConcurrencyLimiter).toBe(limiter);
    await s1.close();
    await host.close();
  });

  it('performs live read-only revision verification (active, stale, missing, ambiguous, revoked) through actual session binding', async () => {
    const hostScope = createFakeScope('host');
    const host = await mountHostRoot(hostScope);
    const sessionScope = createFakeScope('session', hostScope);
    const session = await mountSessionRoot(sessionScope);

    const authority = makeAuthority({
      sessionId: 'sess-live',
      sessionGeneration: session.runtime.registry.generation,
    });
    await sessionScope.scope.provide(PO_INTELLIGENCE_AUTHORITY_CONTRACT, {
      resolve: () => authority,
    });

    const cursorsSeen: Array<string | undefined> = [];
    let currentItems: IntelligenceContribution[] = [
      makeSignal({ id: 'sig-1', revision: 'rev-1', partitionKey: authority.partitionKey }),
    ];
    let shouldThrow = false;

    const reg = session.intelligence.register({
      id: 'tasks',
      label: 'Tasks',
      version: '1.0.0',
      description: 'Tasks contributor.',
      families: ['signal'],
      supportsDelta: true,
      collect: ({ cursor }) => {
        cursorsSeen.push(cursor);
        if (shouldThrow) throw new Error('boom');
        return {
          items: currentItems,
          nextCursor: 'cursor-after-collect',
        };
      },
    });

    const packet = await session.engine.collectPacket({
      authority,
      reason: 'tick',
      requestedAt: NOW,
    });
    expect(packet.signals.map((s) => s.id)).toContain('sig-1');
    cursorsSeen.length = 0;

    // Active: matching item revision and reference revision.
    const active = await session.engine.revalidate(['sig-1'], authority);
    expect(active.valid).toBe(true);
    expect(active.validRefs).toEqual(['sig-1']);
    expect(active.invalidRefs).toEqual([]);
    // Must perform read-only snapshot check without passing/consuming a delta cursor.
    expect(cursorsSeen).toEqual([undefined]);

    // Stale item revision.
    currentItems = [makeSignal({ id: 'sig-1', revision: 'rev-2', partitionKey: authority.partitionKey })];
    const staleItem = await session.engine.revalidate(['sig-1'], authority);
    expect(staleItem.valid).toBe(false);
    expect(staleItem.invalidRefs[0]).toMatchObject({ ref: 'sig-1', reason: 'stale' });

    // Stale reference revision.
    currentItems = [
      makeSignal({
        id: 'sig-1',
        revision: 'rev-1',
        partitionKey: authority.partitionKey,
        references: [{ namespace: 'tasks', resourceType: 'task', resourceId: 't-1', revision: 'task-r2' }],
      }),
    ];
    const staleRef = await session.engine.revalidate(['sig-1'], authority);
    expect(staleRef.valid).toBe(false);
    expect(staleRef.invalidRefs[0]).toMatchObject({ ref: 'sig-1', reason: 'stale' });

    // Missing item.
    currentItems = [];
    const missing = await session.engine.revalidate(['sig-1'], authority);
    expect(missing.valid).toBe(false);
    expect(missing.invalidRefs[0]).toMatchObject({ ref: 'sig-1', reason: 'missing' });

    // Ambiguous duplicate item id.
    currentItems = [makeSignal({ id: 'sig-1', revision: 'rev-1' }), makeSignal({ id: 'sig-1', revision: 'rev-1' })];
    const ambiguous = await session.engine.revalidate(['sig-1'], authority);
    expect(ambiguous.valid).toBe(false);
    expect(ambiguous.invalidRefs[0]).toMatchObject({ ref: 'sig-1', reason: 'missing' });

    // Read error fails closed.
    shouldThrow = true;
    const errored = await session.engine.revalidate(['sig-1'], authority);
    expect(errored.valid).toBe(false);
    expect(errored.invalidRefs[0]).toMatchObject({ ref: 'sig-1', reason: 'missing' });
    shouldThrow = false;

    // Disposing contributor immediately invalidates the cached packet state, failing closed.
    currentItems = [makeSignal({ id: 'sig-1', revision: 'rev-1', partitionKey: authority.partitionKey })];
    reg.dispose();
    const afterDispose = await session.engine.revalidate(['sig-1'], authority);
    expect(afterDispose.valid).toBe(false);
    expect(afterDispose.invalidRefs[0]).toMatchObject({ ref: 'sig-1', reason: 'missing' });

    await session.close();
    await host.close();
  });

  it('binds host telemetry into the production session engine, redacts canaries, and flushes on teardown', async () => {
    const hostTelemetry = makeFakeHostTelemetry();
    const hostScope = createFakeScope('host');
    const host = await mountHostRoot(hostScope);
    const sessionScope = createFakeScope('session', hostScope);
    const session = await mountSessionRoot(sessionScope, { hostTelemetry: hostTelemetry.service });

    expect(session.runtime.telemetry).toBeDefined();

    const authority = makeAuthority({
      sessionId: 'sess-telemetry',
      sessionGeneration: session.runtime.registry.generation,
    });
    await sessionScope.scope.provide(PO_INTELLIGENCE_AUTHORITY_CONTRACT, {
      resolve: () => authority,
    });

    const secretSummary = 'CANARY_PRIVATE_SUMMARY_9f3c2a';
    const secretContributor = 'secret-vendor-canary-77';
    session.intelligence.register({
      id: secretContributor,
      label: 'Secret Vendor',
      version: '1.0.0',
      description: 'Private contributor.',
      families: ['signal'],
      collect: () => ({
        items: [makeSignal({ id: 'sig-canary', summary: secretSummary, partitionKey: authority.partitionKey })],
      }),
    });

    const packet = await session.engine.collectPacket({
      authority,
      reason: 'tick',
      requestedAt: NOW,
    });
    expect(packet.signals.map((s) => s.id)).toContain('sig-canary');

    // Wait a tick for forked Effect log fibers to deliver records to the fake host logger.
    await new Promise((resolve) => setTimeout(resolve, 10));

    const spanNames = hostTelemetry.spans.map((span) => span.name);
    expect(spanNames).toContain('intelligence.collect');
    expect(spanNames).toContain('intelligence.contributor');
    expect(spanNames).toContain('intelligence.rank');
    for (const span of hostTelemetry.spans) {
      expect(span.attributes['service.name']).toBe('po-intelligence');
    }

    const contributorSpan = hostTelemetry.spans.find((span) => span.name === 'intelligence.contributor');
    expect(contributorSpan?.attributes['intelligence.source']).toBe('custom');

    const serialized = JSON.stringify({ spans: hostTelemetry.spans, logs: hostTelemetry.logs });
    expect(serialized).not.toContain(secretSummary);
    expect(serialized).not.toContain(secretContributor);

    const logMessages = hostTelemetry.logs.map((entry) => String(entry.message));
    expect(logMessages).toContain('intelligence.collect');
    expect(logMessages).toContain('intelligence.contributor');
    expect(logMessages).toContain('intelligence.rank');
    expect(logMessages).toContain('intelligence.packet');

    expect(hostTelemetry.getFlushCount()).toBe(0);
    await session.close();
    expect(hostTelemetry.getFlushCount()).toBeGreaterThanOrEqual(1);
    await host.close();
  });

  it('leaves telemetry unbound when host telemetry is absent and swallows flush failure on teardown', async () => {
    const hostScope = createFakeScope('host');
    const host = await mountHostRoot(hostScope);
    const sessionScope = createFakeScope('session', hostScope);
    const noTelemetrySession = await mountSessionRoot(sessionScope);
    expect(noTelemetrySession.runtime.telemetry).toBeUndefined();
    await noTelemetrySession.close();

    const failingHost = makeFakeHostTelemetry({ failFlush: true });
    const failingScope = createFakeScope('session', hostScope);
    const failingSession = await mountSessionRoot(failingScope, { hostTelemetry: failingHost.service });
    expect(failingSession.runtime.telemetry).toBeDefined();
    failingSession.runtime.telemetry?.recordCollect({
      completeness: 'complete',
      outcome: 'complete',
      durationMs: 1,
      eligibleCount: 0,
      selectedCount: 0,
      skippedCount: 0,
      degradedCount: 0,
      itemCount: 0,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(failingSession.close()).resolves.toBeUndefined();
    expect(failingHost.getFlushCount()).toBeGreaterThanOrEqual(1);

    const explicitTelemetry = createIntelligenceTelemetry({
      env: { AGENT_TELEMETRY_DISABLED: '1' },
    });
    const runtime = createIntelligenceRuntime({ telemetry: explicitTelemetry });
    expect(runtime.telemetry).toBe(explicitTelemetry);
    runtime.dispose();
    await explicitTelemetry.shutdown();
    await host.close();
  });

  it('exposes invalidateCaches on PO_INTELLIGENCE_ENGINE_CONTRACT to clear session caches on rollback', async () => {
    const live = makeAuthority({});
    const runtime = createIntelligenceRuntime({
      generation: 'reg-gen-1',
      resolveAuthority: () => live,
      now: () => Date.parse(NOW),
    });

    const collectSpy = vi.fn(async () => ({
      nextCursor: 'cursor-1',
      items: [makeSignal({ id: 'sig-1', audience: { scope: 'personal', partitionKey: live.partitionKey } })],
    }));

    runtime.registry.register({
      id: 'tasks',
      label: 'Tasks',
      version: '1.0.0',
      description: 'Tasks contributor.',
      families: ['signal'],
      supportsDelta: true,
      collect: collectSpy,
    });

    const engineContract: PoIntelligenceEngineService = runtime.engine;
    expect(typeof engineContract.invalidateCaches).toBe('function');

    const packet = await engineContract.collectPacket({ authority: live, reason: 'wake', requestedAt: NOW });
    expect(packet.signals).toHaveLength(1);
    expect(runtime.cursorStore.size).toBe(1);
    expect(runtime.packetCache.size).toBe(1);

    engineContract.invalidateCaches?.(['tasks']);
    expect(runtime.cursorStore.size).toBe(0);
    expect(runtime.packetCache.size).toBe(0);

    // Excluded contributor is not invoked on subsequent collection.
    collectSpy.mockClear();
    const afterDisable = await engineContract.collectPacket({
      authority: live,
      reason: 'wake',
      requestedAt: NOW,
      excludedContributors: ['tasks'],
    });
    expect(collectSpy).not.toHaveBeenCalled();
    expect(afterDisable.signals).toHaveLength(0);

    runtime.dispose();
  });
});

describe('objective designation', () => {
  it('explains why recording is unavailable until the session is a trusted assistant with objectives', async () => {
    const owner = { workspaceId: 'ws-1', sessionId: 'sess-1' };
    let live = false;
    let update: ((live: boolean) => void) | undefined;
    let objectives: readonly unknown[] = [];
    const modes: string[] = [];
    let read: PoLatentOfferReader | undefined;
    const register = vi.fn(() => ({ dispose: vi.fn() }));
    const sessionScope = createFakeScope('session');
    await sessionScope.scope.provide(PO_LATENT_CATALOG_CONTRACT, {
      register: (_source, reader) => {
        read = reader;
        return () => {
          read = undefined;
        };
      },
      list: async () => [],
    });
    await sessionScope.scope.provide(OBJECTIVE_PROFILE, {
      readApplied: () => ({ settings: { objectives }, signal: new AbortController().signal }) as never,
    });
    const session = await mountSessionRoot(sessionScope, {
      host: { scope: 'session', context: owner } as unknown as PoServerHostService,
      agent: {
        context: { sessionId: owner.sessionId, selection: { state: { mode: modes } } },
        registerTool: register,
        registerToolRestriction: register,
        registerResource: register,
      } as unknown as PoHeadlessHostService,
    });
    const offer = async () => (await read?.())?.[0];
    expect((await offer())?.unavailableReason).toContain('does not track objectives');
    expect((await read?.())?.[1]).toMatchObject({ id: 'namespace:objectiveAdmin', active: false });
    modes.push('help');
    expect((await read?.())?.[1]).toMatchObject({ active: true });

    await sessionScope.scope.provide(OBJECTIVE_REGISTRY, {
      active: () => live,
      changed: () => undefined,
      watch: (_owner, next) => {
        update = next;
        next(live);
        return () => undefined;
      },
    });
    expect(await offer()).toMatchObject({ active: false, unavailableReason: expect.stringContaining('not a trusted') });
    expect(register).not.toHaveBeenCalled();

    live = true;
    update?.(true);
    expect(register).toHaveBeenCalled();
    expect(await offer()).toMatchObject({ active: true, guide: 'codemode-how-to-profile-objectives' });
    objectives = [{ id: 'inbox' }];
    expect(await offer()).toMatchObject({ active: true, guide: 'codemode-how-to-objectives' });
    expect(await offer()).not.toHaveProperty('unavailableReason');

    live = false;
    update?.(false);
    expect(await offer()).toMatchObject({ active: false });
    await session.close();
    expect(read).toBeUndefined();
  });
});

describe('lazy session binding', () => {
  it('binds proxies and mounts the codemode namespace without resolving authority or creating the engine', async () => {
    const sessionScope = createFakeScope('session');
    const resolve = vi.fn(() => makeAuthority({ sessionId: 'sess-lazy' }));
    const register = vi.fn(() => ({ dispose: () => {} }));
    await sessionScope.scope.provide(PO_INTELLIGENCE_AUTHORITY_CONTRACT, { resolve });
    await sessionScope.scope.provide(PO_CODEMODE_CONTRACT, { register } as unknown as PoCodemodeService);

    const session = await mountSessionRoot(sessionScope);
    expect(resolve).not.toHaveBeenCalled();
    expect(register).toHaveBeenCalledTimes(1);
    expect(session.runtime.materialized).toEqual({ registry: false, engine: false, telemetry: false });
    expect(session.intelligence.describe()).toEqual([]);
    session.engine.invalidateCaches?.();
    expect(session.runtime.materialized.engine).toBe(false);

    session.intelligence.register({
      id: 'tasks',
      label: 'Tasks',
      version: '1.0.0',
      description: 'Tasks contributor.',
      families: ['signal'],
      collect: () => ({ items: [] }),
    });
    expect(session.runtime.materialized).toEqual({ registry: true, engine: false, telemetry: false });

    await session.engine
      .collectPacket({ authority: makeAuthority({ sessionId: 'sess-lazy' }), reason: 'test', requestedAt: NOW })
      .catch(() => undefined);
    expect(session.runtime.materialized.engine).toBe(true);

    await session.close();
  });
});
