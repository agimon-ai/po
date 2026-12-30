import { describe, expect, it, vi } from 'vitest';

import type { PoTransitionRequest, TransitionSelectionSnapshot } from '../../src/schemas/transition';
import { classifyTransition, type TransitionClassifierContext } from '../../src/services/transitionClassifier';
import { createPoTransitionCoordinator } from '../../src/services/transitionCoordinator';

const BASE_SNAPSHOT: TransitionSelectionSnapshot = {
  preset: 'default',
  domains: ['general'],
  layers: ['base', 'coding'],
  profile: 'p1',
  compositionFingerprint: 'fp-default',
  parentActivation: ['coding'],
  childActivation: [],
};

function makeRequest(
  target: PoTransitionRequest['target'],
  overrides: Partial<PoTransitionRequest> = {},
): PoTransitionRequest {
  return {
    operationId: `op-${Math.random().toString(36).slice(2)}`,
    sessionId: 'sess-1',
    hostGeneration: 'gen-1',
    source: 'system',
    target,
    ...overrides,
  };
}

function makeContext(overrides: Partial<TransitionClassifierContext> = {}): TransitionClassifierContext {
  return {
    current: BASE_SNAPSHOT,
    resolveLayers: (preset) => (preset === 'full' ? ['base', 'coding', 'design'] : ['base', 'coding']),
    extensionLayers: (layers) => layers.filter((layer) => layer !== 'base'),
    synchronization: { kind: 'launcher-composed' },
    ...overrides,
  };
}

