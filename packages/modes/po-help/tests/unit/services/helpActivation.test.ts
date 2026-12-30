import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { HelpActivationError } from '../../../src/dataTypes/helpActivationError';
import type { PoHelpContribution, PoHelpSkill } from '../../../src/schemas/helpService';
import { DefaultHelpActivationService } from '../../../src/services/helpActivation';
import type { HelpActivationDependencies, ResolvedHelpIndex } from '../../../src/types/help';

function contribution(source: string, name = `${source.split('/').at(-1)}-help`): PoHelpContribution {
  return {
    source,
    moduleUrl: `file:///packages/${source.split('/').at(-1)}/extension.mjs`,
    skills: [{ name, description: `Help for ${source}.` }],
  };
}

function resolved(source: string, byteLength = 100): ResolvedHelpIndex {
  return {
    identity: {
      source,
      version: '1.0.0',
      packageRoot: `/packages/${source.split('/').at(-1)}`,
      modulePath: `/packages/${source.split('/').at(-1)}/extension.mjs`,
    },
    location: 'local',
    filePath: `/packages/${source.split('/').at(-1)}/llms.txt`,
    referenceBase: `/packages/${source.split('/').at(-1)}`,
    byteLength,
    digest: source,
  };
}

function skill(source: string, name: string): PoHelpSkill {
  return {
    source,
    name,
    description: `Help for ${source}.`,
    filePath: `/cache/${source}/${name}/SKILL.md`,
    baseDir: `/cache/${source}/${name}`,
  };
}

function dependencies(overrides: Partial<HelpActivationDependencies> = {}) {
  const published: unknown[] = [];
  const defaults: HelpActivationDependencies = {
    resolver: { resolve: vi.fn(async (entry) => resolved(entry.source)) },
    materializer: {
      materialize: vi.fn(async (entry: PoHelpContribution) =>
        entry.skills.map(({ name }) => skill(entry.source, name)),
      ),
    },
    publisher: { publish: vi.fn((snapshot) => published.push(snapshot)) },
    onBackgroundError: vi.fn(),
  };
  return { dependencies: { ...defaults, ...overrides }, published };
}

