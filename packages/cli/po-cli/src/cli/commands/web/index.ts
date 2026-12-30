import { Data, Effect, Result } from 'effect';

import { type CliChildProcess, cliHost, createCliPlatform } from '../../../bin/hostBootstrap';
import { cliText } from '../../locale';

const PO_WEB_PACKAGE = '@agimon-ai/po-web';
/** The package people install; it brings po-web with it. */
const PO_PACKAGE = '@agimon-ai/po';
const PO_WEB_MANIFEST = `${PO_WEB_PACKAGE}/package.json`;
const PO_WEB_BIN = 'po-web';
const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM'] as const;
const SIGNAL_EXIT_BASE = 128;
const SIGNAL_NUMBERS: Record<string, number> = { SIGINT: 2, SIGTERM: 15 };

export interface PoWebOutput {
  write(chunk: string): void;
}

export interface PoWebDependencies {
  /** Resolves a module specifier to an absolute path, throwing when it is not installed. */
  resolve: (specifier: string) => string;
  /** Reads a resolved package manifest. */
  readManifest: (manifestPath: string) => unknown;
  spawn: (command: string, args: string[]) => Pick<CliChildProcess, 'kill' | 'once'>;
  signals: Pick<typeof process, 'on' | 'off'>;
  error: PoWebOutput;
}

function defaultDependencies(): PoWebDependencies {
  const moduleLoader = createCliPlatform().moduleLoader;
  if (!moduleLoader) throw new Error('Module loader unavailable.');
  const parent = new URL(import.meta.url);
  const load = moduleLoader.createRequire(parent);
  return {
    resolve: (specifier) => moduleLoader.resolve(specifier, parent),
    readManifest: (manifestPath) => load(manifestPath, (manifest) => manifest),
    spawn: (command, args) => cliHost.processControl.spawnInherited(command, args),
    signals: process,
    error: process.stderr,
  };
}

function binEntry(manifest: unknown): string | undefined {
  if (typeof manifest !== 'object' || manifest === null) return undefined;
  const bin = (manifest as { bin?: unknown }).bin;
  if (typeof bin === 'string') return bin;
  if (typeof bin !== 'object' || bin === null) return undefined;
  const entry = (bin as Record<string, unknown>)[PO_WEB_BIN];
  return typeof entry === 'string' ? entry : undefined;
}

/** Absolute path of the installed po-web bin, or undefined when po-web is not installed. */
export function resolvePoWebBin(dependencies: Pick<PoWebDependencies, 'resolve' | 'readManifest'>): string | undefined {
  const environment = cliHost.runtime.environment ?? {};
  const named = environment.PO_WEB_PACKAGE_ROOT;
  let manifestPath: string;
  try {
    manifestPath =
      environment.PO_CHECKOUT_PACKAGES !== undefined && named
        ? cliHost.path.join(named, 'package.json')
        : dependencies.resolve(PO_WEB_MANIFEST);
  } catch {
    // A strict installer hides po-web from this package; @agimon-ai/po then names the copy it installed.
    if (!named) return undefined;
    manifestPath = cliHost.path.join(named, 'package.json');
  }
  const entry = binEntry(dependencies.readManifest(manifestPath));
  return entry ? cliHost.path.resolve(cliHost.path.dirname(manifestPath), entry) : undefined;
}

function installGuidance(): string {
  return cliText(
    'cli.web.installGuidance',
    'po could not find {value1}, which serves the Po web console.\nInstall Po again to add it:\n  npm install -g {value2}\n',
    { value1: PO_WEB_PACKAGE, value2: PO_PACKAGE },
  );
}

class PoWebProcessFailure extends Data.TaggedError('PoWebProcessFailure')<{ readonly cause: unknown }> {}

/**
 * Bare `po`: runs the po-web console with the caller's arguments.
 *
 * po-web depends on po, so po locates it at runtime instead of declaring it.
 * The child inherits stdio, receives SIGINT and SIGTERM, and its exit code
 * becomes po's.
 */
export async function runPoWeb(
  args: string[],
  dependencies: PoWebDependencies = defaultDependencies(),
): Promise<number> {
  const bin = resolvePoWebBin(dependencies);
  if (!bin) {
    dependencies.error.write(installGuidance());
    return 1;
  }
  const child = dependencies.spawn(process.execPath, [bin, ...args]);
  const forwarders = FORWARDED_SIGNALS.map((signal) => {
    const forward = (): void => {
      child.kill(signal);
    };
    dependencies.signals.on(signal, forward);
    return [signal, forward] as const;
  });
  try {
    const outcome = await cliHost.run(
      Effect.callback<number, PoWebProcessFailure>((resume) => {
        let settled = false;
        child.once('error', (error) => {
          if (settled) return;
          settled = true;
          resume(Effect.fail(new PoWebProcessFailure({ cause: error })));
        });
        child.once('exit', (code, signal) => {
          if (settled) return;
          settled = true;
          if (code !== null) resume(Effect.succeed(code));
          else resume(Effect.succeed(SIGNAL_EXIT_BASE + (signal ? (SIGNAL_NUMBERS[signal] ?? 0) : 0)));
        });
        return Effect.sync(() => {
          settled = true;
        });
      }).pipe(Effect.result),
    );
    if (Result.isFailure(outcome)) {
      const { cause } = outcome.failure;
      if (cause instanceof Error) throw cause;
      throw new Error('Web child process failed', { cause });
    }
    return outcome.success;
  } finally {
    for (const [signal, forward] of forwarders) dependencies.signals.off(signal, forward);
  }
}
