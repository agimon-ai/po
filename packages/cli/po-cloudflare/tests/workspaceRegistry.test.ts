import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { PO_WORKSPACE_REGISTRY_CONTRACT } from '@agimon-ai/po-core/workspaceRegistry';
import { describe, expect, it } from 'vitest';

import { bindSessionWorkspaceRegistry } from '../src/composition/workspaceRegistry';

describe('session object workspace registry', () => {
  it('binds an empty inventory for legacy sessions without inventing a tenant identity', async () => {
    const scope = await PoServerScope.open('host');
    try {
      await bindSessionWorkspaceRegistry(scope, undefined, '/workspace');
      expect(await scope.resolve(PO_WORKSPACE_REGISTRY_CONTRACT)!.list()).toEqual([]);
    } finally {
      await scope.dispose();
    }
  });

  it('inherits only its admitted workspace and never exposes another tenant', async () => {
    const a = await PoServerScope.open('host');
    const b = await PoServerScope.open('host');
    try {
      await bindSessionWorkspaceRegistry(a, 'workspace-a', '/workspace');
      await bindSessionWorkspaceRegistry(b, 'workspace-b', '/workspace');
      const session = await PoServerScope.open('session', a);
      const registry = session.resolve(PO_WORKSPACE_REGISTRY_CONTRACT)!;
      expect(await registry.list()).toEqual([{ id: 'workspace-a', root: '/workspace', metadata: {} }]);
      expect(await registry.resolve({ id: 'workspace-b' })).toEqual({ status: 'missing' });
      expect(await b.resolve(PO_WORKSPACE_REGISTRY_CONTRACT)!.resolve({ id: 'workspace-a' })).toEqual({
        status: 'missing',
      });
    } finally {
      await a.dispose();
      await b.dispose();
    }
  });

  it('awaits registry binding before the session object serves global plugins', () => {
    const source = readFileSync(resolve(import.meta.dirname, '../src/composition/poSessionObject.ts'), 'utf8');
    const binding = source.indexOf('await bindSessionWorkspaceRegistry(');
    expect(binding).toBeGreaterThan(-1);
    expect(binding).toBeLessThan(source.indexOf('await hub.serveScope('));
  });
});
