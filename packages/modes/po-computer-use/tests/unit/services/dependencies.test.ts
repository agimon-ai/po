import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import { PO_CONFIG_CONTRACT, type IPoConfigService } from '@agimon-ai/po-config';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createComputerUseDependencies } from '../../../src/services/dependencies';

const { join } = createNodePlatform().path;
let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'po-computer-use-deps-')));
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe('createComputerUseDependencies', () => {
  it('honors an enabled override without any host filesystem', async () => {
    const dependencies = createComputerUseDependencies({ enabled: async () => true });
    await expect(dependencies.enabled?.(root)).resolves.toBe(true);
  });

  it('uses only the live session binding and disables on withdrawal', async () => {
    await mkdir(join(root, '.po'));
    await writeFile(join(root, '.po', 'config.yaml'), 'computerUse: {enabled: true}');
    const scope = await PoServerScope.open('session');
    const other = await PoServerScope.open('session');
    try {
      const dependencies = createComputerUseDependencies({}, { scope: scope.service() });
      const isolated = createComputerUseDependencies({}, { scope: other.service() });
      let enabled = false;
      const service = {
        getSnapshot: () => ({ settings: { computerUse: { enabled } } }),
      } as unknown as IPoConfigService;
      await expect(dependencies.enabled?.(root)).resolves.toBe(false);
      const release = await scope.bind(PO_CONFIG_CONTRACT, service);
      await expect(dependencies.enabled?.(root)).resolves.toBe(false);
      enabled = true;
      await expect(dependencies.enabled?.(root)).resolves.toBe(true);
      await expect(isolated.enabled?.(root)).resolves.toBe(false);
      await release();
      await expect(dependencies.enabled?.(root)).resolves.toBe(false);
      await scope.bind(PO_CONFIG_CONTRACT, service);
      await expect(dependencies.enabled?.(root)).resolves.toBe(true);
    } finally {
      await Promise.all([scope.dispose(), other.dispose()]);
    }
  });
});
