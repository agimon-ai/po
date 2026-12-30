import { PO_LOG_LEVELS, parsePoLogLevel } from '@agimon-ai/po-contract/observability';
import { Command, Option } from 'commander';

import { cliText } from './locale';
import {
  DOMAIN_OPTION,
  DOMAINS_OPTION,
  PRESET_OPTION,
  REMOVED_TARGET_OPTION,
  REMOVED_LAYER_OPTION,
  REMOVED_LAYERS_OPTION,
  RETIRED_PRESET_OPTION,
  readOption,
} from './matrixOptions';

function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

export function addHarnessOptions(command: Command): void {
  command
    .option('--explain', cliText('cli.harness.explain', 'Print the resolved configuration matrix and exit'))
    .option('--emit-mcp <dir>', cliText('cli.harness.emitMcp', 'Write MCP configuration to a directory and exit'))
    .option('--preset <name>', cliText('cli.harness.preset', 'Select a preset'))
    .option('--mode <ids>', cliText('cli.harness.mode', 'Select comma-separated mode IDs'))
    .option('--profile <name>', cliText('cli.harness.profile', 'Select a profile'))
    .option('--domains <names>', cliText('cli.harness.domains', 'Add comma-separated domains (repeatable)'))
    .option('--no-domains', cliText('cli.harness.noDomains', 'Disable default domains'))
    .option(
      '--plugin-dir <dir>',
      cliText('cli.harness.pluginDir', 'Load plugins from a directory (repeatable)'),
      collect,
    )
    .option('--add-dir <dir>', cliText('cli.harness.addDir', 'Allow an additional directory (repeatable)'), collect)
    .option('--cwd <dir>', cliText('cli.harness.cwd', 'Set the working directory'))
    .option('--allow-protected-writes', cliText('cli.harness.protectedWrites', 'Allow writes to protected paths'))
    .option('--mcp', cliText('cli.harness.mcp', 'Enable MCP'))
    .option('--no-mcp', cliText('cli.harness.noMcp', 'Disable MCP'))
    .option('--agents', cliText('cli.harness.agents', 'Enable agents'))
    .option('--no-agents', cliText('cli.harness.noAgents', 'Disable agents'))
    .option('--provider <name>', cliText('cli.harness.provider', 'Select a model provider'))
    .option('--model <id>', cliText('cli.harness.model', 'Select a model'))
    .option('--thinking <level>', cliText('cli.harness.thinking', 'Set the thinking level'))
    .option('--system-prompt <text>', cliText('cli.harness.systemPrompt', 'Set the system prompt'))
    .option(
      '--append-system-prompt <text>',
      cliText('cli.harness.appendSystemPrompt', 'Append system prompt text (repeatable)'),
      collect,
    );
}

export function createHarnessProgram(): Command {
  const command = new Command()
    .helpOption(false)
    .exitOverride()
    .configureOutput({ writeErr: () => {}, writeOut: () => {} });
  addHarnessOptions(command);
  command
    .addOption(new Option('--verbose').hideHelp())
    .addOption(new Option('--dangerously-skip-permissions').hideHelp());
  command.option('--log-level <level>', cliText('cli.harness.logLevel', 'Set the log level'), (value: string) => {
    const level = parsePoLogLevel(value);
    if (level === undefined)
      throw new Error(
        cliText('cli.error.invalidHarnessLogLevel', 'Invalid --log-level value: {value1}. Expected one of {value2}.', {
          value1: JSON.stringify(value),
          value2: PO_LOG_LEVELS.join(', '),
        }),
      );
    return level;
  });
  return command;
}

const aliases = new Map([
  [DOMAIN_OPTION, DOMAINS_OPTION],
  ['--cd', '--cwd'],
  ['--effort', '--thinking'],
]);
const retiredOutput = '--output-format'; // retired-name

// Commander accepts another flag as a required value. Only prompts permit that here.
export function harnessArguments(command: Command, args: string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const name = arg.split('=', 1)[0]!;
    if ([REMOVED_TARGET_OPTION, REMOVED_LAYER_OPTION, RETIRED_PRESET_OPTION, '--profiles'].includes(name))
      throw new Error(
        cliText('cli.error.replacedOption', '{value1} was replaced by {value2}', {
          value1: name,
          value2: name === '--profiles' ? DOMAINS_OPTION : PRESET_OPTION,
        }),
      );
    if (name === REMOVED_LAYERS_OPTION)
      throw new Error(
        cliText('cli.error.removedLayers', '{value1} was removed; select one preset with {value2}', {
          value1: name,
          value2: PRESET_OPTION,
        }),
      );
    if (name === retiredOutput)
      throw new Error(
        cliText('cli.error.removedOutput', '{value1} was removed (Po no longer wraps the Pi coding agent)', {
          value1: name,
        }),
      );
    const canonical = aliases.get(name) ?? name;
    if (!command.options.some((option) => option.long === canonical && option.required)) {
      result.push(arg);
      continue;
    }
    if (arg === '--system-prompt' || arg === '--append-system-prompt') {
      const text = args[++index];
      if (text === undefined)
        throw new Error(cliText('cli.error.missingValue', '{value1} requires a value', { value1: arg }));
      result.push(arg, text);
      continue;
    }
    const match = readOption(args, index, name)!;
    result.push(canonical, match.value);
    index = match.nextIndex;
  }
  return result;
}
