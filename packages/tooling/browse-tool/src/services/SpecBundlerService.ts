/**
 * Bundles Playwright spec files with `@playwright/test` aliased to a stub module.
 *
 * Uses the esbuild JS API to produce a single ESM bundle. esbuild preserves
 * `import.meta.*` and `process.env.*` references by default (no inlining),
 * and does not transform `createRequire` calls into static imports.
 *
 * A node_modules symlink is created in the output directory so external
 * packages (playwright, playwright-core) can be resolved at runtime.
 *
 * @example
 * ```ts
 * const bundler = container.get<ISpecBundlerService>(TYPES.SpecBundlerService);
 * const { outputPath, cleanup } = await bundler.bundle('/path/to/my-spec.ts');
 * try {
 *   // use outputPath ...
 * } finally {
 *   await cleanup();
 * }
 * ```
 */

import type { Path } from 'effect';
import { Hex } from 'effect/encoding';

import { SpecBundlerBuildError, SpecBundlerIoError } from '../dataTypes/specBundlerErrors.js';
import { browseLog } from '../utils/logger.js';

const LOG_PREFIX = '[SpecBundler]';
const PLAYWRIGHT_TEST_IMPORT_SOURCE = '^@playwright\\/test$';
const PLAYWRIGHT_TEST_IMPORT_FILTER = new RegExp(PLAYWRIGHT_TEST_IMPORT_SOURCE);

/** tsdown builds the stub entry into `dist/stubs/playwright-test.mjs`. */
const STUB_DIR = 'stubs';
const STUB_FILENAME = 'playwright-test.mjs';

const BUNDLE = {
  OUTDIR_NAME: 'browse-tool-bundles',
  PLUGIN_NAME: 'playwright-test-alias',
  EXTERNALS: ['playwright', 'playwright/test', 'playwright-core'],
} as const;

const ERROR_MESSAGES = {
  UNEXPECTED_BUILD: 'Unexpected build exception',
  IO_MKDIR: 'Failed to create output directory',
  CLEANUP_FAILED: 'Failed to clean up temporary file',
} as const;

export interface BundleResult {
  outputPath: string;
  cleanup: () => Promise<void>;
}

/** Options for bundling a spec with hooks inlined. */
export interface BundleWithHooksOptions {
  /** Absolute path to the spec file. */
  specPath: string;
  /** Absolute path to the run-spec-hooks.ts file. */
  hooksPath: string;
}

/** Public interface for spec bundling consumed by tools and other services. */
export interface SpecBundlerFs {
  access(path: string): Promise<void>;
  mkdir(path: string, options: { recursive: true }): Promise<unknown>;
  realpath(path: string): Promise<string>;
  symlink(target: string, path: string, type: 'junction'): Promise<void>;
  unlink(path: string): Promise<void>;
  tmpdir(): string;
  fileURLToPath(url: string | URL): string;
}

export interface ISpecBundlerService {
  /**
   * Bundles a Playwright spec file, replacing `@playwright/test` imports with a stub module.
   *
   * @param specPath - Absolute path to the spec file to bundle.
   * @throws {SpecBundlerBuildError} When the bundler reports build errors.
   * @throws {SpecBundlerNoOutputError} When bundling produces no output file.
   * @throws {SpecBundlerIoError} When filesystem operations (mkdir) fail.
   */
  bundle(specPath: string): Promise<BundleResult>;

  /**
   * Bundles a spec with hooks inlined so that hooks setup() executes before
   * any spec module-level code. This ensures environment variables loaded by
   * hooks (e.g. via dotenv) are available when spec modules parse config.
   *
   * @param options - Spec and hooks paths.
   */
  bundleWithHooks(options: BundleWithHooksOptions): Promise<BundleResult>;
}

/**
 * Orchestrates spec bundling using the esbuild JS API.
 */
export class SpecBundlerService implements ISpecBundlerService {
  // Bundles share a dependency link only within the same installation.
  private readonly outdirPromise: Promise<string>;
  private stubPathPromise?: Promise<string>;
  /** Path to node_modules that contains playwright packages. */
  private nodeModulesPath?: Promise<string>;

  constructor(
    private readonly paths: Pick<Path.Path, 'basename' | 'dirname' | 'join' | 'resolve'>,
    private readonly fs: SpecBundlerFs,
  ) {
    this.outdirPromise = globalThis.crypto.subtle
      .digest('SHA-256', new TextEncoder().encode(import.meta.url))
      .then((digest) => this.paths.join(this.fs.tmpdir(), BUNDLE.OUTDIR_NAME, Hex.encode(new Uint8Array(digest))));
  }