describe('classifyTransition', () => {
  it('classifies live, domains, and profile transitions including no-change', () => {
    const ctx = makeContext();

    const live = classifyTransition(makeRequest({ axis: 'live', capability: 'mode' }), ctx);
    expect(live.disposition).toBe('live');
    expect(live.diagnostics).toEqual(['transition.live.capability']);

    const sameDomains = classifyTransition(makeRequest({ axis: 'domains', domains: ['general'] }), ctx);
    expect(sameDomains.disposition).toBe('live');
    expect(sameDomains.diagnostics).toEqual(['transition.no-change']);

    const changedDomains = classifyTransition(makeRequest({ axis: 'domains', domains: ['general', 'dev'] }), ctx);
    expect(changedDomains.disposition).toBe('reload');
    expect(changedDomains.strategy).toBe('pi-reload');
    expect(changedDomains.reloadHandoffRequired).toBe(true);

    const sameProfile = classifyTransition(makeRequest({ axis: 'profile', profile: 'p1' }), ctx);
    expect(sameProfile.diagnostics).toEqual(['transition.no-change']);

    const changedProfile = classifyTransition(makeRequest({ axis: 'profile', profile: 'p2' }), ctx);
    expect(changedProfile.disposition).toBe('reload');
    expect(changedProfile.diagnostics).toEqual(['transition.reload.profile']);
  });

  it('classifies preset transitions across launcher-composed, synchronized, and launcher modes', () => {
    const samePreset = classifyTransition(makeRequest({ axis: 'preset', preset: 'default' }), makeContext());
    expect(samePreset.diagnostics).toEqual(['transition.no-change']);

    const sameFingerprint = classifyTransition(
      makeRequest({ axis: 'preset', preset: 'alias' }),
      makeContext({
        resolveComposition: () => ({ fingerprint: 'fp-default', parentActivation: ['coding'], childActivation: [] }),
      }),
    );
    expect(sameFingerprint.diagnostics).toEqual(['transition.no-change']);

    const launcherComposed = classifyTransition(makeRequest({ axis: 'preset', preset: 'full' }), makeContext());
    expect(launcherComposed.disposition).toBe('reload');

    const syncMissingResolution = classifyTransition(
      makeRequest({ axis: 'preset', preset: 'full' }),
      makeContext({
        synchronization: { kind: 'synchronized', resolutionAvailable: false, availableCompositionFingerprints: [] },
      }),
    );
    expect(syncMissingResolution.disposition).toBe('sync-required');
    expect(syncMissingResolution.diagnostics).toEqual(['transition.sync-required.resolution']);

    const syncMissingArtifact = classifyTransition(
      makeRequest({ axis: 'preset', preset: 'full' }),
      makeContext({
        synchronization: {
          kind: 'synchronized',
          resolutionAvailable: true,
          availableCompositionFingerprints: ['fp-other'],
        },
        resolveComposition: () => ({
          fingerprint: 'fp-full',
          parentActivation: ['coding', 'design'],
          childActivation: [],
        }),
      }),
    );
    expect(syncMissingArtifact.disposition).toBe('sync-required');
    expect(syncMissingArtifact.diagnostics).toEqual(['transition.sync-required.artifact']);

    const syncReady = classifyTransition(
      makeRequest({ axis: 'preset', preset: 'full' }),
      makeContext({
        synchronization: {
          kind: 'synchronized',
          resolutionAvailable: true,
          availableCompositionFingerprints: ['fp-full'],
        },
        resolveComposition: () => ({
          fingerprint: 'fp-full',
          parentActivation: ['coding', 'design'],
          childActivation: [],
        }),
      }),
    );
    expect(syncReady.disposition).toBe('reload');

    const relaunchByActivation = classifyTransition(
      makeRequest({ axis: 'preset', preset: 'full' }),
      makeContext({
        synchronization: { kind: 'launcher' },
        resolveComposition: () => ({
          fingerprint: 'fp-full',
          parentActivation: ['coding', 'design'],
          childActivation: [],
        }),
      }),
    );
    expect(relaunchByActivation.disposition).toBe('relaunch');
    expect(relaunchByActivation.externalRelaunchRequired).toBe(true);

    const reloadSameActivation = classifyTransition(
      makeRequest({ axis: 'preset', preset: 'full' }),
      makeContext({
        synchronization: { kind: 'launcher' },
        resolveComposition: () => ({ fingerprint: 'fp-full', parentActivation: ['coding'], childActivation: [] }),
      }),
    );
    expect(reloadSameActivation.disposition).toBe('reload');

    const relaunchByLayers = classifyTransition(
      makeRequest({ axis: 'preset', preset: 'full' }),
      makeContext({
        current: { preset: 'default', domains: ['general'], layers: ['base', 'coding'] },
        synchronization: { kind: 'launcher' },
      }),
    );
    expect(relaunchByLayers.disposition).toBe('relaunch');
  });
});

