import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  consumerPackageEntries,
  consumerPackageEntry,
  localEntries,
  optionalPackageEntries,
  optionalPackageEntry,
  packageEntries,
  packageEntry,
  piCliPath,
  splitPackageSpecifier,
} from '@agimon-ai/po-host-node/moduleResolution';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { ownEntry } from '../../src/builders/cli/entryResolution';
import { findRepositoryRoot, isRepositoryRoot, resolveWorkspaceRoot } from '../../src/exports/repository';
import { installPoFixturePackages } from '../support/installPoFixturePackages.js';

/** The meta-package root, whose manifest declares the local Po closure. */
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

function writeExtensionPackage(packageRoot: string, name: string, extensionEntries: string[]): void {
  fs.mkdirSync(path.join(packageRoot, 'dist', 'extensions'), { recursive: true });
  fs.writeFileSync(path.join(packageRoot, 'dist', 'index.mjs'), 'export const library = true;\n');
  for (const entry of ['first.mjs', 'second.mjs', 'skip.mjs']) {
    fs.writeFileSync(path.join(packageRoot, 'dist', 'extensions', entry), 'export default () => {};\n');
  }
  fs.writeFileSync(
    path.join(packageRoot, 'package.json'),
    JSON.stringify({
      name,
      type: 'module',
      exports: { '.': './dist/index.mjs' },
      pi: { extensions: extensionEntries },
    }),
  );
}

/** Install a realistic third-party published package with conditional exports and Pi metadata. */
function writeConsumerPiPackage(
  consumerRoot: string,
  name = '@fixture/consumer-extension',
): { name: string; packageRoot: string; piEntry: string; origin: string } {
  const packageRoot = path.join(consumerRoot, 'node_modules', ...name.split('/'));
  const piEntry = path.join(packageRoot, 'dist', 'extensions', 'pi.mjs');
  fs.mkdirSync(path.join(packageRoot, 'dist', 'extensions'), { recursive: true });
  fs.writeFileSync(path.join(packageRoot, 'dist', 'index.mjs'), 'export const library = true;\n');
  fs.writeFileSync(path.join(packageRoot, 'dist', 'index.cjs'), 'exports.library = true;\n');
  fs.writeFileSync(piEntry, 'export default () => {};\n');
  fs.writeFileSync(path.join(packageRoot, 'dist', 'extensions', 'pi.cjs'), 'module.exports = () => {};\n');
  fs.writeFileSync(
    path.join(packageRoot, 'package.json'),
    JSON.stringify({
      name,
      version: '1.0.0',
      type: 'module',
      exports: {
        '.': {
          import: './dist/index.mjs',
          require: './dist/index.cjs',
        },
        './extensions/pi': {
          import: './dist/extensions/pi.mjs',
          require: './dist/extensions/pi.cjs',
        },
      },
      pi: { extensions: ['./dist/extensions/pi.mjs'] },
    }),
  );
  fs.writeFileSync(
    path.join(consumerRoot, 'package.json'),
    JSON.stringify({
      name: 'consumer-fixture',
      private: true,
      dependencies: { [name]: '1.0.0' },
    }),
  );
  return {
    name,
    packageRoot,
    piEntry: fs.realpathSync(piEntry),
    origin: pathToFileURL(path.join(consumerRoot, 'fixture.mjs')).href,
  };
}