  private resolveStubPath(): Promise<string> {
    this.stubPathPromise ??= (async () => {
      const serviceDir = this.paths.dirname(this.fs.fileURLToPath(import.meta.url));
      const localStub = this.paths.join(serviceDir, STUB_DIR, STUB_FILENAME);
      const builtStub = this.paths.resolve(serviceDir, '..', '..', 'dist', STUB_DIR, STUB_FILENAME);
      const hasLocal = await this.fs.access(localStub).then(
        () => true,
        () => false,
      );
      if (hasLocal) return localStub;
      const hasBuilt = await this.fs.access(builtStub).then(
        () => true,
        () => false,
      );
      return hasBuilt ? builtStub : localStub;
    })();
    return this.stubPathPromise;
  }

  /**
   * Walks up from the service directory to find the nearest node_modules
   * that contains playwright. Falls back to the first node_modules found.
   */
  private async findNodeModules(startDir: string): Promise<string> {
    let dir = startDir;
    const root = this.paths.resolve('/');
    while (dir !== root) {
      const candidate = this.paths.join(dir, 'node_modules');
      if (
        await this.fs.access(this.paths.join(candidate, 'playwright')).then(
          () => true,
          () => false,
        )
      ) {
        return candidate;
      }
      dir = this.paths.dirname(dir);
    }
    // Fallback: walk up again for any node_modules
    dir = startDir;
    while (dir !== root) {
      const candidate = this.paths.join(dir, 'node_modules');
      if (
        await this.fs.access(candidate).then(
          () => true,
          () => false,
        )
      ) {
        return candidate;
      }
      dir = this.paths.dirname(dir);
    }
    return this.paths.join(startDir, 'node_modules');
  }

  /** @inheritdoc */
  async bundle(specPath: string): Promise<BundleResult> {
    const outdir = await this.outdirPromise;

    try {
      await this.fs.mkdir(outdir, { recursive: true });
    } catch (cause) {
      browseLog.error(`${LOG_PREFIX} ${ERROR_MESSAGES.IO_MKDIR} "${outdir}":`, cause);
      throw new SpecBundlerIoError({ operation: ERROR_MESSAGES.IO_MKDIR, targetPath: outdir, cause });
    }

    await this.linkNodeModules(outdir);

    return this.bundleWithEsbuild(specPath, outdir);
  }

  private async linkNodeModules(outdir: string): Promise<void> {
    const target = this.paths.join(outdir, 'node_modules');
    this.nodeModulesPath ??= this.findNodeModules(this.paths.dirname(this.fs.fileURLToPath(import.meta.url)));
    const source = await this.nodeModulesPath;
    try {
      await this.fs.symlink(source, target, 'junction');
    } catch (cause) {
      if ((cause as { readonly code?: string })?.code === 'EEXIST') {
        // Concurrent bundles may share a link, but never accept a different dependency tree.
        if ((await this.fs.realpath(target)) === (await this.fs.realpath(source))) return;
      }
      throw new SpecBundlerIoError({ operation: 'Failed to link node_modules', targetPath: target, cause });
    }
  }
  /** Bundles using the esbuild JS API. */
  private async bundleWithEsbuild(specPath: string, outdir: string): Promise<BundleResult> {
    const fileNameWithoutExt = this.paths.basename(specPath).replace(/\.[^.]+$/, '');
    // Unique per call so concurrent/interleaved same-basename specs never collide on a
    // shared output file (a sibling write or cleanup() could otherwise corrupt it mid-import).
    const outputPath = this.paths.join(outdir, `${fileNameWithoutExt}-${globalThis.crypto.randomUUID()}.js`);
    const stubPath = await this.resolveStubPath();

    try {
      const { build } = await import('esbuild');
      const result = await build({
        entryPoints: [specPath],
        outfile: outputPath,
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: 'node18',
        // Create a require function for CJS interop in ESM output
        banner: {
          js: "import { createRequire as __esbuildCreateRequire } from 'module'; const require = __esbuildCreateRequire(import.meta.url);",
        },
        external: [...BUNDLE.EXTERNALS],
        plugins: [
          {
            name: BUNDLE.PLUGIN_NAME,
            setup(build) {
              build.onResolve({ filter: PLAYWRIGHT_TEST_IMPORT_FILTER }, ({ importer, path }) =>
                importer === stubPath ? { path, external: true } : { path: stubPath },
              );
            },
          },
        ],
        write: true,
        logLevel: 'silent',
      });

      if (result.errors.length > 0) {
        const errors = result.errors.map((e) => e.text).join('\n');
        browseLog.error(`${LOG_PREFIX} Build failed for "${specPath}": ${errors}`);
        throw new SpecBundlerBuildError({ specPath, buildErrors: errors, cause: new Error(errors) });
      }

      return { outputPath, cleanup: () => this.safeUnlink(outputPath) };
    } catch (cause) {
      if (cause instanceof SpecBundlerBuildError) {
        throw cause;
      }
      const message = cause instanceof Error ? cause.message : ERROR_MESSAGES.UNEXPECTED_BUILD;
      browseLog.error(`${LOG_PREFIX} Build failed for "${specPath}":`, cause);
      throw new SpecBundlerBuildError({ specPath, buildErrors: message, cause });
    }
  }