describe('createPoTransitionCoordinator', () => {
  it('validates session, host generation, abort, duplicate ids, and live execution', async () => {
    let configGeneration = 'cfg-1';
    const coordinator = createPoTransitionCoordinator({
      sessionId: 'sess-1',
      hostGeneration: 'gen-1',
      classifierContext: () => makeContext(),
      generation: () => ({ sessionId: 'sess-1', hostGeneration: 'gen-1', configGeneration }),
    });

    const wrongSession = await coordinator.execute(
      makeRequest({ axis: 'domains', domains: ['dev'] }, { sessionId: 'other' }),
    );
    expect(wrongSession.outcome).toBe('stale');

    const wrongGen = await coordinator.execute(
      makeRequest({ axis: 'domains', domains: ['dev'] }, { hostGeneration: 'other' }),
    );
    expect(wrongGen.outcome).toBe('stale');

    const aborted = new AbortController();
    aborted.abort();
    const abortedResult = await coordinator.execute(
      makeRequest({ axis: 'domains', domains: ['dev'] }, { signal: aborted.signal }),
    );
    expect(abortedResult.outcome).toBe('rejected');

    const missingLiveExec = await coordinator.execute(makeRequest({ axis: 'live', capability: 'mode' }));
    expect(missingLiveExec.outcome).toBe('rejected');
    expect(missingLiveExec.diagnostics).toContain('transition.rejected.unavailable');

    const liveOk = await coordinator.execute(makeRequest({ axis: 'live', capability: 'mode' }), async () => 'applied');
    expect(liveOk.outcome).toBe('applied');

    const liveThrows = await coordinator.execute(makeRequest({ axis: 'live', capability: 'mode' }), async () => {
      throw new Error('boom');
    });
    expect(liveThrows.outcome).toBe('rejected');

    const liveStaleAfter = await coordinator.execute(makeRequest({ axis: 'live', capability: 'mode' }), async () => {
      configGeneration = 'cfg-2';
      return 'applied';
    });
    expect(liveStaleAfter.outcome).toBe('stale');

    const dupOp = makeRequest({ axis: 'domains', domains: ['dev'] }, { operationId: 'dup-1' });
    const first = await coordinator.execute(dupOp);
    expect(first.outcome).toBe('queued');
    const second = await coordinator.execute(dupOp);
    expect(second.outcome).toBe('rejected');
    expect(second.diagnostics).toContain('transition.rejected.duplicate');

    coordinator.dispose();
    coordinator.dispose();
    const afterDispose = await coordinator.execute(makeRequest({ axis: 'domains', domains: ['x'] }));
    expect(afterDispose.outcome).toBe('rejected');
  });

  it('cancels queued work without releasing an active writer and recovers from failure', async () => {
    const coordinator = createPoTransitionCoordinator({
      sessionId: 'sess-1',
      hostGeneration: 'gen-1',
      classifierContext: makeContext,
    });
    let start!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const target = { axis: 'domains', domains: ['dev'] } as const;
    const first = coordinator.execute(makeRequest(target), async () => {
      start();
      await gate;
      throw new Error('writer failed');
    });
    await started;
    const abort = new AbortController();
    const writer = vi.fn(async () => 'applied' as const);
    const second = coordinator.execute(makeRequest(target, { signal: abort.signal }), writer);
    const third = coordinator.execute(makeRequest(target), writer);
    abort.abort();
    expect((await second).diagnostics).toContain('transition.rejected.aborted');
    expect(writer).not.toHaveBeenCalled();
    release();
    await expect(first).rejects.toThrow('writer failed');
    expect((await third).outcome).toBe('applied');
    expect(writer).toHaveBeenCalledOnce();
    coordinator.dispose();
  });

  it('queues structural transitions, handles sync-required, unchanged, and accepted generation changes', async () => {
    let hostGen = 'gen-1';
    const executeStructural = vi.fn(async () => 'applied' as const);
    const coordinator = createPoTransitionCoordinator({
      sessionId: 'sess-1',
      hostGeneration: 'gen-1',
      classifierContext: () =>
        makeContext({
          synchronization: { kind: 'synchronized', resolutionAvailable: false, availableCompositionFingerprints: [] },
        }),
      generation: () => ({ sessionId: 'sess-1', hostGeneration: hostGen }),
      acceptGenerationChange: () => true,
      executeStructural,
    });

    const unchanged = await coordinator.execute(makeRequest({ axis: 'domains', domains: ['general'] }));
    expect(unchanged.outcome).toBe('unchanged');

    const syncRequired = await coordinator.execute(makeRequest({ axis: 'preset', preset: 'full' }));
    expect(syncRequired.outcome).toBe('rejected');

    const applied = await coordinator.execute(makeRequest({ axis: 'domains', domains: ['dev'] }));
    expect(applied.outcome).toBe('applied');
    expect(executeStructural).toHaveBeenCalledTimes(1);
    expect(coordinator.plan(makeRequest({ axis: 'domains', domains: ['dev'] })).diagnostics).toEqual([
      'transition.no-change',
    ]);

    hostGen = 'gen-2';
    const staleHost = await coordinator.execute(makeRequest({ axis: 'domains', domains: ['ops'] }));
    expect(staleHost.outcome).toBe('stale');

    coordinator.dispose();
  });
});
