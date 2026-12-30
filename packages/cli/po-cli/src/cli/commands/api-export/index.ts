import { cliHost } from '../../../bin/hostBootstrap';
import { exportApiContracts } from '../../../builders/apiContractExport';
import { commandHelp } from '../../program';
import { wantsHelp } from '../../router';
import { parseExportArgs, type ExportOptions } from '../../setupProgram';

export function apiExportHelp(): string {
  return commandHelp('api-export');
}
export async function runApiExport(
  args: readonly string[],
  environment: Record<string, string | undefined> = process.env,
  cwd = process.cwd(),
  output: { write(chunk: string): void } = process.stdout,
  parsed?: ExportOptions,
): Promise<number> {
  if (wantsHelp(args.slice(1))) {
    output.write(apiExportHelp());
    return 0;
  }
  const { out: destination, preset, strict } = parsed ?? parseExportArgs(args);
  const outputDirectory = cliHost.path.resolve(cwd, destination);
  const manifest = await exportApiContracts({
    cwd,
    environment,
    homeDirectory: environment.HOME ?? cliHost.homeDirectory,
    outputDirectory,
    preset,
  });
  output.write(`${JSON.stringify({ directory: outputDirectory, complete: manifest.complete, gaps: manifest.gaps })}\n`);
  return strict && !manifest.complete ? 1 : 0;
}
