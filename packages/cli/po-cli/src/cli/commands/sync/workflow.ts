import { wantsHelp } from '../../router';
import { syncHelp } from './help';
import { synchronize } from './index';
import type { SyncProgressOutput } from './presenter';

/** The `po sync` entry: help, or installs plus the global builds. */
export async function runSync(
  args: string[],
  environment: Record<string, string | undefined> = process.env,
  currentDirectory = process.cwd(),
  output: SyncProgressOutput = process.stdout,
): Promise<number> {
  // Before anything else, so both `sync --help` and `sync --check --help` print
  // instead of running a sync nobody asked for.
  if (wantsHelp(args)) {
    output.write(syncHelp());
    return 0;
  }
  return synchronize(args, environment, currentDirectory, output);
}
