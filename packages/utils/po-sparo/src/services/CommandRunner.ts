import { CommandFailedError } from '../dataTypes/sparoErrors.js';
import type { ICommandRunner, CommandOptions } from '../types/index.js';

/** Runs a command and returns trimmed stdout, throwing CommandFailedError on a non-zero exit. */
export async function runChecked(
  runner: ICommandRunner,
  command: string,
  args: readonly string[],
  options: CommandOptions,
): Promise<string> {
  const result = await runner.run(command, args, options);
  if (result.exitCode !== 0)
    throw new CommandFailedError({ command, args, exitCode: result.exitCode, stderr: result.stderr });
  return result.stdout.trim();
}
