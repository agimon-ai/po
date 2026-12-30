import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

import {
  PO_CONTEXT_CONTRIBUTIONS_CONTRACT,
  createPoContextContributionsService,
} from '../../../src/exports/contextContributions';
import { defineServiceContract } from '../../../src/schemas/serverScope';
import { PoServerScope } from '../../../src/server/serverScope';
import { createPoServerHost } from '../../../src/services/serverHost';
import { scopePlugin } from '../../support/effectPlugin';

async function setup() {
  const context = { scope: 'session' as const, sessionId: 'session-1', cwd: '/repo', onNotice: vi.fn() };
  const host = createPoServerHost({ scope: 'session', context });
  const scope = await PoServerScope.open('session');
  await scope.serve({ host, platform: createNodePlatform() });
  const registry = createPoContextContributionsService('session-1');
  await scope.bind(PO_CONTEXT_CONTRIBUTIONS_CONTRACT, registry);
  return { scope, registry };
}

const entry = (id: string) => ({ source: 'test', id, label: id, order: 1, snapshot: () => id });

it('aborts stale sibling views before cleanup and restarts against the winning registry', async () => {
  const { scope, registry } = await setup();
  const failed = vi.fn();
  const settled = vi.fn();
  const cleanups: string[] = [];
  const writers = ['a', 'b', 'c'].map((name) =>
    scopePlugin(name, (service) => {
      const view = service.resolve(PO_CONTEXT_CONTRIBUTIONS_CONTRACT)!;
      const handle = view.register(entry(name));
      return () => {
        handle.dispose();
        try {
          view.snapshot();
        } catch (error) {
          cleanups.push(String(error));
        }
      };
    }),
  );
  try {
    await scope.install(writers, { onPackageFailed: failed, onPackageSettled: settled });
    expect(failed).not.toHaveBeenCalled();
    expect(settled.mock.calls.map(([report]) => report.outcome)).toEqual(['installed', 'installed', 'installed']);
    expect(cleanups.length).toBeGreaterThan(0);
    expect(cleanups.every((message) => message.includes('aborted'))).toBe(true);
    expect(registry.snapshot().entries.map((item) => item.id)).toEqual(['a', 'b', 'c']);
  } finally {
    await scope.dispose();
  }
  expect(registry.snapshot().entries).toEqual([]);
});

it('does not retry a CAS loss to a live write outside the startup group', async () => {
  const { scope, registry } = await setup();
  const failed = vi.fn();
  let attempts = 0;
  try {
    await scope.install(
      [
        scopePlugin('writer', (service) => {
          attempts++;
          const handle = service.resolve(PO_CONTEXT_CONTRIBUTIONS_CONTRACT)!.register(entry('candidate'));
          registry.register(entry('live'));
          return () => handle.dispose();
        }),
        scopePlugin('unrelated'),
      ],
      { onPackageFailed: failed },
    );
    expect(attempts).toBe(1);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(registry.snapshot().entries.map((item) => item.id)).toEqual(['live']);
  } finally {
    await scope.dispose();
  }
});

it.each(['first factory', 'middle factory', 'last factory', 'CAS'])(
  'restores measured declarations and siblings after a %s failure',
  async (failure) => {
    const { scope, registry } = await setup();
    const writers = (version: string, fail = false) =>
      ['a', 'b', 'c'].map((name) => ({
        declaration: {
          packageName: name,
          contentRevision: name + version,
          module: '/test/module.mjs',
          entry: './server.mjs',
          scopes: ['session' as const],
          owners: [],
          required: false,
        },
        plugin: scopePlugin(name, (service) => {
          if (fail && name === (failure === 'first factory' ? 'a' : failure === 'last factory' ? 'c' : 'b')) {
            if (failure !== 'CAS') throw new Error('failed replacement');
            registry.register(entry('outside'));
          }
          const handle = service.resolve(PO_CONTEXT_CONTRIBUTIONS_CONTRACT)!.register(entry(name + version));
          return () => handle.dispose();
        }),
      }));
    const revisions = () =>
      scope
        .loadedPackages()
        .map((item) => item.contentRevision)
        .sort((a, b) => String(a).localeCompare(String(b)));
    const failed = vi.fn();
    try {
      await scope.install(writers('1'));
      const replacement = scope.reload(writers('2', true), { swap: 'replace', onPackageFailed: failed });
      if (failure !== 'CAS') {
        await replacement;
        expect(failed).toHaveBeenCalledTimes(1);
      } else await expect(replacement).rejects.toThrow('Stale candidate transaction');
      expect(revisions()).toEqual(['a1', 'b1', 'c1']);
      expect(registry.snapshot().entries.map((item) => item.id)).toEqual(
        failure !== 'CAS' ? ['a1', 'b1', 'c1'] : ['a1', 'b1', 'c1', 'outside'],
      );
      await scope.reload(writers('2'), { swap: 'replace' });
      expect(revisions()).toEqual(['a2', 'b2', 'c2']);
    } finally {
      await scope.dispose();
    }
  },
);

it('does not retry a duplicate binding just because a sibling published a registry write', async () => {
  const { scope } = await setup();
  const tag = defineServiceContract<string>('test/shared', { scope: 'session' });
  const failed = vi.fn();
  const attempts: string[] = [];
  try {
    await scope.install(
      ['a', 'b'].map((name) =>
        scopePlugin(name, async (service) => {
          attempts.push(name);
          const handle = service.resolve(PO_CONTEXT_CONTRIBUTIONS_CONTRACT)!.register(entry(name));
          await service.provide(tag, name);
          return () => handle.dispose();
        }),
      ),
      { onPackageFailed: failed },
    );
    expect(failed).toHaveBeenCalledTimes(1);
    expect(failed.mock.calls[0]![0].reason).toContain('Duplicate binding');
    expect(attempts).toEqual(['a', 'b']);
  } finally {
    await scope.dispose();
  }
});
