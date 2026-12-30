import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { webPluginRuntimeFacadePlugin } from '@agimon-ai/po-cli/webBuilder';
import { build, parseAst } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';

const hostRoot = fileURLToPath(new URL('../..', import.meta.url));
let cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** Builds one entry module against the shared-module facades and returns the output directory. */
async function buildEntry(source: string): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-web-facade-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entry = path.join(dir, 'entry.js');
  fs.writeFileSync(entry, source);
  await build({
    configFile: false,
    envDir: false,
    logLevel: 'silent',
    plugins: [webPluginRuntimeFacadePlugin(hostRoot)],
    build: {
      outDir: path.join(dir, 'out'),
      emptyOutDir: true,
      minify: false,
      modulePreload: false,
      rollupOptions: {
        input: { entry },
        preserveEntrySignatures: 'strict',
        output: { format: 'es', entryFileNames: '[name].js' },
      },
    },
  });
  return path.join(dir, 'out');
}

/** The names a module file exports, read statically. */
function exportNames(file: string): string[] {
  const names: string[] = [];
  for (const node of parseAst(fs.readFileSync(file, 'utf8')).body) {
    if (node.type !== 'ExportNamedDeclaration') continue;
    for (const specifier of node.specifiers)
      names.push(specifier.exported.type === 'Identifier' ? specifier.exported.name : String(specifier.exported.value));
  }
  return names.sort();
}

describe('the shared-module facades', () => {
  it('re-export exactly the names of the po-web-dashboard dist entry', { timeout: 60_000 }, async () => {
    const out = await buildEntry("export * from '@agimon-ai/po-web-dashboard';\n");
    const dashboardEntry = fileURLToPath(import.meta.resolve('@agimon-ai/po-web-dashboard'));
    const facadeNames = exportNames(path.join(out, 'entry.js'));
    expect(facadeNames.length).toBeGreaterThan(0);
    expect(facadeNames).toEqual(
      Object.keys(await import(dashboardEntry))
        .filter((name) => name !== 'default')
        .sort(),
    );
    expect(fs.readFileSync(path.join(out, 'entry.js'), 'utf8')).toContain('globalThis.PoWebPluginRuntime.dashboard');
  });

  it('fails the build when a plugin imports a name the facade lacks', { timeout: 60_000 }, async () => {
    await expect(
      buildEntry(
        "import { notADashboardExport } from '@agimon-ai/po-web-dashboard';\nconsole.log(notADashboardExport);\n",
      ),
    ).rejects.toThrow(/notADashboardExport/);
  });
});
