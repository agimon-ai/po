import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { PoEffectServerPlugin } from '@agimon-ai/po-core/pluginAbi';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform, createNodePlatformLayer } from '@agimon-ai/po-host-node';
import { createScaffoldRegistry, createScaffoldTemplates } from '@agimon-ai/po-scaffold';
import { Effect } from 'effect';
import { expect, it } from 'vitest';

import { serverPlugin } from '../../generated/server';
import { SPREADSHEET_SCAFFOLD_REGISTRY_CONTRACT } from '../../src/schemas/contracts';
import { createSpreadsheetEngine } from '../../src/services/spreadsheetEngine/host';

const input = { boilerplate: 'blank-workbook', variables: { name: 'Quarterly Budget' } };
const signal = new AbortController().signal;

async function mount(plugin: PoEffectServerPlugin) {
  const scope = await PoServerScope.open('host');
  const registry = createScaffoldRegistry();
  try {
    await scope.serve({
      host: {
        scope: 'host',
        context: { scope: 'host', cwd: tmpdir(), onNotice() {} },
        registerApi: () => ({ mounted: true, dispose() {} }),
        registerChannel: () => ({ dispose() {} }),
        registerMethod: () => ({ dispose() {} }),
        mounted: () => [],
        mountedChannels: () => [],
      } as unknown as PoServerHostService,
      platform: createNodePlatform({ homeDirectory: tmpdir() }),
    });
    await scope.bind(SPREADSHEET_SCAFFOLD_REGISTRY_CONTRACT, registry);
    await scope.install([plugin]);
    expect(registry.list()).toHaveLength(1);
    const [entry] = registry.list();
    expect(entry.source.id).toBe('spreadsheets');
    return { source: entry.source, registry, scope };
  } catch (error) {
    await scope.dispose();
    throw error;
  }
}

it('creates a workbook with one sheet and will not overwrite an existing workbook', async () => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), 'po-spreadsheet-template-')));
  const { source, registry, scope } = await mount(serverPlugin);
  const engine = Effect.runSync(Effect.provide(createSpreadsheetEngine(readFile), createNodePlatformLayer()));
  try {
    const templates = createScaffoldTemplates({
      path: createNodePlatform().path,
      fs: createNodePlatform().env(workspace),
      confinedWrite: {
        write: async (root, relativePath, content) => {
          const target = path.join(root, relativePath);
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, content, { flag: 'wx' });
        },
      },
      workspaceRoot: workspace,
      readTemplate: source.readTemplate,
    });
    await expect(templates.plan({ ...input, variables: {}, destination: 'space' }, signal)).rejects.toThrow();
    const preview = await templates.plan({ ...input, destination: 'space' }, signal);
    expect(preview.files).toEqual([{ path: 'quarterly-budget.xlsx', content: expect.any(Uint8Array) }]);
    await templates.create(input, signal);
    const destination = path.join(workspace, 'quarterly-budget.xlsx');
    const bytes = await readFile(destination);
    expect(new Uint8Array(bytes)).toEqual(preview.files[0].content);
    const workbook = await engine.open(bytes);
    const view = JSON.parse(await workbook.call('view', '', 1, 2, 2));
    expect(view.sheets).toEqual([{ name: 'Sheet1', protected: false }]);
    workbook.free();

    await writeFile(destination, 'existing file');
    await expect(templates.create(input, signal)).rejects.toThrow(/already exist/i);
    expect(await readFile(destination, 'utf8')).toBe('existing file');
  } finally {
    await engine.close();
    await scope.dispose();
    await rm(workspace, { recursive: true, force: true });
  }
  expect(registry.list()).toEqual([]);
});

it('serves the same workbook bytes from the packed server entry', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'po-spreadsheet-pack-'));
  const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
  try {
    execFileSync('pnpm', ['pack', '--pack-destination', directory], { cwd: packageRoot });
    const [archive] = await readdir(directory);
    execFileSync('tar', ['-xzf', path.join(directory, archive), '-C', directory]);
    const packed = path.join(directory, 'package');
    await symlink(path.join(packageRoot, 'node_modules'), path.join(packed, 'node_modules'), 'dir');
    const manifest = JSON.parse(await readFile(path.join(packed, 'package.json'), 'utf8'));
    expect(manifest.poServer.scopes).toEqual(['host', 'workspace', 'session']);
    const packedPlugin = (await import(pathToFileURL(path.join(packed, manifest.poServer.dist)).href)).default;
    const built = await mount(serverPlugin);
    try {
      const shipped = await mount(packedPlugin);
      try {
        const bytes = await shipped.source.readTemplate('blank.xlsx');
        expect(bytes).toBeInstanceOf(Uint8Array);
        expect(bytes).toEqual(await built.source.readTemplate('blank.xlsx'));
      } finally {
        await shipped.scope.dispose();
      }
    } finally {
      await built.scope.dispose();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
