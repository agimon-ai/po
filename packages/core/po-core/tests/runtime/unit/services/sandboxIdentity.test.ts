import { describe, expect, it } from 'vitest';

import { PO_SANDBOX_IDENTITY_CONTRACT, PO_SANDBOX_IDENTITY_SERVICE } from '../../../../src/exports/sandboxIdentity';
import { PoServerScope } from '../../../../src/server/serverScope';

describe('sandbox identity contract', () => {
  it('is a global contract named po/sandbox-identity', () => {
    expect(PO_SANDBOX_IDENTITY_SERVICE).toBe('po/sandbox-identity');
    expect(PO_SANDBOX_IDENTITY_CONTRACT).toMatchObject({ name: 'po/sandbox-identity', scope: 'host' });
  });

  it('reads nothing where no identity is bound, which is how a host server looks', async () => {
    const global = await PoServerScope.open('host');
    try {
      expect(global.resolve(PO_SANDBOX_IDENTITY_CONTRACT)).toBeUndefined();
    } finally {
      await global.dispose();
    }
  });

  it('reads the identity bound on the global scope from every scope below it', async () => {
    const global = await PoServerScope.open('host');
    const workspace = await PoServerScope.open('workspace', global);
    try {
      const identity = { contained: true, workspaceId: 'w1' };
      await global.bind(PO_SANDBOX_IDENTITY_CONTRACT, identity);
      const session = await PoServerScope.open('session', workspace);

      expect(global.resolve(PO_SANDBOX_IDENTITY_CONTRACT)).toBe(identity);
      expect(workspace.resolve(PO_SANDBOX_IDENTITY_CONTRACT)).toBe(identity);
      expect(session.resolve(PO_SANDBOX_IDENTITY_CONTRACT)).toBe(identity);
      await expect(workspace.bind(PO_SANDBOX_IDENTITY_CONTRACT, identity)).rejects.toThrow(/host scope/u);
    } finally {
      await global.dispose();
    }
  });
});
