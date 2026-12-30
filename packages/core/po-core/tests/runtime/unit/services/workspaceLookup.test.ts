import { describe, expect, it } from 'vitest';

import {
  PO_WORKSPACE_REGISTRY_CONTRACT,
  type PoWorkspaceInfo,
  type PoWorkspaceSelector,
} from '../../../../src/schemas/workspaceRegistry';
import { PoServerScope } from '../../../../src/server/serverScope';
import { createPoWorkspaceRegistry } from '../../../../src/services/workspaceLookup';

const products: PoWorkspaceInfo[] = [
  { id: 'a', name: 'Product', root: '/repo', alias: 'af', metadata: { project: { id: 'agiflow' } } },
  { id: 'b', name: 'Product', root: '/repo', alias: 'ub', metadata: { project: { id: 'unsendbox' } } },
];

describe('workspace lookup service', () => {
  it('resolves ids and aliases, and reports shared paths and names as ambiguous', async () => {
    const registry = createPoWorkspaceRegistry(() => products);
    expect(await registry.resolve({ id: 'a' })).toEqual({ status: 'found', workspace: products[0] });
    expect(await registry.resolve({ alias: 'ub' })).toEqual({ status: 'found', workspace: products[1] });
    for (const selector of [{ path: '/repo' }, { name: 'Product' }]) {
      expect(await registry.resolve(selector)).toEqual({ status: 'ambiguous', candidates: products });
    }
    expect(await registry.resolve({ id: 'missing' })).toEqual({ status: 'missing' });
  });

  it('returns detached records and follows the host inventory after removal', async () => {
    let records = structuredClone(products);
    const registry = createPoWorkspaceRegistry(() => records);
    const snapshot = await registry.list();
    (snapshot[0]!.metadata.project as { id: string }).id = 'changed';
    snapshot[0]!.alias = 'changed';
    expect(await registry.resolve({ alias: 'af' })).toEqual({ status: 'found', workspace: products[0] });
    records = records.slice(1);
    expect(await registry.resolve({ id: 'a' })).toEqual({ status: 'missing' });
  });

  it('rejects invalid selectors at the runtime boundary', async () => {
    const registry = createPoWorkspaceRegistry(() => products);
    for (const selector of [null, [], {}, { id: '' }, { id: 'a', path: '/repo' }, { other: 'a' }, { id: 1 }]) {
      await expect(registry.resolve(selector as PoWorkspaceSelector)).rejects.toThrow('Workspace lookup requires');
    }
  });

  it('binds before plugins and shares the read-only inventory with workspace and session scopes', async () => {
    const global = await PoServerScope.open('host');
    try {
      expect(global.resolve(PO_WORKSPACE_REGISTRY_CONTRACT)).toBeUndefined();
      const registry = createPoWorkspaceRegistry(() => products);
      await global.bind(PO_WORKSPACE_REGISTRY_CONTRACT, registry);
      const workspace = await PoServerScope.open('workspace', global);
      const session = await PoServerScope.open('session', workspace);
      for (const scope of [global, workspace, session]) {
        expect(scope.resolve(PO_WORKSPACE_REGISTRY_CONTRACT)).toBe(registry);
        expect(await scope.resolve(PO_WORKSPACE_REGISTRY_CONTRACT)!.resolve({ id: 'b' })).toEqual({
          status: 'found',
          workspace: products[1],
        });
      }
      await expect(workspace.bind(PO_WORKSPACE_REGISTRY_CONTRACT, registry)).rejects.toThrow(/host scope/u);
    } finally {
      await global.dispose();
    }
  });
});