describe('harness utilities', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-utils-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  describe('findRepositoryRoot', () => {
    function markPoRepository(directory: string): void {
      fs.mkdirSync(path.join(directory, '.po'), { recursive: true });
    }

    function markPiRepository(directory: string): void {
      fs.mkdirSync(path.join(directory, '.pi'), { recursive: true });
      fs.writeFileSync(path.join(directory, '.pi', 'settings.json'), '{}');
    }

    function markGitRepository(directory: string): void {
      fs.mkdirSync(path.join(directory, '.git'), { recursive: true });
    }

    it("does not stop at the home directory whose .po folder is Po's home", async () => {
      const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-home-root-')));
      const admittedHome = vi.spyOn(cliHost, 'homeDirectory', 'get').mockReturnValue(home);
      vi.stubEnv('PO_HOME', '');
      try {
        markPoRepository(home);
        const nested = path.join(home, 'notes', 'deep');
        fs.mkdirSync(nested, { recursive: true });
        expect(await isRepositoryRoot(home)).toBe(false);
        await expect(findRepositoryRoot(nested)).rejects.toThrow('Could not find repository root');
      } finally {
        admittedHome.mockRestore();
        vi.unstubAllEnvs();
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    it('walks up from a nested directory to the marked root', async () => {
      markPoRepository(root);
      const nested = path.join(root, 'packages', 'cli', 'po', 'src');
      fs.mkdirSync(nested, { recursive: true });

      expect(await findRepositoryRoot(nested)).toBe(path.resolve(root));
    });

    it('returns the start directory when it is itself the root', async () => {
      markPoRepository(root);

      expect(await findRepositoryRoot(root)).toBe(path.resolve(root));
    });

    it('accepts a consumer repository with no Nx, pnpm workspace, or plugins profile', async () => {
      // A consumer installs the meta-package and configures Po. It owes the
      // harness nothing else, so `.po` alone has to be enough to launch.
      markPoRepository(root);

      expect(fs.existsSync(path.join(root, 'pnpm-workspace.yaml'))).toBe(false);
      expect(fs.existsSync(path.join(root, 'plugins', 'profiles.json'))).toBe(false);
      expect(await isRepositoryRoot(root)).toBe(true);
      expect(await findRepositoryRoot(root)).toBe(path.resolve(root));
    });

    it('accepts a configured Pi project as a trusted marker', async () => {
      markPiRepository(root);

      expect(await isRepositoryRoot(root)).toBe(true);
      expect(await findRepositoryRoot(root)).toBe(path.resolve(root));
    });

    it('accepts a Git checkout before it has repository-local configuration', async () => {
      markGitRepository(root);
      const nested = path.join(root, 'packages', 'consumer');
      fs.mkdirSync(nested, { recursive: true });

      expect(fs.existsSync(path.join(root, '.po'))).toBe(false);
      expect(fs.existsSync(path.join(root, '.pi', 'settings.json'))).toBe(false);
      expect(await isRepositoryRoot(root)).toBe(true);
      expect(await findRepositoryRoot(nested)).toBe(path.resolve(root));
    });

    it('accepts a Git worktree pointer file as a repository marker', async () => {
      fs.writeFileSync(path.join(root, '.git'), 'gitdir: /tmp/example.git/worktrees/fixture\n');

      expect(await isRepositoryRoot(root)).toBe(true);
      expect(await findRepositoryRoot(root)).toBe(path.resolve(root));
    });

    it('ignores a bare .pi directory with no settings file', async () => {
      // An empty `.pi` is not an approved project: trusting it would let any
      // stray directory decide which repository config gets loaded.
      fs.mkdirSync(path.join(root, '.pi'), { recursive: true });
      const nested = path.join(root, 'nested');
      fs.mkdirSync(nested);

      expect(await isRepositoryRoot(root)).toBe(false);
      await expect(findRepositoryRoot(nested)).rejects.toThrow('Could not find repository root');
    });

    it('does not treat legacy storage as a Po repository marker', async () => {
      fs.mkdirSync(path.join(root, '.doom'));
      expect(await isRepositoryRoot(root)).toBe(false);
      await expect(findRepositoryRoot(root)).rejects.toThrow('Could not find repository root');
      expect(fs.readdirSync(root)).toEqual(['.doom']);
    });
    it('ignores build-tooling markers on their own', async () => {
      fs.mkdirSync(path.join(root, 'plugins'), { recursive: true });
      fs.writeFileSync(path.join(root, 'plugins', 'profiles.json'), '{}');
      fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages: []\n');
      const nested = path.join(root, 'nested');
      fs.mkdirSync(nested);

      expect(await isRepositoryRoot(root)).toBe(false);
      await expect(findRepositoryRoot(nested)).rejects.toThrow('Could not find repository root');
    });

    it('resolves to the nearest marked ancestor', async () => {
      markPoRepository(root);
      const inner = path.join(root, 'inner');
      markPoRepository(inner);
      const nested = path.join(inner, 'src');
      fs.mkdirSync(nested, { recursive: true });

      expect(await findRepositoryRoot(nested)).toBe(path.resolve(inner));
    });

    it('ignores a .po that is a file rather than a directory', async () => {
      fs.writeFileSync(path.join(root, '.po'), '');

      expect(await isRepositoryRoot(root)).toBe(false);
    });

    it('ignores a .pi/settings.json that is a directory rather than a file', async () => {
      fs.mkdirSync(path.join(root, '.pi', 'settings.json'), { recursive: true });

      expect(await isRepositoryRoot(root)).toBe(false);
    });

    it('throws when no ancestor is a repository root', async () => {
      await expect(findRepositoryRoot(root)).rejects.toThrow('Could not find repository root');
    });

    it('resolves a plain folder outside any repository to itself, and a nested folder to its repository', async () => {
      const plain = path.join(root, 'plain');
      fs.mkdirSync(plain);
      expect(await resolveWorkspaceRoot(plain)).toBe(fs.realpathSync(plain));

      markGitRepository(root);
      expect(await resolveWorkspaceRoot(plain)).toBe(fs.realpathSync(root));
    });
  });

  describe('consumer package resolution', () => {
    it('splits scoped and unscoped specifiers into a package name and subpath', () => {
      expect(splitPackageSpecifier('@scope/pkg/extensions/pi')).toEqual({
        name: '@scope/pkg',
        subpath: './extensions/pi',
      });
      expect(splitPackageSpecifier('@scope/pkg')).toEqual({ name: '@scope/pkg', subpath: '.' });
      expect(splitPackageSpecifier('pkg/index.ts')).toEqual({ name: 'pkg', subpath: './index.ts' });
      expect(splitPackageSpecifier('pkg')).toEqual({ name: 'pkg', subpath: '.' });
    });

    it('resolves a repository-declared package from the consumer root, not the meta-package', () => {
      // The consumer owns its layer packages. Installing the fixture only under
      // the consumer root proves the lookup starts at the consumer rather than
      // the meta-package closure.
      const { name, piEntry } = writeConsumerPiPackage(root);
      const entry = consumerPackageEntry(`${name}/extensions/pi`, root);

      expect(entry).toBeDefined();
      expect(fs.existsSync(entry ?? '')).toBe(true);
      // The import condition, never the CJS build Pi cannot load as an extension.
      expect(entry?.endsWith('.mjs')).toBe(true);
      expect(fs.realpathSync(entry ?? '')).toBe(piEntry);
    });

    it('loads a consumer-owned bare package through its declared Pi adapter', () => {
      const { name, piEntry } = writeConsumerPiPackage(root);
      const entries = consumerPackageEntries(name, root);

      expect(entries).toHaveLength(1);
      expect(entries?.[0]?.replaceAll('\\', '/')).toMatch(/consumer-extension\/dist\/extensions\/pi\.mjs$/u);
      expect(fs.realpathSync(entries?.[0] ?? '')).toBe(piEntry);
    });

    it('resolves a Team package from the shared runtime for the consumer root', () => {
      const poHome = path.join(root, '.po-home');
      const packageRoot = path.join(poHome, 'runtime', 'node_modules', '@agimon-ai', 'po-team');
      writeExtensionPackage(packageRoot, '@agimon-ai/po-team', ['./dist/extensions/first.mjs']);

      // The lookup reads the Po home from the environment it is given, never the process.
      expect(consumerPackageEntries('@agimon-ai/po-team', root, { PO_HOME: poHome })).toEqual([
        path.join(packageRoot, 'dist', 'extensions', 'first.mjs'),
      ]);
    });

    it('declines a package the consumer does not declare so Po packages fall back', () => {
      expect(consumerPackageEntry('@agimon-ai/po-plan/extensions/po', repoRoot)).toBeUndefined();
      expect(consumerPackageEntry('@agimonai/definitely-not-installed', repoRoot)).toBeUndefined();
    });

    it('declines when the consumer root has no manifest at all', () => {
      expect(consumerPackageEntry('@agimon-ai/vibe-lint/extensions/pi', root)).toBeUndefined();
    });

    it('expands a bare package through its standard Pi manifest while keeping explicit root resolution', () => {
      const packageName = '@fixture/manifest-extension';
      const packageRoot = path.join(root, 'node_modules', '@fixture', 'manifest-extension');
      writeExtensionPackage(packageRoot, packageName, [
        './dist/extensions/*.mjs',
        '!**/skip.mjs',
        '-dist/extensions/second.mjs',
      ]);

      expect(consumerPackageEntries(packageName, root)).toEqual([
        path.join(packageRoot, 'dist', 'extensions', 'first.mjs'),
      ]);
      expect(consumerPackageEntry(packageName, root)).toBe(path.join(packageRoot, 'dist', 'index.mjs'));
    });

    it('expands a local package manifest relative to the declaring presets file', () => {
      const packageRoot = path.join(root, 'extensions', 'local-package');
      writeExtensionPackage(packageRoot, '@fixture/local-extension', [
        './dist/extensions/first.mjs',
        './dist/extensions/second.mjs',
      ]);

      expect(localEntries('./extensions/local-package', root)).toEqual([
        path.join(packageRoot, 'dist', 'extensions', 'first.mjs'),
        path.join(packageRoot, 'dist', 'extensions', 'second.mjs'),
      ]);
    });

    it('does not fall back to a consumer package index when its Pi manifest is empty', () => {
      const packageName = '@fixture/empty-manifest-extension';
      const packageRoot = path.join(root, 'node_modules', '@fixture', 'empty-manifest-extension');
      const indexEntry = path.join(packageRoot, 'index.ts');
      fs.mkdirSync(packageRoot, { recursive: true });
      fs.writeFileSync(indexEntry, 'export default () => undefined;\n');
      fs.writeFileSync(
        path.join(packageRoot, 'package.json'),
        JSON.stringify({ name: packageName, pi: { extensions: [] } }),
      );

      expect(fs.existsSync(indexEntry)).toBe(true);
      expect(consumerPackageEntries(packageName, root)).toEqual([]);
    });

    it('falls back to a local package index when no Pi manifest entry resolves', () => {
      const packageRoot = path.join(root, 'extensions', 'fallback-package');
      const indexEntry = path.join(packageRoot, 'index.js');
      fs.mkdirSync(packageRoot, { recursive: true });
      fs.writeFileSync(indexEntry, 'export default () => undefined;\n');
      fs.writeFileSync(
        path.join(packageRoot, 'package.json'),
        JSON.stringify({ name: '@fixture/fallback-extension', pi: { extensions: ['./missing.ts'] } }),
      );

      expect(localEntries('./extensions/fallback-package', root)).toEqual([indexEntry]);
    });

    it('discovers TypeScript and JavaScript modules in a local extension directory', () => {
      const extensionRoot = path.join(root, 'extensions', 'custom');
      const nestedRoot = path.join(extensionRoot, 'nested');
      fs.mkdirSync(nestedRoot, { recursive: true });
      fs.writeFileSync(path.join(extensionRoot, 'alpha.ts'), 'export default () => undefined;\n');
      fs.writeFileSync(path.join(extensionRoot, 'beta.js'), 'export default () => undefined;\n');
      fs.writeFileSync(path.join(extensionRoot, 'ignored.md'), '# Not an extension\n');
      fs.writeFileSync(path.join(nestedRoot, 'index.mjs'), 'export default () => undefined;\n');

      expect(localEntries('./extensions/custom', root)).toEqual([
        path.join(extensionRoot, 'alpha.ts'),
        path.join(extensionRoot, 'beta.js'),
        path.join(nestedRoot, 'index.mjs'),
      ]);
      expect(localEntries('./extensions/custom/alpha.ts', root)).toEqual([path.join(extensionRoot, 'alpha.ts')]);
    });
  });

  describe('module resolution', () => {
    it('resolves an installed package to a file on disk', () => {
      expect(fs.existsSync(packageEntry('yaml', import.meta.url))).toBe(true);
    });

    it('returns undefined instead of throwing for a package that is absent', () => {
      expect(optionalPackageEntry('@agimonai/definitely-not-installed')).toBeUndefined();
      expect(optionalPackageEntry('yaml', import.meta.url)).toBe(packageEntry('yaml', import.meta.url));
    });

    it('resolves a fixed core native extension without a retired Pi export', () => {
      installPoFixturePackages(root);
      const origin = pathToFileURL(path.join(root, 'fixture.mjs')).href;
      const entry = optionalPackageEntry('@agimon-ai/po-config/extensions/server', origin);
      expect(entry).toBeDefined();
      expect(fs.existsSync(entry ?? '')).toBe(true);
      expect(optionalPackageEntry('@agimon-ai/po-config/extensions/pi', origin)).toBeUndefined();
    });

    it('resolves an optional layer extension to a runtime artifact', () => {
      const { name, origin, piEntry } = writeConsumerPiPackage(root);
      const entry = optionalPackageEntry(`${name}/extensions/pi`, origin);

      expect(entry).toBeDefined();
      expect(fs.existsSync(entry ?? '')).toBe(true);
      expect(entry).toBe(piEntry);
    });

    it('preserves vanilla Pi discovery metadata for third-party packages, not fixed core', () => {
      const { name, origin } = writeConsumerPiPackage(root);
      const entries = packageEntries(name, origin);
      expect(entries.map((entry) => fs.realpathSync(entry))).toEqual([packageEntry(`${name}/extensions/pi`, origin)]);
      expect(() => packageEntries('@agimon-ai/po-config', import.meta.url)).toThrow('does not declare pi.extensions');
    });

    it('keeps explicit subpaths as singleton entries and tolerates missing optional packages', () => {
      const { name, origin } = writeConsumerPiPackage(root);
      expect(packageEntries(`${name}/extensions/pi`, origin)).toEqual([packageEntry(`${name}/extensions/pi`, origin)]);
      expect(optionalPackageEntries('@agimonai/definitely-not-installed')).toBeUndefined();
    });

    it('resolves its own entries next to this module, matching the running extension', () => {
      const entry = ownEntry('server');

      expect(path.basename(path.dirname(entry))).toBe('extensions');
      // Source resolves TypeScript; published runtime resolves the compiled entry.
      expect(entry.endsWith('.ts') || entry.endsWith('.mjs')).toBe(true);
      expect(fs.existsSync(entry)).toBe(true);
    });

    it('resolves the Pi CLI next to the Pi package entry', () => {
      const cli = piCliPath();

      expect(path.basename(cli)).toBe('cli.js');
      expect(fs.existsSync(cli)).toBe(true);
    });
  });
});