describe('Help activation service', () => {
  it('resolves ordered batches with at most four concurrent contributors', async () => {
    let running = 0,
      peak = 0;
    const fixture = dependencies({
      resolver: {
        async resolve(entry) {
          peak = Math.max(peak, ++running);
          await Promise.resolve();
          running--;
          return resolved(entry.source);
        },
      },
    });
    const service = new DefaultHelpActivationService(fixture.dependencies);
    const entries = Array.from({ length: 16 }, (_, i) => contribution('@agimon-ai/pkg' + i));
    service.replaceContributions(entries);
    const start = performance.now();
    for (let i = 0; i < 20; i++)
      expect((await service.activate()).skills.map((x) => x.source)).toEqual(entries.map((x) => x.source).sort());
    if (process.env.PO_BENCH) console.info('activation 20x16', performance.now() - start);
    expect(peak).toBe(4);
    service.dispose();
  });

  it('isolates a contributor that throws while constructing its Effect', async () => {
    const fixture = dependencies();
    fixture.dependencies.resolver.resolveEffect = (entry) => {
      if (entry.source.endsWith('/broken')) throw new Error('broken resolver');
      return Effect.succeed(resolved(entry.source));
    };
    const service = new DefaultHelpActivationService(fixture.dependencies);
    service.replaceContributions([contribution('@agimon-ai/broken'), contribution('@agimon-ai/valid')]);
    expect(await service.activate()).toMatchObject({
      activation: 'degraded',
      diagnostics: [{ source: '@agimon-ai/broken', message: 'broken resolver' }],
      skills: [{ source: '@agimon-ai/valid' }],
    });
    expect(fixture.dependencies.resolver.resolve).not.toHaveBeenCalled();
    service.dispose();
  });
  it('interrupts superseded non-cooperative work without waiting for its promise', async () => {
    const fixture = dependencies();
    vi.mocked(fixture.dependencies.resolver.resolve).mockImplementationOnce(() => new Promise(() => {}));
    const service = new DefaultHelpActivationService(fixture.dependencies);
    service.replaceContributions([contribution('@agimon-ai/stalled')]);
    const stale = expect(service.activate()).rejects.toThrow('cancelled');
    const current = await service.activate();
    await stale;
    expect(current.activation).toBe('active');
    expect(fixture.dependencies.materializer.materialize).toHaveBeenCalledOnce();
    service.dispose();
  });
  it('performs no loading while inactive and atomically publishes an active candidate', async () => {
    const fixture = dependencies();
    const service = new DefaultHelpActivationService(fixture.dependencies);
    service.replaceContributions([contribution('@agimon-ai/workflow')]);

    expect(fixture.dependencies.resolver.resolve).not.toHaveBeenCalled();
    const state = await service.activate();

    expect(state.activation).toBe('active');
    expect(state.skills.map(({ name }) => name)).toEqual(['workflow-help']);
    expect(fixture.published).toMatchObject([
      { activation: 'activating', skills: [] },
      { activation: 'active', skills: [{ name: 'workflow-help' }] },
    ]);
  });

  it('degrades on source failures and resolves Help collisions by sorted package source', async () => {
    const resolver = {
      resolve: vi.fn(async (entry: PoHelpContribution) => {
        if (entry.source.endsWith('/broken')) throw new Error('offline');
        return resolved(entry.source);
      }),
    };
    const fixture = dependencies({ resolver });
    const service = new DefaultHelpActivationService(fixture.dependencies);
    service.replaceContributions([
      contribution('@agimon-ai/zeta', 'shared-help'),
      contribution('@agimon-ai/broken', 'broken-help'),
      contribution('@agimon-ai/alpha', 'shared-help'),
    ]);

    const state = await service.activate();

    expect(state.activation).toBe('degraded');
    expect(state.skills).toEqual([skill('@agimon-ai/alpha', 'shared-help')]);
    expect(state.diagnostics.map(({ code, source }) => [code, source])).toEqual([
      ['HELP_SOURCE_FAILED', '@agimon-ai/broken'],
      ['HELP_SKILL_COLLISION', '@agimon-ai/zeta'],
    ]);
  });

  it('discards a totally failed candidate and remains inactive', async () => {
    const fixture = dependencies({
      resolver: { resolve: vi.fn(async () => Promise.reject(new Error('unavailable'))) },
    });
    const service = new DefaultHelpActivationService(fixture.dependencies);
    service.replaceContributions([contribution('@agimon-ai/broken')]);

    await expect(service.activate()).rejects.toBeInstanceOf(HelpActivationError);

    expect(service.getState()).toMatchObject({ activation: 'inactive', skills: [] });
    expect(service.getState().diagnostics[0]).toMatchObject({ code: 'HELP_SOURCE_FAILED' });
  });

  it('deactivation immediately removes skills and aborts in-flight work', async () => {
    const resolver = {
      resolve: vi.fn(
        (_entry: PoHelpContribution, signal: AbortSignal) =>
          new Promise<ResolvedHelpIndex>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          }),
      ),
    };
    const fixture = dependencies({ resolver });
    const service = new DefaultHelpActivationService(fixture.dependencies);
    service.replaceContributions([contribution('@agimon-ai/slow')]);
    const activation = service.activate();
    expect(service.getState().activation).toBe('activating');

    const inactive = service.deactivate();

    expect(inactive).toEqual({ activation: 'inactive', skills: [], diagnostics: [] });
    await expect(activation).rejects.toThrowError('cancelled');
    expect(service.getState().activation).toBe('inactive');
  });

  it('restores the last settled snapshot when an action signal cancels activation', async () => {
    let slow = false;
    const resolver = {
      resolve: vi.fn((entry: PoHelpContribution, signal: AbortSignal) => {
        if (!slow) return Promise.resolve(resolved(entry.source));
        return new Promise<ResolvedHelpIndex>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }),
    };
    const fixture = dependencies({ resolver });
    const service = new DefaultHelpActivationService(fixture.dependencies);
    service.replaceContributions([contribution('@agimon-ai/alpha')]);
    await service.activate();

    slow = true;
    const controller = new AbortController();
    const activation = service.activate(controller.signal);
    controller.abort();

    await expect(activation).rejects.toThrowError('cancelled');
    expect(service.getState()).toMatchObject({
      activation: 'active',
      skills: [{ source: '@agimon-ai/alpha' }],
    });
  });

  it('does not report expected cancellation when deactivation stops reconciliation', async () => {
    let slow = false;
    const aborted = vi.fn();
    const resolver = {
      resolve: vi.fn((entry: PoHelpContribution, signal: AbortSignal) => {
        if (!slow) return Promise.resolve(resolved(entry.source));
        return new Promise<ResolvedHelpIndex>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              aborted();
              reject(new Error('aborted'));
            },
            { once: true },
          );
        });
      }),
    };
    const backgroundError = vi.fn();
    const fixture = dependencies({ resolver, onBackgroundError: backgroundError });
    const service = new DefaultHelpActivationService(fixture.dependencies);
    service.replaceContributions([contribution('@agimon-ai/alpha')]);
    await service.activate();

    slow = true;
    service.replaceContributions([contribution('@agimon-ai/beta')]);
    service.deactivate();

    await vi.waitFor(() => expect(aborted).toHaveBeenCalledOnce());
    await Promise.resolve();
    expect(service.getState().activation).toBe('inactive');
    expect(backgroundError).not.toHaveBeenCalled();
  });

  it('keeps expected reconciliation failures in the published state', async () => {
    let unavailable = false;
    const resolver = {
      resolve: vi.fn(async (entry: PoHelpContribution) => {
        if (unavailable) throw new Error('offline');
        return resolved(entry.source);
      }),
    };
    const backgroundError = vi.fn();
    const fixture = dependencies({ resolver, onBackgroundError: backgroundError });
    const service = new DefaultHelpActivationService(fixture.dependencies);
    service.replaceContributions([contribution('@agimon-ai/alpha')]);
    await service.activate();

    unavailable = true;
    service.replaceContributions([contribution('@agimon-ai/beta')]);

    await vi.waitFor(() => expect(service.getState().activation).toBe('inactive'));
    expect(service.getState().diagnostics).toMatchObject([{ code: 'HELP_SOURCE_FAILED' }]);
    expect(backgroundError).not.toHaveBeenCalled();
  });

  it('reconciles registration changes only while active', async () => {
    const backgroundError = vi.fn();
    const fixture = dependencies({ onBackgroundError: backgroundError });
    const service = new DefaultHelpActivationService(fixture.dependencies);
    service.replaceContributions([contribution('@agimon-ai/alpha')]);
    await service.activate();

    service.replaceContributions([contribution('@agimon-ai/beta')]);
    await vi.waitFor(() => expect(service.getState().skills.map(({ source }) => source)).toEqual(['@agimon-ai/beta']));
    service.replaceContributions([contribution('@agimon-ai/beta')]);

    expect(backgroundError).not.toHaveBeenCalled();
    expect(fixture.dependencies.resolver.resolve).toHaveBeenCalledTimes(2);
  });

  it.each(['withdraw', 'replace'] as const)(
    'immediately revokes a changed owner during %s reconciliation',
    async (change) => {
      let resolvePending!: (value: ResolvedHelpIndex) => void;
      const pending = new Promise<ResolvedHelpIndex>((resolve) => {
        resolvePending = resolve;
      });
      const fixture = dependencies();
      const service = new DefaultHelpActivationService(fixture.dependencies);
      const alpha = contribution('@agimon-ai/alpha');
      const beta = contribution('@agimon-ai/beta');
      service.replaceContributions([alpha, beta]);
      await service.activate();
      vi.mocked(fixture.dependencies.resolver.resolve).mockImplementation(() => pending);

      try {
        service.replaceContributions(
          change === 'withdraw' ? [beta] : [{ ...alpha, moduleUrl: 'file:///replacement.mjs' }, beta],
        );
        expect(service.getState()).toMatchObject({
          activation: 'activating',
          skills: [skill(beta.source, 'beta-help')],
        });
        expect(fixture.published.at(-1)).toMatchObject({ skills: [skill(beta.source, 'beta-help')] });
        service.deactivate();
        resolvePending(resolved(beta.source));
        await pending;
        await Promise.resolve();
        expect(fixture.dependencies.materializer.materialize).toHaveBeenCalledTimes(2);
        expect(service.getState()).toEqual({ activation: 'inactive', skills: [], diagnostics: [] });
      } finally {
        service.dispose();
        resolvePending(resolved(beta.source));
      }
    },
  );

  it('does not resurrect a withdrawn owner when a subsequent refresh is cancelled', async () => {
    const fixture = dependencies();
    const service = new DefaultHelpActivationService(fixture.dependencies);
    const alpha = contribution('@agimon-ai/alpha');
    const beta = contribution('@agimon-ai/beta');
    service.replaceContributions([alpha, beta]);
    await service.activate();
    vi.mocked(fixture.dependencies.resolver.resolve).mockImplementation(
      (_entry, signal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
        ),
    );

    service.replaceContributions([beta]);
    const controller = new AbortController();
    const refresh = service.activate(controller.signal);
    controller.abort();
    await expect(refresh).rejects.toThrow('cancelled');
    expect(service.getState()).toMatchObject({ activation: 'active', skills: [skill(beta.source, 'beta-help')] });
    service.dispose();
  });
  it('bounds aggregate loaded bytes and publishes state subscriptions', async () => {
    const fixture = dependencies({
      resolver: { resolve: vi.fn(async (entry) => resolved(entry.source, 1024 * 1024)) },
    });
    const service = new DefaultHelpActivationService(fixture.dependencies);
    const listener = vi.fn();
    const unsubscribe = service.subscribe(listener);
    service.replaceContributions(Array.from({ length: 5 }, (_, index) => contribution(`@agimon-ai/source-${index}`)));

    const state = await service.activate();

    expect(state.activation).toBe('degraded');
    expect(state.skills).toHaveLength(4);
    expect(state.diagnostics[0]).toMatchObject({ code: 'HELP_AGGREGATE_LIMIT' });
    expect(listener).toHaveBeenCalled();
    unsubscribe();
    service.dispose();
    service.dispose();
    expect(service.getState().activation).toBe('inactive');
    await expect(service.activate()).rejects.toThrowError('disposed');
  });
});
