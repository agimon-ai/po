import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { ensureProviderPackages, providerPackagesNeedSync } from '../../src/composition/providerPackages';

describe('ensureProviderPackages', () => {
  it("links an installed provider's missing peers to Po's own copies and leaves local paths alone", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-providers-'));
    try {
      const agentDir = path.join(home, 'agent');
      const provider = path.join(agentDir, 'npm', 'node_modules', '@example', 'provider');
      await fs.mkdir(provider, { recursive: true });
      await fs.writeFile(
        path.join(provider, 'package.json'),
        JSON.stringify({
          name: '@example/provider',
          peerDependencies: { typebox: '*', 'po-test-peer-po-does-not-ship': '*' },
        }),
      );

      // Before linking, the read-only probe reports sync needed without writing node_modules.
      await expect(
        providerPackagesNeedSync({
          agentDir,
          cwd: home,
          sources: ['npm:@example/provider', path.join(home, 'local-provider')],
        }),
      ).resolves.toBe(true);
      await expect(fs.access(path.join(provider, 'node_modules'))).rejects.toThrow();

      // Local-only sources alone never force a sync.
      await expect(
        providerPackagesNeedSync({
          agentDir,
          cwd: home,
          sources: [path.join(home, 'local-provider')],
        }),
      ).resolves.toBe(false);

      // Missing npm/git sources require sync.
      await expect(
        providerPackagesNeedSync({
          agentDir,
          cwd: home,
          sources: ['npm:@example/not-installed'],
        }),
      ).resolves.toBe(true);

      const first = await ensureProviderPackages({
        agentDir,
        cwd: home,
        sources: ['npm:@example/provider', path.join(home, 'local-provider')],
      });
      expect(first).toEqual({ installed: [], linked: ['npm:@example/provider: typebox'], failed: [] });
      const linked = JSON.parse(
        await fs.readFile(path.join(provider, 'node_modules', 'typebox', 'package.json'), 'utf8'),
      ) as { name: string };
      expect(linked.name).toBe('typebox');

      // Once linked, the read-only probe reports no sync needed.
      await expect(
        providerPackagesNeedSync({
          agentDir,
          cwd: home,
          sources: ['npm:@example/provider', path.join(home, 'local-provider')],
        }),
      ).resolves.toBe(false);

      // A second pass finds the peer resolvable and links nothing.
      await expect(
        ensureProviderPackages({ agentDir, cwd: home, sources: ['npm:@example/provider'] }),
      ).resolves.toEqual({ installed: [], linked: [], failed: [] });
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});
