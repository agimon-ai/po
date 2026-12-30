import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

const packageDirectory = path.resolve(import.meta.dirname, '../..');
const run = promisify(execFile);

/**
 * Durable storage, the coding-agent harness, native SQLite, subprocesses, and owner packages (not the split-out
 * leaves). po-agent is the harness, but its portable utility subpaths never load it.
 */
const PROVIDER =
  /^(?:@earendil-works\/(?:pi-durable|pi-coding-agent)|node:sqlite|node:child_process|@agimon-ai\/po-agent(?!\/(?:images|modelFallback|sessionFiles|sessionFormat|tokenCount|tokenEstimate)$).*|@agimon-ai\/po-logsink(?!\/telemetry\/core$).*|@agimon-ai\/po-mesh(?!\/federation$).*|@agimon-ai\/po-(?!(?:agent|contract|core|di|logsink|mesh|provider|transport|persist|web-security)(?:$|\/)).+)$/u;

/** Entries that cannot load in a bare process: JSON locales. */
const NOT_IMPORTABLE = new Set(['./locales/vi.json', './locales/zh-CN.json']);

// ponytail: shrink-only ratchet from the Phase 0 baseline. Provider entries (server, storage, platform)
// stay; contract leaves such as packageApi and runtimeContextApi leave this list as Phases 2 and 3 split them.
const ACTIVATES_PROVIDER = new Set([
  './chatgptAuth',
  // Replaces the retired ./remoteChildSession leaf (same coding-agent runtime); leaves with the Phase 3 seam.
  './childRuntime',
  './extensionRunnerHost',
  './headless',
  './headlessHub',
  './headlessProtocol',
  './headlessSessionManager',
  './history',
  './images',
  './modelGateway',
  './packageApiServer',
  './platform',
  './runtimeExtensionRunnerHost',
  './server',
  './serverPlugin',
  './testing',
]);

/** Imports one entry in a fresh Node process and returns every bare specifier it resolved. */
async function bareImports(entry: string): Promise<string[]> {
  const specifier = `@agimon-ai/po-core${entry.slice(1)}`;
  const probe = `
    import { registerHooks } from 'node:module';
    const seen = new Set();
    registerHooks({ resolve(s, c, next) {
      if (!/^(?:\\.|\\/|file:)/u.test(s)) seen.add(s.startsWith('node:') || s.startsWith('@agimon-ai/po-agent/') || s.startsWith('@agimon-ai/po-logsink/') || s.startsWith('@agimon-ai/po-mesh/') ? s : s.split('/').slice(0, s.startsWith('@') ? 2 : 1).join('/'));
      return next(s, c);
    } });
    await import(${JSON.stringify(specifier)});
    console.log(JSON.stringify([...seen]));`;
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', probe], { cwd: packageDirectory });
  return JSON.parse(stdout.trim().split('\n').at(-1) ?? '[]') as string[];
}

describe('po-core leaf imports', () => {
  it('activates no provider from a contract leaf in a fresh process', { timeout: 300_000 }, async () => {
    const manifest = JSON.parse(await readFile(path.join(packageDirectory, 'package.json'), 'utf8')) as {
      exports: Record<string, unknown>;
    };
    const entries = Object.keys(manifest.exports).filter(
      (entry) => entry !== './package.json' && !NOT_IMPORTABLE.has(entry),
    );
    const violations: string[] = [];
    const IMPORT_BATCH_SIZE = 8;
    for (let index = 0; index < entries.length; index += IMPORT_BATCH_SIZE) {
      await Promise.all(
        entries.slice(index, index + IMPORT_BATCH_SIZE).map(async (entry) => {
          const providers = (await bareImports(entry)).filter((name) => PROVIDER.test(name));
          if (providers.length > 0 && !ACTIVATES_PROVIDER.has(entry))
            violations.push(`${entry}: ${providers.join(', ')}`);
          if (providers.length === 0 && ACTIVATES_PROVIDER.has(entry))
            violations.push(`${entry}: now clean, remove it`);
        }),
      );
    }
    expect(violations.sort()).toEqual([]);
  });
});