  /** @inheritdoc */
  async bundleWithHooks(options: BundleWithHooksOptions): Promise<BundleResult> {
    const outdir = await this.outdirPromise;

    try {
      await this.fs.mkdir(outdir, { recursive: true });
    } catch (cause) {
      browseLog.error(`${LOG_PREFIX} ${ERROR_MESSAGES.IO_MKDIR} "${outdir}":`, cause);
      throw new SpecBundlerIoError({ operation: ERROR_MESSAGES.IO_MKDIR, targetPath: outdir, cause });
    }

    await this.linkNodeModules(outdir);

    return this.bundleSpecWithHooksEntry(options.specPath, options.hooksPath, outdir);
  }

  /**
   * Creates a virtual entry that runs hooks setup() before importing the spec,
   * then bundles everything into a single file via esbuild stdin.
   *
   * The generated entry:
   * 1. Sets __HOOKS_SOURCE_DIR__ for path resolution in hooks
   * 2. Imports and calls hooks setup() (which loads dotenv, etc.)
   * 3. Dynamically re-exports the spec so test collector picks up all tests
   *
   * Because esbuild bundles everything into one file, the hooks setup()
   * executes as top-level await BEFORE any spec module-level code runs.
   */
  private async bundleSpecWithHooksEntry(specPath: string, hooksPath: string, outdir: string): Promise<BundleResult> {
    const hooksSourceDir = this.paths.dirname(this.paths.resolve(hooksPath));
    const stubPath = await this.resolveStubPath();
    const outputName = 'spec-with-hooks';
    // Unique per call so concurrent/interleaved hooks bundles never collide on a
    // shared output file (a sibling cleanup() could otherwise unlink it mid-import).
    const outputPath = this.paths.join(outdir, `${outputName}-${globalThis.crypto.randomUUID()}.js`);

    // Virtual entry that runs hooks before spec.
    // Uses top-level await (supported in ESM node18+).
    const entryContents = [
      'const __hadHooksSourceDir = Object.hasOwn(process.env, "__HOOKS_SOURCE_DIR__");',
      'const __savedHooksSourceDir = process.env.__HOOKS_SOURCE_DIR__;',
      `process.env.__HOOKS_SOURCE_DIR__ = ${JSON.stringify(hooksSourceDir)};`,
      `import { setup as __hooksSetup } from ${JSON.stringify(hooksPath)};`,
      'try {',
      '  await __hooksSetup();',
      '} finally {',
      '  if (__hadHooksSourceDir) {',
      '    process.env.__HOOKS_SOURCE_DIR__ = __savedHooksSourceDir;',
      '  } else {',
      '    delete process.env.__HOOKS_SOURCE_DIR__;',
      '  }',
      '}',
      `export * from ${JSON.stringify(specPath)};`,
    ].join('\n');

    try {
      const { build } = await import('esbuild');
      const result = await build({
        stdin: {
          contents: entryContents,
          resolveDir: this.paths.dirname(specPath),
          loader: 'ts',
          sourcefile: `${outputName}.ts`,
        },
        outfile: outputPath,
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: 'node18',
        banner: {
          js: "import { createRequire as __esbuildCreateRequire } from 'module'; const require = __esbuildCreateRequire(import.meta.url);",
        },
        external: [...BUNDLE.EXTERNALS],
        plugins: [
          {
            name: BUNDLE.PLUGIN_NAME,
            setup(build) {
              build.onResolve({ filter: PLAYWRIGHT_TEST_IMPORT_FILTER }, ({ importer, path }) =>
                importer === stubPath ? { path, external: true } : { path: stubPath },
              );
            },
          },
        ],
        write: true,
        logLevel: 'silent',
      });

      if (result.errors.length > 0) {
        const errors = result.errors.map((e) => e.text).join('\n');
        browseLog.error(`${LOG_PREFIX} Build failed for "${specPath}" (with hooks): ${errors}`);
        throw new SpecBundlerBuildError({ specPath, buildErrors: errors, cause: new Error(errors) });
      }

      return { outputPath, cleanup: () => this.safeUnlink(outputPath) };
    } catch (cause) {
      if (cause instanceof SpecBundlerBuildError) {
        throw cause;
      }
      const message = cause instanceof Error ? cause.message : ERROR_MESSAGES.UNEXPECTED_BUILD;
      browseLog.error(`${LOG_PREFIX} Build failed for "${specPath}" (with hooks):`, cause);
      throw new SpecBundlerBuildError({ specPath, buildErrors: message, cause });
    }
  }

  /** Removes a file, logging on failure rather than propagating to preserve caller flow. */
  private async safeUnlink(filePath: string): Promise<void> {
    try {
      await this.fs.unlink(filePath);
    } catch (cause) {
      browseLog.warn(`${LOG_PREFIX} ${ERROR_MESSAGES.CLEANUP_FAILED} "${filePath}":`, cause);
    }
  }
}
