import { type GlobalPoInitResult, globalPoConfigDirectory } from '@agimon-ai/po-config';
import { initializeGlobalPoConfigAsync } from '@agimon-ai/po-config/init';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';

import { cliHost } from '../../../bin/hostBootstrap';
import { cliText } from '../../locale';
import { wantsHelp } from '../../router';
import { parseInitArgs } from '../../setupProgram';
import { initHelp } from './help';
import { InitPresenter, type InitOutput } from './presenter';

const INIT_COMMAND = 'init';

const SETUP_STAGE_COUNT = 2;

function setupFailure(activity: string, target: string, error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(
    cliText('cli.error.initFailed', 'po init failed while {value1} at {value2}: {value3}', {
      value1: activity,
      value2: target,
      value3: detail,
    }),
    { cause: error },
  );
}

/** Handles the repository-independent `po init` command. */
export async function runInit(
  args: string[],
  homeDirectory = cliHost.homeDirectory,
  output: InitOutput = process.stdout,
  environment: Record<string, string | undefined> = cliHost.runtime.environment ?? {},
  /** `next: false` leaves out the manual next steps, for a caller that carries on by itself. */
  { next = true, force }: { next?: boolean; force?: boolean } = {},
): Promise<number> {
  if (wantsHelp(args)) {
    process.stdout.write(initHelp());
    return 0;
  }
  const overwrite = force ?? parseInitArgs(args);
  const presenter = new InitPresenter(output, environment);
  presenter.brand();

  const configDirectory = globalPoConfigDirectory(homeDirectory, environment, cliHost.path);
  presenter.stage(1, SETUP_STAGE_COUNT, cliText('cli.init.writeConfiguration', 'WRITE CONFIGURATION'), configDirectory);
  let configResult: GlobalPoInitResult;
  try {
    configResult = await initializeGlobalPoConfigAsync(
      cliHost.files(homeDirectory),
      BACKGROUND_CONTEXT,
      homeDirectory,
      { force: overwrite, environment },
      cliHost.path,
    );
    presenter.stageReady(cliText('cli.init.configurationReady', 'Configuration files are ready.'));
  } catch (error) {
    presenter.stageFailed(cliText('cli.init.configurationFailed', 'Configuration setup failed.'), [
      cliText('cli.init.fixConfiguration', 'Fix the reported path or permissions, then run po init again.'),
    ]);
    throw setupFailure(cliText('cli.init.writingConfiguration', 'writing configuration'), configDirectory, error);
  }

  // Po no longer registers with Pi; init only removes what earlier versions wrote.
  const agentDirectory = cliHost.path.join(homeDirectory, '.pi', 'agent');
  presenter.stage(
    2,
    SETUP_STAGE_COUNT,
    cliText('cli.init.removeRegistration', 'REMOVE PI REGISTRATION'),
    agentDirectory,
  );
  let removed: string[];
  try {
    removed = cliHost.drivers.piSettings.removePoPiSettings(agentDirectory);
    presenter.stageReady(
      removed.length > 0
        ? cliText('cli.init.removedEntries', 'Removed Po entries from Pi.')
        : cliText('cli.init.noEntries', 'No Po entries in Pi.'),
    );
  } catch (error) {
    presenter.stageFailed(cliText('cli.init.cleanupFailed', 'Pi cleanup failed.'), [
      cliText('cli.init.configurationRemains', 'Your Po configuration remains at {value1}.', {
        value1: configResult.directory,
      }),
      cliText('cli.init.fixCleanup', 'Fix the reported settings or filesystem issue, then run po init again.'),
    ]);
    throw setupFailure(cliText('cli.init.removingRegistration', 'removing Po from Pi settings'), agentDirectory, error);
  }

  presenter.complete(configResult, removed, next);
  return 0;
}

/** Compatibility API. Executables call the command function directly. */
export class InitCommand {
  readonly name = INIT_COMMAND;

  matches(args: string[]): boolean {
    return args[0] === this.name;
  }

  async execute(
    args: string[],
    homeDirectory = cliHost.homeDirectory,
    output: InitOutput = process.stdout,
    environment: Record<string, string | undefined> = cliHost.runtime.environment ?? {},
  ): Promise<number> {
    return runInit(args, homeDirectory, output, environment);
  }
}
