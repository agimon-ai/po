import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { scanExtensions } from '../src/services/scan';
import { readServerContracts } from '../src/services/serverContracts';
import { syncManifest, syncMcpManifest } from '../src/services/syncManifest';

const created: string[] = [];

function packageWith(files: Record<string, string>): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-manifest-'));
  created.push(directory);
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(directory, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
  }
  return directory;
}

afterEach(() => {
  for (const directory of created.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('syncManifest', () => {
  it('converges routed channels when no opaque frontend hatch remains', () => {
    const packageDir = packageWith({
      'src/extensions/workspaces/sessions/(frontend)/channel/current-state.ts': 'export default {};\n',
    });
    const manifest = syncManifest({
      packageDir,
      manifest: { poWeb: { channels: ['obsolete'] } },
      graph: scanExtensions({ packageDir }),
      targets: ['web'],
      pluginId: 'demo',
    });

    expect(manifest.poWeb).toMatchObject({ channels: ['current_state'] });
  });

  it('uses the camel-case contract entry for server metadata', () => {
    const packageDir = packageWith({
      'src/exports/apiContracts.ts': 'export {};\n',
      'src/extensions/(backend)/root.server.ts': 'export default {};\n',
    });
    const manifest = syncManifest({
      packageDir,
      manifest: {},
      graph: scanExtensions({ packageDir }),
      targets: ['server'],
      pluginId: 'demo',
    });

    expect(manifest.poServer).toMatchObject({
      contracts: {
        entry: './src/exports/apiContracts.ts',
        dist: './dist/apiContracts.mjs',
      },
    });
  });

  it('preserves only an authored federation allowlist when regenerating server metadata', () => {
    const packageDir = packageWith({ 'src/extensions/(backend)/root.server.ts': 'export default {};' });
    const federation = { operations: { workspace: ['execution.probe', 'execution.read'] } };
    const options = {
      packageDir,
      graph: scanExtensions({ packageDir }),
      pluginId: 'demo',
      targets: ['server'] as const,
    };
    const synced = syncManifest({ ...options, manifest: { poServer: { federation, stale: true } } });
    expect(synced.poServer).toMatchObject({ federation });
    expect(synced.poServer).not.toHaveProperty('stale');
    expect(syncManifest({ ...options, manifest: {} }).poServer).not.toHaveProperty('federation');
    expect(syncManifest({ ...options, manifest: synced, targets: [] })).not.toHaveProperty('poServer');
  });

  it('drops the retired server runtime flag, since Effect is the only runtime', () => {
    const packageDir = packageWith({ 'src/extensions/(backend)/root.server.ts': 'export default {};\n' });
    const manifest = syncManifest({
      packageDir,
      manifest: { poServer: { runtime: 'effect', entry: 'stale' } },
      graph: scanExtensions({ packageDir }),
      targets: ['server'],
      pluginId: 'demo',
    });

    expect(manifest.poServer).toMatchObject({ entry: './generated/server.ts' });
    expect(manifest.poServer).not.toHaveProperty('runtime');
  });
  it('lists the contracts the built plugin provides and injects, and leaves empty levels out', () => {
    const packageDir = packageWith({ 'src/extensions/(backend)/root.server.ts': 'export default {};\n' });
    const sync = (serverContracts: Parameters<typeof syncManifest>[0]['serverContracts']) =>
      syncManifest({
        packageDir,
        manifest: { poServer: { provides: { host: ['stale'] } } },
        graph: scanExtensions({ packageDir }),
        targets: ['server'],
        pluginId: 'demo',
        ...(serverContracts === undefined ? {} : { serverContracts }),
      }).poServer;
    expect(sync({ provides: { host: ['po/runner-runtime'] }, injects: { session: ['po/runner-runtime'] } })).toEqual({
      entry: './generated/server.ts',
      dist: './dist/extensions/server.mjs',
      scopes: ['host', 'workspace', 'session'],
      provides: { host: ['po/runner-runtime'] },
      injects: { session: ['po/runner-runtime'] },
    });
    expect(sync({ provides: {}, injects: {} })).not.toHaveProperty('provides');
    expect(sync(undefined)).not.toHaveProperty('injects');
  });

  it('preserves resource exports that do not map to a built entry', () => {
    const packageDir = packageWith({
      'dist/index.d.mts': 'export {};\n',
    });
    const manifest = syncManifest({
      packageDir,
      manifest: {
        exports: {
          '.': { import: './dist/index.mjs' },
          './themes/po-dark.json': './themes/po-dark.json',
          './skills/workflow-recovery/SKILL.md': './skills/workflow-recovery/SKILL.md',
        },
      },
      graph: scanExtensions({ packageDir }),
      targets: [],
      pluginId: 'demo',
    });

    expect(manifest.exports).toMatchObject({
      './themes/po-dark.json': './themes/po-dark.json',
      './skills/workflow-recovery/SKILL.md': './skills/workflow-recovery/SKILL.md',
    });
  });

  it('strips the retired Pi entry from a manifest built before the terminal host was removed', () => {
    const packageDir = packageWith({
      'src/extensions/(frontend)/template/example.web.tsx': 'export default {};\n',
    });
    const manifest = syncManifest({
      packageDir,
      manifest: {
        pi: { extensions: ['./dist/extensions/pi.mjs'] },
        exports: {
          './extensions/pi': { import: './dist/extensions/pi.mjs' },
          './package.json': './package.json',
        },
      },
      graph: scanExtensions({ packageDir }),
      targets: ['web'],
      pluginId: 'template-example',
    });

    expect(manifest.pi).toBeUndefined();
    expect(manifest.exports).not.toHaveProperty('./extensions/pi');
    expect(manifest.exports).toHaveProperty('./extensions/web');
  });
  it('writes the poNative block and native export from .native files only', () => {
    const packageDir = packageWith({
      'src/extensions/workspaces/sessions/(frontend)/channel/task-graph.native.ts': 'export default {};\n',
      'src/extensions/workspaces/sessions/(frontend)/tool/task.native.tsx': 'export default {};\n',
      'src/extensions/(frontend)/channel/notices.web.ts': 'export default {};\n',
    });
    const manifest = syncManifest({
      packageDir,
      manifest: { exports: { './package.json': './package.json' } },
      graph: scanExtensions({ packageDir }),
      targets: ['web', 'native'],
      pluginId: 'task',
    });

    expect(manifest.poNative).toEqual({
      pluginId: 'task',
      channels: ['task_graph'],
      client: './dist/extensions/native.mjs',
      scopes: ['session'],
    });
    expect(manifest.poWeb).toMatchObject({ channels: ['notices'], scopes: ['host'] });
    expect(manifest.exports).toMatchObject({
      './extensions/native': { import: './dist/extensions/native.mjs' },
      './extensions/web': { import: './dist/extensions/web.mjs' },
    });
  });

  it('removes the poNative block and native export when the native target disappears', () => {
    const packageDir = packageWith({});
    const manifest = syncManifest({
      packageDir,
      manifest: {
        poNative: { pluginId: 'task' },
        exports: { './extensions/native': { import: './dist/extensions/native.mjs' } },
      },
      graph: scanExtensions({ packageDir }),
      targets: [],
      pluginId: 'task',
    });

    expect(manifest.poNative).toBeUndefined();
    expect(manifest.exports).not.toHaveProperty('./extensions/native');
  });

  it('adds or removes only MCP-owned metadata', () => {
    const existing = {
      poServer: { entry: './generated/server.ts' },
      exports: { '.': { import: './dist/index.mjs' } },
    };
    expect(syncMcpManifest(existing, true)).toMatchObject({
      poMcp: { entry: './generated/mcp.ts', dist: './dist/extensions/mcp.mjs', scopes: ['session'] },
      poServer: existing.poServer,
      exports: existing.exports,
    });
    expect(syncMcpManifest({ ...existing, poMcp: {} }, false)).toEqual(existing);
  });
  it('preserves valid poNative.hostApiRange, omits when absent, rejects invalid, and drops when native target disappears', () => {
    const packageDir = packageWith({
      'src/extensions/(frontend)/card.native.tsx': 'export default {};\n',
    });
    const withoutRange = syncManifest({
      packageDir,
      manifest: {},
      graph: scanExtensions({ packageDir }),
      targets: ['native'],
      pluginId: 'demo',
    });
    expect('hostApiRange' in (withoutRange.poNative as Record<string, unknown>)).toBe(false);

    const preserved = syncManifest({
      packageDir,
      manifest: { poNative: { hostApiRange: '>=1.0.0 <2.0.0' } },
      graph: scanExtensions({ packageDir }),
      targets: ['native'],
      pluginId: 'demo',
    });
    expect(preserved.poNative).toMatchObject({ pluginId: 'demo', hostApiRange: '>=1.0.0 <2.0.0' });

    expect(() =>
      syncManifest({
        packageDir,
        manifest: { poNative: { hostApiRange: '>=2.0.0 <1.0.0' } },
        graph: scanExtensions({ packageDir }),
        targets: ['native'],
        pluginId: 'demo',
      }),
    ).toThrow(/hostApiRange/u);

    const removedNative = syncManifest({
      packageDir,
      manifest: preserved,
      graph: scanExtensions({ packageDir }),
      targets: [],
      pluginId: 'demo',
    });
    expect(removedNative.poNative).toBeUndefined();
  });
});

describe('readServerContracts', () => {
  const built = (source: string): string => packageWith({ 'dist/extensions/server.mjs': source });

  it('preserves only the original workflow source publications', async () => {
    const workflow = '@agimon-ai/po-workflow';
    const sources = 'po/workflow-definition-sources';
    const read = (name: string, id: string, table = 'publishes') =>
      readServerContracts(
        built(`
      const tag = { po: { id: '${id}', description: 'Sources.' } };
      const plugin = { name: '${name}', publishes: { workspace: [tag] }, provides: {} };
      plugin.${table}.session = [tag];
      export default plugin;
    `),
        './dist/extensions/server.mjs',
      );
    expect((await read(workflow, sources)).provides).toEqual({ workspace: [sources], session: [sources] });
    await expect(read('other', sources)).rejects.toThrow('shadows');
    await expect(read(workflow, 'other')).rejects.toThrow('shadows');
    await expect(read(workflow, sources, 'provides')).rejects.toThrow('shadows');
  });

  it.each(['provides', 'publishes'])('rejects a public session ID shadowing a workspace ID via %s', async (table) => {
    const packageDir = built(`
      const workspace = { po: { id: 'test/catalog', description: 'Shared.' } };
      const session = { name: 'test/catalog', description: 'Shadow.' };
      const plugin = { provides: { workspace: [workspace] }, publishes: {} };
      plugin.${table}.session = [session];
      export default plugin;
    `);
    await expect(readServerContracts(packageDir, './dist/extensions/server.mjs')).rejects.toThrow(
      'test/catalog shadows a public workspace contract',
    );
  });

  it('reads contract names per level from the built entry, past anything the module prints', async () => {
    const packageDir = built(
      [
        "console.log('loading');",
        'const runtime = { name: "po/runner-runtime", scope: "global", description: "Runs jobs." };',
        'export default { name: "demo", provides: { global: [runtime], session: [] }, injects: { session: [runtime] } };',
      ].join('\n'),
    );
    await expect(readServerContracts(packageDir, './dist/extensions/server.mjs')).resolves.toEqual({
      provides: { global: ['po/runner-runtime'] },
      injects: { session: ['po/runner-runtime'] },
      brain: { version: 1, provides: { global: [{ name: 'po/runner-runtime', description: 'Runs jobs.' }] } },
    });
  });

  it('retains forwarded built contract descriptions exactly', async () => {
    const packageDir = built(
      `import {contract} from './contract.mjs'; export default {name:'demo',provides:{workspace:[contract]},injects:{session:[contract]}};`,
    );
    fs.writeFileSync(
      path.join(packageDir, 'dist/extensions/contract.mjs'),
      `export const contract={name:'forwarded',description:'  Authored description.  '};`,
    );
    const result = await readServerContracts(packageDir, './dist/extensions/server.mjs');
    expect(result.provides).toEqual({ workspace: ['forwarded'] });
    expect(result.injects).toEqual({ session: ['forwarded'] });
    expect(result.brain).toEqual({
      version: 1,
      provides: { workspace: [{ name: 'forwarded', description: '  Authored description.  ' }] },
    });
  });

  it.each(['', '   ', undefined])('rejects blank provides description %s', async (description) => {
    const packageDir = built(
      `export default { name: 'demo', provides: {global: [{name: 'test', description: ${JSON.stringify(description)}}]} };`,
    );
    await expect(readServerContracts(packageDir, './dist/extensions/server.mjs')).rejects.toThrow(
      'demo: provides test (global)',
    );
  });

  it('reads an entry that declares no contracts, and one that keeps a handle open, as empty', async () => {
    const packageDir = built('setInterval(() => undefined, 1000);\nexport default { name: "demo" };\n');
    await expect(readServerContracts(packageDir, './dist/extensions/server.mjs')).resolves.toEqual({
      provides: {},
      injects: {},
      brain: { version: 1, provides: {} },
    });
  });

  it('fails the build when the built entry cannot load', async () => {
    const packageDir = built('throw new Error("broken entry");\n');
    await expect(readServerContracts(packageDir, './dist/extensions/server.mjs')).rejects.toThrow('broken entry');
  });
});
