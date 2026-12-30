#!/usr/bin/env node

/**
 * CLI Entry Point for po-runner
 *
 * The Runner package is selectable, so this compatibility executable resolves
 * it from the active repository instead of retaining it in Po's dependency
 * closure. The Runner package's own entry only self-invokes when it is argv[1],
 * which it is not once this shim imports it by absolute path.
 */

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import {
  checkoutPackageRoot,
  consumerPackageEntry,
  localPackageName,
  localPackageExport,
} from '@agimon-ai/po-host-node/moduleResolution';

import { findRepositoryRoot } from '../composition/repository';
import { prepareAgentDirectory } from './agentDirectory';
import { cliHost, fileURLToPath, pathToFileURL } from './hostBootstrap';

const RUNNER = '@agimon-ai/po-runner';
const RUNNER_CLI_EXPORT = RUNNER + '/bin/cli';

// Without a consumer, never search cwd or the shim's dependency tree. Keep the
// resolver's runtime declaration checks and accept only the selected export.
function informationalEntry(): string | undefined {
  const env = process.env;
  const agent = env.PI_CODING_AGENT_DIR;
  if (!agent) return undefined;
  const root = checkoutPackageRoot(RUNNER, env) ?? cliHost.path.resolve(agent, '..', 'runtime', 'node_modules', RUNNER);
  if (!cliHost.path.isAbsolute(root) || localPackageName(root, root) !== RUNNER) return undefined;
  const entry = consumerPackageEntry(RUNNER_CLI_EXPORT, '/', env);
  return entry === localPackageExport(root, root, './bin/cli') ? entry : undefined;
}

interface RunnerCliModule {
  readonly main?: unknown;
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const directory = prepareAgentDirectory(process.env);
  // Runner owns command grammar. Skip disk initialization for informational calls.
  const boundary = argv.indexOf('--');
  const informational =
    !argv.length ||
    argv
      .slice(0, boundary < 0 ? argv.length : boundary)
      .some((arg) => ['-h', '--help', '-v', '-V', '--version'].includes(arg));
  if (!informational) await directory.initializeAgentDirectory();
  let repoRoot: string | undefined;
  try {
    repoRoot = await findRepositoryRoot(process.cwd());
  } catch (error) {
    if (!informational) throw new Error('po-runner must be invoked inside a configured repository.', { cause: error });
  }
  const entry = repoRoot ? consumerPackageEntry(RUNNER_CLI_EXPORT, repoRoot, process.env) : informationalEntry();
  if (!entry) {
    throw new Error(
      'Po Runner is not installed for this repository. Add @agimon-ai/po-runner to .po/presets.yaml and run po sync.',
    );
  }
  const loaded = (await import(pathToFileURL(entry).href)) as RunnerCliModule;
  if (typeof loaded.main !== 'function') {
    throw new Error(`${RUNNER_CLI_EXPORT} does not export a callable main function.`);
  }
  return (loaded.main as (args: readonly string[]) => Promise<number>)(argv);
}

async function realpathOrUndefined(target: string): Promise<string | undefined> {
  const result = await cliHost.files().canonicalPath(target, BACKGROUND_CONTEXT);
  if (result.ok) return result.value;
  if (result.error.code === 'not_found') return undefined;
  throw result.error;
}

async function runIfMain(): Promise<number | undefined> {
  if (!process.argv[1]) return undefined;
  const entry = await realpathOrUndefined(process.argv[1]);
  const self = await cliHost.files().canonicalPath(fileURLToPath(import.meta.url), BACKGROUND_CONTEXT);
  if (!self.ok) throw self.error;
  if (entry !== self.value) return undefined;
  return main();
}

runIfMain().then(
  (exitCode) => {
    if (exitCode !== undefined) process.exitCode = exitCode;
  },
  (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[po-runner] ${message}\n`);
    process.exitCode = 1;
  },
);
