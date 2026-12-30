import type { PoConfig } from '@agimon-ai/po-config';
import { globalPoConfigPath, parsePoConfig } from '@agimon-ai/po-config/config';
import { BACKGROUND_CONTEXT, readTextIfExists, type FileSystem } from '@agimon-ai/po-core/platform';
import type { PoResourceManager } from '@agimon-ai/po-core/serverPlugin';

import { cliHost } from '../../bin/hostBootstrap';

const { createServerExecutionBudget } = cliHost.drivers.budgets;

/** Read just this host's config once, never the repository or portable layers. */
export async function createHostExecutionBudget(
  files: FileSystem,
  homeDirectory: string,
  environment: Readonly<Record<string, string | undefined>>,
  notice: (message: string) => void,
  resources?: PoResourceManager,
): Promise<ReturnType<typeof createServerExecutionBudget>> {
  const file = globalPoConfigPath(homeDirectory, environment, cliHost.path);
  let runner: PoConfig['runner'];
  try {
    const text = await readTextIfExists(files, file, BACKGROUND_CONTEXT);
    if (text !== undefined) {
      const { config, diagnostics } = parsePoConfig(text, file, { lenient: true });
      for (const diagnostic of diagnostics) {
        // A file that does not parse at all leaves every setting at its default, Runner's included.
        if (diagnostic.path === '<root>') notice(`Ignoring Runner settings in ${file}: ${diagnostic.message}`);
        else if (diagnostic.path === 'runner' || diagnostic.path.startsWith('runner.'))
          notice(`Runner config at ${file}: ${diagnostic.path}: ${diagnostic.message}`);
      }
      runner = config.runner;
    }
  } catch (error) {
    notice(`Ignoring Runner settings in ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return createServerExecutionBudget(environment, runner, resources && (() => resources.snapshot()));
}
