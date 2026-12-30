import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import type { PoApiContext } from '../../src/schemas/packageApi';
import { defineServiceContract } from '../../src/schemas/serverScope';
import { PoServerScope } from '../../src/server/serverScope';
import { createPoServerHost } from '../../src/services/serverHost';
import type { PoServerPackageFailure } from '../../src/types/server/serverScope';
import { scopePlugin } from '../support/effectPlugin';

// Step 6: live follow edges in the snapshot, graph-aware blast radius, and two-phase consumer restarts.

const A = defineServiceContract<{ readonly version: string }>('test/graph-scope/a', { scope: 'session' });
const B = defineServiceContract<{ readonly version: string }>('test/graph-scope/b', { scope: 'session' });

async function served() {
  const context: PoApiContext = { scope: 'session', sessionId: 'graph', cwd: '/repo', onNotice: vi.fn() };
  const host = createPoServerHost({ scope: 'session', context });
  const scope = await PoServerScope.open('session');
  await scope.serve({ host, platform: createNodePlatform() });
  return {
    scope,
    close: async () => {
      await scope.dispose();
      host.dispose();
    },
  };
}

const provider = (version: string) =>
  scopePlugin('a', async (scope) => {
    await scope.provide(A, { version });
  });

describe('service graph in a live scope', () => {
  it('lists follow edges and separates remounted from affected packages', async () => {
    const { scope, close } = await served();
    try {
      await scope.install([
        provider('v1'),
        scopePlugin(
          'b',
          async (s) => {
            await s.provide(B, { version: `b:${String(s.resolve(A)?.version)}` });
          },
          {
            inject: [A],
          },
        ),
        scopePlugin('f', (s) => void s.follow(A, () => undefined)),
      ]);
      const edges = scope.snapshot().edges;
      expect(edges.some((edge) => edge.name === A.name && edge.kind === 'follow' && edge.consumer.endsWith(':f'))).toBe(
        true,
      );
      expect(edges.some((edge) => edge.name === A.name && edge.kind === 'inject' && edge.consumer.endsWith(':b'))).toBe(
        true,
      );
      expect([...(scope.remountedBy(['a']).get(scope) ?? [])]).toEqual(['b']);
      expect([...(scope.affectedBy(['a']).get(scope) ?? [])].sort()).toEqual(['b', 'f']);
    } finally {
      await close();
    }
  });

  it('keeps a consumer serving when its restart after a provider change fails', async () => {
    const { scope, close } = await served();
    const failures: PoServerPackageFailure[] = [];
    let mounts = 0;
    try {
      await scope.install(
        [
          provider('v1'),
          scopePlugin(
            'b',
            async (s) => {
              mounts += 1;
              if (mounts > 1) throw new Error('restart failed');
              await s.provide(B, { version: `b:${String(s.resolve(A)?.version)}` });
            },
            { inject: [A] },
          ),
        ],
        { onPackageFailed: (failure) => failures.push(failure) },
      );
      await scope.install([provider('v2')], { onPackageFailed: (failure) => failures.push(failure) });
      await vi.waitFor(() => expect(failures.some(({ stage }) => stage === 'reconcile')).toBe(true));
      expect(scope.resolve(B)).toEqual({ version: 'b:v1' });
      expect(failures.find(({ stage }) => stage === 'reconcile')).toMatchObject({
        packageName: 'b',
        previous: 'restored',
      });
    } finally {
      await close();
    }
  });
});
