import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { packageApiManifest } from '../../src/rules/packageApi.js';

describe('Po package API rules', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-package-api-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(relativePath: string, source: string): string {
    const filePath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, source, 'utf8');
    return filePath;
  }

  function writeManifest(manifest: Record<string, unknown>): string {
    return write('package.json', JSON.stringify(manifest));
  }

  describe('package-api-manifest', () => {
    it('says nothing about a package that declares no legacy API', () => {
      const manifest = writeManifest({ name: 'demo', files: ['dist'] });
      expect(packageApiManifest.check?.(manifest, root)).toBeNull();
    });

    it('rejects retired Po Pi metadata and public helper exports, not third-party SDK manifests', () => {
      for (const exports of [
        { './extensions/pi': './dist/extensions/pi.mjs' },
        { './piExtension': './dist/piExtension.mjs' },
        { './runtimePiExtension': './dist/runtimePiExtension.mjs' },
      ]) {
        const manifest = writeManifest({ name: '@agimon-ai/po-example', exports });
        expect(packageApiManifest.check?.(manifest, root)).toContain('Pi export');
      }
      const own = writeManifest({ name: '@agimon-ai/po-example', pi: { extensions: [] } });
      expect(packageApiManifest.check?.(own, root)).toContain('Pi entries are retired');
      const thirdParty = writeManifest({
        name: '@third-party/provider',
        pi: { extensions: ['./dist/pi.mjs'] },
        exports: { './extensions/pi': './dist/pi.mjs' },
      });
      expect(packageApiManifest.check?.(thirdParty, root)).toBeNull();
    });

    it('rejects the legacy poApi declaration', () => {
      const manifest = writeManifest({ name: 'demo', poApi: { basePath: 'runner', session: {} } });
      expect(packageApiManifest.check?.(manifest, root)).toMatch(
        /Remove the legacy poApi manifest declaration.*PoServerPlugin/,
      );
    });

    it('allows the native poServer declaration when its canonical source and export are present', () => {
      write('src/extensions/server.ts', 'export default defineEffectServerPlugin({ name: "demo", session: {} });');
      const manifest = writeManifest({
        name: 'demo',
        exports: {
          './extensions/server': {
            types: './dist/extensions/server.d.mts',
            import: './dist/extensions/server.mjs',
            require: './dist/extensions/server.cjs',
          },
        },
        poServer: {
          entry: './src/extensions/server.ts',
          dist: './dist/extensions/server.mjs',
          scopes: ['host', 'workspace', 'session'],
        },
      });
      expect(packageApiManifest.check?.(manifest, root)).toBeNull();
    });

    it('rejects the retired global scope and names its replacement', () => {
      write('src/extensions/server.ts', 'export default defineEffectServerPlugin({ name: "demo", session: {} });');
      const manifest = writeManifest({
        name: 'demo',
        poServer: {
          entry: './src/extensions/server.ts',
          dist: './dist/extensions/server.mjs',
          scopes: ['global', 'session'],
        },
      });
      expect(packageApiManifest.check?.(manifest, root)).toContain("scope 'global' was renamed to 'host'");
    });

    it('validates a missing generated server facade only when authored sources produce it', () => {
      write('src/extensions/(backend)/tool/hello.server.ts', 'export default {};');
      const manifest = writeManifest({
        name: '@agimon-ai/po-demo',
        exports: {
          './extensions/server': {
            types: './dist/extensions/server.d.mts',
            import: './dist/extensions/server.mjs',
            require: './dist/extensions/server.cjs',
          },
        },
        poServer: { entry: './generated/server.ts', dist: './dist/extensions/server.mjs', scopes: ['session'] },
      });
      expect(packageApiManifest.check?.(manifest, root)).toBeNull();
      expect(fs.existsSync(path.join(root, 'generated'))).toBe(false);
      fs.rmSync(path.join(root, 'src'), { recursive: true });
      expect(packageApiManifest.check?.(manifest, root)).toContain('has no source file');
    });

    it('accepts a direct server extension entry', () => {
      write('src/extensions/server.ts', 'export const serverPlugin = {}; export default serverPlugin;');
      const manifest = writeManifest({
        name: 'demo',
        exports: {
          './extensions/server': {
            types: './dist/extensions/server.d.mts',
            import: './dist/extensions/server.mjs',
            require: './dist/extensions/server.cjs',
          },
        },
        poServer: {
          entry: './src/extensions/server.ts',
          dist: './dist/extensions/server.mjs',
          scopes: ['session'],
        },
      });
      expect(packageApiManifest.check?.(manifest, root)).toBeNull();
    });

    it('requires a server declaration for a server implementation', () => {
      write('src/adapters/server/runnerApi.ts', 'export const api = {};');
      const manifest = writeManifest({ name: 'demo' });

      expect(packageApiManifest.check?.(manifest, root)).toContain(
        'server composition implementation requires package.json poServer',
      );

      write('src/extensions/server.ts', 'export default defineEffectServerPlugin({ name: "demo", session: {} });');
      const completeManifest = writeManifest({
        name: 'demo',
        exports: {
          './extensions/server': {
            types: './dist/extensions/server.d.mts',
            import: './dist/extensions/server.mjs',
            require: './dist/extensions/server.cjs',
          },
        },
        poServer: {
          entry: './src/extensions/server.ts',
          dist: './dist/extensions/server.mjs',
          scopes: ['session'],
        },
      });
      expect(packageApiManifest.check?.(completeManifest, root)).toBeNull();
    });

    it('requires a server declaration when a server implementation is present', () => {
      write('src/adapters/server/facet.ts', 'export const serverPlugin = {};');
      const manifest = writeManifest({ name: 'demo' });

      expect(packageApiManifest.check?.(manifest, root)).toContain(
        'server composition implementation requires package.json poServer',
      );
    });

    it('rejects the legacy headless server category while allowing a TUI-only package', () => {
      write(
        'src/exports/extensions/headless.ts',
        'export { headlessFacet as default } from "../../adapters/headless/facet.ts";',
      );
      const manifest = writeManifest({
        name: 'headless-demo',
        exports: {
          './extensions/headless': {
            types: './dist/extensions/headless.d.mts',
            import: './dist/extensions/headless.mjs',
            require: './dist/extensions/headless.cjs',
          },
        },
        poServer: {
          entry: './src/exports/extensions/headless.ts',
          dist: './dist/extensions/headless.mjs',
          scopes: ['session'],
        },
      });
      const violation = packageApiManifest.check?.(manifest, root) ?? '';
      expect(violation).toContain('poServer.entry must be one of ./src/extensions/server.ts or ./generated/server.ts');
      expect(violation).toContain('Remove legacy package export ./extensions/headless');

      fs.rmSync(path.join(root, 'src'), { recursive: true, force: true });
      const tuiManifest = writeManifest({ name: 'tui-only-demo' });
      write('src/tui/status.ts', 'export const status = true;');
      expect(packageApiManifest.check?.(tuiManifest, root)).toBeNull();
    });

    it('rejects web-owned hub runtime, legacy loader exports, and executable surface entries', () => {
      write('src/extensions/pi.ts', 'export default function extension(): void {}');
      write('src/exports/webClient.ts', 'export const webPlugin = {};');
      const manifest = writeManifest({
        name: 'legacy-demo',
        files: ['src/web', 'src/exports/webClient.ts'],
        exports: {
          './extensions/pi': './dist/extensions/pi.mjs',
          './package-api-loader': './dist/packageApiLoader.mjs',
          './session-api': './dist/sessionApi.mjs',
          './sessionApi': './dist/sessionApi.mjs',
          './hub-api': './dist/hubApi.mjs',
          './api/git': './dist/hubApi.mjs',
        },
        pi: { extensions: ['./dist/extensions/pi.mjs'] },
        poWeb: {
          pluginId: 'legacy-demo',
          client: './src/exports/webClient.ts',
          hub: { entry: './src/exports/webHub.ts', dist: './dist/webHub.mjs' },
        },
      });

      const violation = packageApiManifest.check?.(manifest, root) ?? '';
      expect(violation).toContain('Remove poWeb.hub');
      expect(violation).toContain('Remove legacy package export ./package-api-loader');
      expect(violation).toContain('Remove legacy package export ./session-api');
      expect(violation).toContain('Remove legacy package export ./sessionApi');
      expect(violation).toContain('Remove legacy package export ./hub-api');
      expect(violation).toContain('Remove legacy package export ./api/git');
      expect(violation).toContain('Canonical surface entry ./src/exports/webClient.ts');
    });

    it('requires a default server export and accepts an explicit alias of the named plugin', () => {
      const source = write(
        'src/extensions/server.ts',
        'export const serverPlugin = defineEffectServerPlugin({ name: "demo" });',
      );
      const manifest = writeManifest({
        name: 'demo',
        poServer: {
          entry: './src/extensions/server.ts',
          dist: './dist/extensions/server.mjs',
          scopes: ['session'],
        },
        exports: {
          './extensions/server': {
            types: './dist/extensions/server.d.mts',
            import: './dist/extensions/server.mjs',
            require: './dist/extensions/server.cjs',
          },
        },
      });
      expect(packageApiManifest.check?.(manifest, root)).toContain(
        'must export its defineEffectServerPlugin value as default',
      );
      fs.appendFileSync(source, '\nexport { serverPlugin as default };');
      expect(packageApiManifest.check?.(manifest, root)).toBeNull();
    });

    it('rejects the removed nested server source even when that file exists', () => {
      write('src/exports/extensions/server.ts', 'export default {};');
      const manifest = writeManifest({
        name: 'demo',
        poServer: {
          entry: './src/exports/extensions/server.ts',
          dist: './dist/extensions/server.mjs',
          scopes: ['session'],
        },
        exports: { './extensions/server': './dist/extensions/server.mjs' },
      });
      expect(packageApiManifest.check?.(manifest, root)).toContain(
        'poServer.entry must be one of ./src/extensions/server.ts or ./generated/server.ts',
      );
    });

    it('requires a matching published export and rejects noncanonical server paths', () => {
      write('src/extensions/server.ts', 'export default defineEffectServerPlugin({ name: "demo", session: {} });');
      const missingExport = writeManifest({
        name: 'demo',
        poServer: {
          entry: './src/extensions/server.ts',
          dist: './dist/extensions/server.mjs',
          scopes: ['session'],
        },
      });
      expect(packageApiManifest.check?.(missingExport, root)).toContain(
        'package.json exports must publish ./extensions/server',
      );

      fs.writeFileSync(
        missingExport,
        JSON.stringify({
          name: 'demo',
          poServer: {
            entry: './src/extensions/server.ts',
            dist: './dist/extensions/server.mjs',
            scopes: ['session'],
          },
        }),
      );
      expect(packageApiManifest.check?.(missingExport, root)).toContain('package.json exports must publish');
    });
  });

  it('only looks at a package.json', () => {
    const source = write('src/controllers/runnerApi.ts', 'export const api = {} as unknown;\n');
    writeManifest({ name: 'demo', poApi: {} });
    expect(packageApiManifest.check?.(source, root)).toBeNull();
  });
});
