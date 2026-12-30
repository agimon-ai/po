import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildServerGraph,
  extractHookEventOverride,
  extractStaticImports,
  removeServerGraph,
  SERVER_GRAPH_ARTIFACT,
  writeServerGraph,
} from '../src/services/serverGraph';
import type { ExtensionGraph } from '../src/types/extensionGraph';

const readServerContractsMock = vi.fn();

vi.mock('../src/services/serverContracts', () => ({
  readServerContracts: (...args: unknown[]) => readServerContractsMock(...args),
}));

const { poExtension } = await import('../src/services/tsdownPreset');

const created: string[] = [];
afterEach(() => {
  readServerContractsMock.mockReset();
  for (const directory of created.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function makeTempDir(prefix = 'po-server-graph-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  created.push(dir);
  return dir;
}

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function emptyGraph(entries: ExtensionGraph['entries'] = []): ExtensionGraph {
  return { root: 'src/extensions', entries, notices: [] };
}

describe('extractStaticImports', () => {
  it('extracts static ESM imports and re-exports via rolldown parseAst while ignoring dynamic and non-code occurrences', async () => {
    const source = [
      "import './side-effect.mjs';",
      'import def from "pkg/default";',
      "import * as ns from './ns.mjs';",
      'import {',
      '  from,',
      '  alpha as beta,',
      "} from './named.mjs';",
      "import d, { x } from './mixed.mjs' with { type: 'json' };",
      "export { one, two } from './reexport.mjs';",
      "export * from './star.mjs';",
      "export * as sub from './star-as.mjs';",
      'export const local = \'import "./fake-string.mjs"\';',
      '// import "./fake-line-comment.mjs";',
      '/* import "./fake-block-comment.mjs"; */',
      'const tmpl = `import "./fake-template.mjs" ${foo("import \'./fake-expr.mjs\'")} `;',
      "const re = /import '.\\/fake-regex.mjs'/g;",
      'const meta = import.meta.url;',
      'const prop = obj.import;',
      "async function load() { return import('./dynamic.mjs'); }",
      "export default function main() { const from = './not-import.mjs'; return from; }",
      "import './side-effect.mjs';",
    ].join('\n');

    expect(await extractStaticImports(source, process.cwd())).toEqual([
      './mixed.mjs',
      './named.mjs',
      './ns.mjs',
      './reexport.mjs',
      './side-effect.mjs',
      './star-as.mjs',
      './star.mjs',
      'pkg/default',
    ]);
  });
});

describe('extractHookEventOverride', () => {
  it('extracts explicit literal event overrides from defineHook wrappers', async () => {
    const dir = makeTempDir('po-hook-override-');
    const mapped = path.join(dir, 'sessionStart.server.ts');
    fs.writeFileSync(
      mapped,
      [
        "import { defineHook } from '@agimon-ai/po-core/pluginAbi';",
        "import { Effect } from 'effect';",
        "import teamRoot from '../root.server';",
        'export default defineHook(',
        '  Effect.map(teamRoot.tag, (root) => ({',
        "    name: 'team-restore-subagent-runs',",
        "    event: 'session_ready' as const,",
        '    handle: () => { return { event: "ignored_inner" }; },',
        '  })),',
        ');',
      ].join('\n'),
    );

    const gen = path.join(dir, 'genHook.server.ts');
    fs.writeFileSync(
      gen,
      [
        "import { defineHook as h } from '@agimon-ai/po-core/pluginAbi';",
        "import { Effect } from 'effect';",
        'export default h(Effect.gen(function* () {',
        "  return { event: 'custom_gen_event', handle() {} };",
        '}));',
      ].join('\n'),
    );

    const direct = path.join(dir, 'direct.server.ts');
    fs.writeFileSync(
      direct,
      [
        "import { defineHook } from '@agimon-ai/po-core/pluginAbi';",
        "export default defineHook({ event: 'direct_event', handle() {} });",
      ].join('\n'),
    );

    const withoutOverride = path.join(dir, 'model-select.server.ts');
    fs.writeFileSync(
      withoutOverride,
      [
        "import { defineHook } from '@agimon-ai/po-core/pluginAbi';",
        "import { Effect } from 'effect';",
        'export default defineHook(Effect.map(root.tag, (r) => ({ ...r.hook, name: "reschedule" })));',
      ].join('\n'),
    );

    expect(await extractHookEventOverride(mapped, dir)).toBe('session_ready');
    expect(await extractHookEventOverride(gen, dir)).toBe('custom_gen_event');
    expect(await extractHookEventOverride(direct, dir)).toBe('direct_event');
    fs.writeFileSync(
      direct,
      "import { defineHook, defineRoutedContribution as route } from '@agimon-ai/po-core/pluginAbi'; export default route(defineHook({ event: 'override', handle() {} }), {cardinality:'optional'});",
    );
    expect(await extractHookEventOverride(direct, dir)).toBe('override');
    expect(await extractHookEventOverride(withoutOverride, dir)).toBeUndefined();
  });
});

describe('buildServerGraph and writeServerGraph', () => {
  it('walks only reachable local ESM modules, handles cycles, hashes bytes, and maps scopes with event overrides', async () => {
    const packageDir = makeTempDir();
    const dist = path.join(packageDir, 'dist');
    const hookDir = path.join(packageDir, 'src/extensions/workspaces/sessions/(backend)/hook');
    fs.mkdirSync(path.join(dist, 'extensions'), { recursive: true });
    fs.mkdirSync(path.join(dist, 'chunks'), { recursive: true });
    fs.mkdirSync(hookDir, { recursive: true });

    fs.writeFileSync(
      path.join(hookDir, 'sessionStart.server.ts'),
      [
        "import { defineHook } from '@agimon-ai/po-core/pluginAbi';",
        "import { Effect } from 'effect';",
        "export default defineHook(Effect.map(root.tag, () => ({ event: 'session_ready' as const, handle() {} })));",
      ].join('\n'),
    );

    const entrySource = [
      "import { a } from '../chunks/a.mjs?v=1';",
      "import { Effect } from 'effect';",
      "import data from '../chunks/data.json' with { type: 'json' };",
      "import outside from '../../../outside.mjs';",
      'export { a, Effect, data, outside };',
    ].join('\n');
    const chunkASource = ["import { b } from './b.js';", 'export const a = b;'].join('\n');
    const chunkBSource = ["import { a } from './a.mjs';", 'export const b = () => a;'].join('\n');
    const unusedSource = 'export const unused = true;\n';

    fs.writeFileSync(path.join(dist, 'extensions/server.mjs'), entrySource);
    fs.writeFileSync(path.join(dist, 'chunks/a.mjs'), chunkASource);
    fs.writeFileSync(path.join(dist, 'chunks/b.js'), chunkBSource);
    fs.writeFileSync(path.join(dist, 'chunks/data.json'), '{"ok":true}\n');
    fs.writeFileSync(path.join(dist, 'chunks/unused.mjs'), unusedSource);

    const graph = emptyGraph([
      {
        scope: 'session',
        side: 'backend',
        platform: 'server',
        surface: 'hook',
        name: 'sessionStart',
        file: 'src/extensions/workspaces/sessions/(backend)/hook/sessionStart.server.ts',
        gates: [],
        route: [],
        target: undefined,
        role: 'contribution',
      },
      {
        scope: 'session',
        side: 'backend',
        platform: 'server',
        surface: 'hook',
        name: 'model-select',
        file: 'src/extensions/workspaces/sessions/(backend)/hook/model-select.server.ts',
        gates: [],
        route: [],
        target: undefined,
        role: 'contribution',
      },
      {
        scope: 'session',
        side: 'backend',
        platform: 'mcp',
        surface: 'hook',
        name: 'mcp-only-hook',
        file: 'src/extensions/workspaces/sessions/(backend)/hook/mcp-only-hook.mcp.ts',
        gates: [],
        route: [],
        target: undefined,
        role: 'contribution',
      },
      {
        scope: 'host',
        side: 'backend',
        platform: 'server',
        surface: 'tool',
        name: 'status',
        file: 'src/extensions/(backend)/tool/status.server.ts',
        gates: [],
        route: [],
        target: undefined,
        role: 'contribution',
      },
    ]);

    const options = {
      packageDir,
      packageName: '@agimon-ai/demo',
      entry: './dist/extensions/server.mjs',
      graph,
      serverContracts: {
        provides: { host: ['po/b', 'po/a', 'po/a'] },
        injects: { session: ['po/dep'] },
      },
    };

    const metadata = await buildServerGraph(options);

    expect(metadata).toEqual({
      version: 1,
      packageName: '@agimon-ai/demo',
      entry: 'dist/extensions/server.mjs',
      modules: {
        'dist/chunks/a.mjs': {
          sha256: sha256(chunkASource),
          imports: ['./b.js'],
        },
        'dist/chunks/b.js': {
          sha256: sha256(chunkBSource),
          imports: ['./a.mjs'],
        },
        'dist/extensions/server.mjs': {
          sha256: sha256(entrySource),
          imports: ['../../../outside.mjs', '../chunks/a.mjs?v=1', '../chunks/data.json', 'effect'],
        },
      },
      scopes: {
        host: {
          provides: ['po/a', 'po/b'],
          injects: [],
          follows: [],
          hooks: [],
        },
        session: {
          provides: [],
          injects: ['po/dep'],
          follows: [],
          hooks: ['model_select', 'session_ready'],
        },
      },
    });

    await writeServerGraph(options);

    const artifactPath = path.join(packageDir, SERVER_GRAPH_ARTIFACT);
    expect(JSON.parse(fs.readFileSync(artifactPath, 'utf8'))).toEqual(metadata);
    const distEntries = fs.readdirSync(dist);
    expect(distEntries.filter((name) => name.endsWith('.tmp'))).toEqual([]);

    removeServerGraph(packageDir);
    expect(fs.existsSync(artifactPath)).toBe(false);
  });
});

describe('poExtension build:done integration', () => {
  it('reuses serverContracts once, writes graph before provenance, preserves it on failed sync and mcp-only builds', async () => {
    const packageDir = makeTempDir('po-tsdown-graph-');
    fs.mkdirSync(path.join(packageDir, 'src/extensions/(backend)/hook'), { recursive: true });
    fs.writeFileSync(
      path.join(packageDir, 'package.json'),
      JSON.stringify({ name: 'demo-graph', type: 'module', files: ['dist'] }),
    );
    fs.writeFileSync(
      path.join(packageDir, 'src/extensions/(backend)/hook/session-start.server.ts'),
      'export default {};\n',
    );

    readServerContractsMock.mockResolvedValue({
      provides: { host: ['po/service', 'po/published'] },
      injects: { host: ['po/dep'] },
    });

    const configs = [poExtension({ packageDir })].flat();
    const serverSource = 'export const plugin = true;\n';
    for (const config of configs) {
      const stageDir = path.join(packageDir, config.outDir ?? 'dist', 'extensions');
      fs.mkdirSync(stageDir, { recursive: true });
      fs.writeFileSync(path.join(stageDir, 'server.mjs'), serverSource);
      await config.hooks?.['build:done']();
    }

    expect(readServerContractsMock).toHaveBeenCalledTimes(1);

    const graphPath = path.join(packageDir, SERVER_GRAPH_ARTIFACT);
    const graph = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
    expect(graph).toEqual({
      version: 1,
      packageName: 'demo-graph',
      entry: 'dist/extensions/server.mjs',
      modules: {
        'dist/extensions/server.mjs': {
          sha256: sha256(serverSource),
          imports: [],
        },
      },
      scopes: {
        host: {
          provides: ['po/published', 'po/service'],
          injects: ['po/dep'],
          follows: [],
          hooks: ['session_start'],
        },
      },
    });

    const identity = JSON.parse(fs.readFileSync(path.join(packageDir, 'dist/po-runtime-identity.json'), 'utf8')) as {
      outputFiles: string[];
    };
    expect(identity.outputFiles).toContain('dist/po-server-graph.json');

    // If a subsequent server build fails during contract introspection, prune must keep the old graph intact.
    readServerContractsMock.mockRejectedValueOnce(new Error('introspection failed'));
    const failingConfigs = [poExtension({ packageDir })].flat();
    let caught: unknown;
    for (const config of failingConfigs) {
      const stageDir = path.join(packageDir, config.outDir ?? 'dist', 'extensions');
      fs.mkdirSync(stageDir, { recursive: true });
      fs.writeFileSync(path.join(stageDir, 'server.mjs'), 'export const plugin = "next";\n');
      try {
        await config.hooks?.['build:done']();
      } catch (error) {
        caught = error;
      }
    }
    expect(caught).toBeInstanceOf(Error);
    expect(fs.readFileSync(path.join(packageDir, 'dist/extensions/server.mjs'), 'utf8')).toBe(serverSource);
    expect(fs.existsSync(graphPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(graphPath, 'utf8'))).toEqual(graph);

    // MCP-only build must preserve the normal build's server graph artifact.
    const mcpConfigs = [poExtension({ packageDir, target: 'mcp' })].flat();
    for (const config of mcpConfigs) {
      await config.hooks?.['build:done']();
    }
    expect(fs.existsSync(graphPath)).toBe(true);

    // Dropping the server target removes stale dist/po-server-graph.json before provenance.
    fs.rmSync(path.join(packageDir, 'src/extensions/(backend)/hook/session-start.server.ts'));
    fs.mkdirSync(path.join(packageDir, 'src/exports'), { recursive: true });
    fs.writeFileSync(path.join(packageDir, 'src/exports/index.ts'), 'export {};\n');
    const rebuiltConfigs = [poExtension({ packageDir })].flat();
    for (const config of rebuiltConfigs) {
      const stageDir = path.join(packageDir, config.outDir ?? 'dist');
      fs.mkdirSync(stageDir, { recursive: true });
      fs.writeFileSync(path.join(stageDir, 'index.mjs'), 'export {};\n');
      await config.hooks?.['build:done']();
    }
    expect(fs.existsSync(graphPath)).toBe(false);
    const updatedIdentity = JSON.parse(
      fs.readFileSync(path.join(packageDir, 'dist/po-runtime-identity.json'), 'utf8'),
    ) as { outputFiles: string[] };
    expect(updatedIdentity.outputFiles).not.toContain('dist/po-server-graph.json');
  });
});
