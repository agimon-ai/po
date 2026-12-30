import { GLOBAL_PO_SEED_FILES, globalPoConfigDirectory } from '@agimon-ai/po-config';
import { BACKGROUND_CONTEXT, pathExists } from '@agimon-ai/po-core/platform';

import { cliHost } from '../../../bin/hostBootstrap';
import { hasSyncedWebBuild } from '../../../composition/syncService/layout';
import { cliText } from '../../locale';
import { colorEnabled, createPalette } from '../../terminalStyle';
import { formatElapsed, type SyncProgressOutput } from '../sync/presenter';

/** Another sync holds the lock; it prepares the same artifact this run needs. */
const SYNC_BUSY_EXIT_CODE = 75;
/** po-web attaches to a server someone else prepared, so this home needs no setup. */
const REMOTE_OPTIONS = ['--headless-url', '--headless-token'];
/** The first sync prepares what the web console needs; the server builds the rest when something asks for it. */
const FIRST_SYNC_ARGUMENTS = ['sync', '--global', '--defer-native', '--defer-mcp-app'];

type Environment = Record<string, string | undefined>;

export interface StartDependencies {
  homeDirectory: string;
  environment: Environment;
  output: SyncProgressOutput;
  /** Whether this Po home holds any configuration yet. */
  configured: (globalRoot: string) => Promise<boolean>;
  /** Whether an earlier sync left a web build this home can serve. */
  prepared: (globalRoot: string) => Promise<boolean>;
  autoSync: (environment: Environment) => Promise<boolean>;
  init: () => Promise<number>;
  sync: () => Promise<number>;
  web: (args: string[]) => Promise<number>;
}

async function configured(globalRoot: string): Promise<boolean> {
  // Every command creates parts of the home directory, so only its configuration files tell a first run apart.
  const files = cliHost.files(globalRoot);
  const present = await Promise.all(
    GLOBAL_PO_SEED_FILES.map((name) => pathExists(files, cliHost.path.join(globalRoot, name), BACKGROUND_CONTEXT)),
  );
  return present.includes(true);
}

function defaultDependencies(): StartDependencies {
  const environment = cliHost.runtime.environment ?? {};
  const homeDirectory = environment.HOME ?? cliHost.homeDirectory;
  const output: SyncProgressOutput = process.stdout;
  return {
    homeDirectory,
    environment,
    output,
    configured,
    prepared: (globalRoot) => hasSyncedWebBuild(globalRoot, cliHost.files(globalRoot)),
    autoSync: async (env) => (await import('../../../builders/server/backgroundSync')).autoSyncEnabled(env),
    init: async () => (await import('../init')).runInit(['init'], homeDirectory, output, environment, { next: false }),
    sync: async () =>
      (await import('../sync/workflow')).runSync(FIRST_SYNC_ARGUMENTS, environment, homeDirectory, output),
    web: async (args) => (await import('../web')).runPoWeb(args),
  };
}

const attachesToServer = (args: readonly string[]): boolean =>
  args.some((argument) => REMOTE_OPTIONS.some((option) => argument === option || argument.startsWith(`${option}=`)));

/**
 * Bare `po`: everything between a fresh install and an open web console.
 *
 * There are two paths. A home with a synced build starts at once; the server looks for updates in the
 * background and the console offers them. A home without one is set up and synced first, step by step in
 * the terminal, because there is nothing to serve until that finishes.
 */
export async function runStart(
  args: string[],
  dependencies: StartDependencies = defaultDependencies(),
): Promise<number> {
  const { output, environment } = dependencies;
  if (attachesToServer(args)) return dependencies.web(args);
  const globalRoot = globalPoConfigDirectory(dependencies.homeDirectory, environment, cliHost.path);
  if (await dependencies.prepared(globalRoot)) return dependencies.web(args);

  const palette = createPalette(colorEnabled(output, environment));
  async function prepare(stage: 'init' | 'sync'): Promise<number> {
    const started = Date.now();
    const code = await dependencies[stage]();
    output.write(palette.heading('po ' + stage) + ' (' + formatElapsed(Date.now() - started) + ')\n');
    return code;
  }
  if (!(await dependencies.configured(globalRoot))) {
    output.write(
      cliText('cli.start.setup', '\nStep 1 of 3: setting up Po in {directory}\n\n', { directory: globalRoot }),
    );
    const exitCode = await prepare('init');
    if (exitCode !== 0) return exitCode;
  }

  if (await dependencies.autoSync(environment)) {
    output.write(
      cliText(
        'cli.start.prepare',
        '\nStep 2 of 3: preparing the web console. The first time can take a few minutes; later starts skip this.\n\n',
      ),
    );
    const exitCode = await prepare('sync');
    if (exitCode === SYNC_BUSY_EXIT_CODE) {
      output.write(
        cliText('cli.start.busy', '\nAnother Po sync is running. The web console opens when it finishes.\n'),
      );
    } else if (exitCode !== 0) {
      if (!(await dependencies.prepared(globalRoot))) {
        output.write(
          cliText(
            'cli.start.failed',
            '\nPo could not prepare the web console, so it did not start. Fix the errors above, then run po again.\n',
          ),
        );
        return exitCode;
      }
      output.write(
        cliText('cli.start.partial', '\nSome packages did not sync; see above. Starting Po with the rest.\n'),
      );
    }
  } else {
    output.write(
      cliText(
        'cli.start.syncOff',
        '\nAutomatic sync is off (PO_AUTO_SYNC=0). Run po sync to prepare the web console.\n',
      ),
    );
  }

  output.write(cliText('cli.start.open', '\nStep 3 of 3: starting Po. Open the address below in your browser.\n\n'));
  return dependencies.web(args);
}
