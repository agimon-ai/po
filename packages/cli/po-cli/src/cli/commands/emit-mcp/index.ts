import { persistMcpConfig } from '@agimon-ai/po-domain/mcp';

import { cliHost, path } from '../../../bin/hostBootstrap';
import type { HarnessContext } from '../../../builders/cli/harnessContext';
import type { HarnessOptions } from '../../../composition/types/harness';
import { cliText } from '../../locale';
import { BaseCommand } from '../baseCommand';

/**
 * Writes the resolved MCP config to a directory and exits.
 *
 * Lets claude.sh and codex.sh reuse the same domain-scoped MCP surface instead
 * of reimplementing the filter in shell.
 */
export async function runEmitMcp(context: HarnessContext): Promise<number> {
  const { options, resources } = context;
  if (!options.emitMcp)
    throw new Error(cliText('cli.error.emitMcpDirectory', '--emit-mcp requires a target directory'));
  if (!resources.mcpConfigPath)
    throw new Error(cliText('cli.error.emitMcpDisabled', '--emit-mcp requires MCP to be enabled'));

  const emitted = await persistMcpConfig(
    resources.mcpConfigPath,
    resources.temporaryDirectory,
    options.emitMcp,
    path,
    cliHost.files(options.emitMcp),
  );
  process.stdout.write(`${emitted}\n`);
  return 0;
}

/** Compatibility API. Executables call the command function directly. */
export class EmitMcpCommand extends BaseCommand {
  readonly name = 'emit-mcp';

  matches(options: HarnessOptions): boolean {
    return Boolean(options.emitMcp);
  }

  async execute(context: HarnessContext): Promise<number> {
    return runEmitMcp(context);
  }
}
