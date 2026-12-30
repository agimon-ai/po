import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { defineRoot } from '../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin } from '../../src/extensions/effectServerPlugin';
import type { PoApiContext } from '../../src/schemas/packageApi';
import { defineServiceContract } from '../../src/schemas/serverScope';
import { PoServerScope } from '../../src/server/serverScope';
import { createPoServerHost } from '../../src/services/serverHost';
import { scopePlugin } from '../support/effectPlugin';

// P3 (scope level): a replaced workspace package reaches only the sessions whose live graph reads it. A session in
// another workspace, and an unrelated session in the same workspace, are never in its blast radius.

const W = defineServiceContract<{ readonly version: string }>('test/blast/w', { scope: 'workspace' });

async function workspace(id: string) {
  const context: PoApiContext = { scope: 'workspace', workspaceId: id, cwd: `/${id}`, onNotice: vi.fn() };
  const host = createPoServerHost({ scope: 'workspace', context });
  const scope = await PoServerScope.open('workspace');
  await scope.serve({ host, platform: createNodePlatform() });
  return { scope, host };
}

async function session(parent: PoServerScope, sessionId: string, packages: Parameters<PoServerScope['install']>[0]) {
  const context: PoApiContext = { scope: 'session', sessionId, cwd: '/repo', onNotice: vi.fn() };
  const host = createPoServerHost({ scope: 'session', context });
  const scope = await PoServerScope.open('session', parent);
  await scope.serve({ host, platform: createNodePlatform() });
  await scope.install(packages);
  return scope;
}

const provider = (version: string) =>
  scopePlugin(
    'w',
    async (scope) => {
      await scope.provide(W, { version });
    },
    { level: 'workspace' },
  );
const reader = () => scopePlugin('reader', () => undefined, { inject: [W] });

describe('blast radius', () => {
  it('reaches only sessions that inject the replaced package', async () => {
    const one = await workspace('one');
    const two = await workspace('two');
    try {
      await one.scope.install([provider('v1')]);
      await two.scope.install([provider('v1')]);
      const reading = await session(one.scope, 'reading', [reader()]);
      const idle = await session(one.scope, 'idle', [scopePlugin('other', () => undefined)]);
      const elsewhere = await session(two.scope, 'elsewhere', [reader()]);
      const reached = one.scope.remountedBy(['w']);
      expect(reached.has(reading)).toBe(true);
      expect(reached.has(idle)).toBe(false);
      expect(reached.has(elsewhere)).toBe(false);
      expect(reached.get(reading)).toEqual(new Set(['reader']));
      expect(one.scope.sessionsRemountedBy([provider('v2')])).toEqual(new Set(['reading']));
    } finally {
      await one.scope.dispose();
      await two.scope.dispose();
      one.host.dispose();
      two.host.dispose();
    }
  });

  it('parks sessions whose roots share a workspace build even without an injected service', async () => {
    const { scope, host } = await workspace('shared');
    const mounts: string[] = [];
    const build = (version: string) => {
      const shared = defineRoot(Effect.succeed({ version }));
      const local = defineRoot(
        Effect.gen(function* () {
          const root = yield* shared.tag;
          mounts.push(root.version);
          return root;
        }),
      );
      return defineEffectServerPlugin({
        name: 'shared-build',
        workspace: { roots: [shared], contributions: {} },
        session: { roots: [local], contributions: {} },
      });
    };
    try {
      const first = build('v1');
      const next = build('v2');
      await scope.install([first]);
      await session(scope, 'working', [first]);
      await session(scope, 'also-working', [first]);
      await session(scope, 'unrelated', [scopePlugin('other', () => undefined)]);
      expect(scope.sessionsRemountedBy([first])).toEqual(new Set());
      const parked = scope.sessionsRemountedBy([next]);
      expect(mounts).toEqual(['v1', 'v1']);
      await scope.reload([next]);
      expect(mounts).toEqual(['v1', 'v1', 'v2', 'v2']);
      expect(parked).toEqual(new Set(['working', 'also-working']));
    } finally {
      await scope.dispose();
      host.dispose();
    }
  });
});
