import { Command } from 'commander';

import type { ParsedSyncArgs } from './commands/sync';
import { cliText } from './locale';

function diagnosticArgs(args: readonly string[]) {
  const sensitive = /^--(?:[\w-]+-)?(?:token|password|secret|api-key)(?:=|$)/i;
  return args.some((arg) => sensitive.test(arg)) ? ['[REDACTED]'] : args;
}

function initCommand(root: Command) {
  return root
    .command('init')
    .description(cliText('cli.setup.init', 'Create missing configuration in Po home and remove old Pi registration'))
    .option(
      '--force',
      cliText('cli.setup.force', 'Replace the four personal configuration files with current templates'),
    )
    .addHelpText(
      'after',
      '\n' +
        cliText(
          'cli.setup.initExample',
          'Example: po init. PO_HOME defaults to ~/.po. Exit: 0 on success, 1 on failure.',
        ),
    )
    .allowUnknownOption()
    .allowExcessArguments()
    .hook('preAction', (cmd) => {
      if (cmd.args.length)
        throw new Error(
          cliText('cli.error.initUnknownOption', 'po init does not accept {value1}', {
            value1: diagnosticArgs(cmd.args)[0],
          }),
        );
    });
}
function syncCommand(root: Command) {
  return root
    .command('sync')
    .description(cliText('cli.setup.sync', 'Install configured packages and build web and MCP artifacts'))
    .option('--check', cliText('cli.setup.check', 'Report missing packages or builds without writing'))
    .option(
      '--doctor',
      cliText('cli.setup.doctorFlag', 'Validate configuration strictly without installing or building'),
    )
    .option('--global', cliText('cli.setup.global', 'Sync all roots without registering the current repository'))
    .option('--json', cliText('cli.setup.json', 'Print one JSON line per progress event and a final JSON report'))
    .option(
      '--prepare-server',
      cliText('cli.setup.prepare', 'Precompute host package inventory for an immutable installation'),
    )
    .option('--skip-artifact-builds', cliText('cli.setup.skip', 'Skip web, native, MCP app and phone app builds'))
    .option('--defer-native', cliText('cli.setup.native', 'Keep the previous native build until a later sync'))
    .option('--defer-mcp-app', cliText('cli.setup.mcp', 'Keep the previous MCP app build until a later sync'))
    .addHelpText(
      'after',
      '\n' +
        cliText(
          'cli.setup.syncExample',
          'Example: po sync --check. PO_ROOT selects the repository. Exit: 0 on success or no changes, 1 on failure, 75 when another sync holds the lock (reports its PID).',
        ),
    )
    .allowUnknownOption()
    .allowExcessArguments()
    .hook('preAction', (cmd) => {
      if (cmd.args.length)
        throw new Error(
          cliText('cli.error.syncUnknownOptions', 'Unknown po sync option(s): {value1}', {
            value1: diagnosticArgs(cmd.args).join(' '),
          }),
        );
    });
}
function syncOptions(command: Command): ParsedSyncArgs {
  const options = command.opts<Record<string, boolean>>();
  const deferArtifacts: ParsedSyncArgs['deferArtifacts'] = [];
  for (const key of Object.keys(options)) {
    if (key === 'deferNative') deferArtifacts.push('native');
    if (key === 'deferMcpApp') deferArtifacts.push('mcp-app');
  }
  return {
    check: !!options.check,
    doctor: !!options.doctor,
    globalOnly: !!options.global,
    json: !!options.json,
    prepareServer: !!options.prepareServer,
    skipArtifactBuilds: !!options.skipArtifactBuilds,
    deferArtifacts,
  };
}
export interface ExportOptions {
  out: string;
  preset?: string;
  strict?: boolean;
}
function singleValue(option: string) {
  return (value: string, previous?: string) => {
    if (!value || value.startsWith('--'))
      throw new Error(cliText('cli.apiExport.missingValue', '{option} requires a value', { option }));
    if (previous !== undefined)
      throw new Error(
        option === '--out'
          ? cliText('cli.apiExport.duplicateOut', '--out was specified more than once')
          : cliText('cli.apiExport.duplicatePreset', '--preset was specified more than once'),
      );
    return value;
  };
}
function exportCommand(root: Command, args: readonly string[]) {
  const command = root
    .command('api-export')
    .description(cliText('cli.setup.export', 'Export OpenAPI, AsyncAPI and coverage manifests from synced packages'))
    .usage('--out <directory> [options]')
    .requiredOption(
      '--out <directory>',
      cliText('cli.setup.out', 'Destination for openapi.json, asyncapi.json and manifest.json'),
      singleValue('--out'),
    )
    .option(
      '--preset <name>',
      cliText('cli.setup.preset', 'Session preset (defaults to the workspace default)'),
      singleValue('--preset'),
    )
    .option('--strict', cliText('cli.setup.strict', 'Fail when contract coverage is incomplete'))
    .addHelpText(
      'after',
      '\n' +
        cliText(
          'cli.setup.exportExample',
          'Example: po api-export --out ./api. HOME selects the user directory. Prints a JSON summary. Exit: 0 on success, 1 on failure.',
        ),
    )
    .allowUnknownOption()
    .allowExcessArguments();
  function rejectUnknown() {
    const option = diagnosticArgs(command.args)[0];
    if (option !== undefined)
      throw new Error(cliText('cli.apiExport.unknownArgument', 'Unknown api-export argument: {option}', { option }));
  }
  command.hook('preAction', rejectUnknown);
  const error = command.error.bind(command);
  command.error = (message, options) => {
    rejectUnknown();
    if (options?.code === 'commander.missingMandatoryOptionValue')
      throw new Error(cliText('cli.apiExport.missingOut', 'api-export requires --out <directory>'));
    if (options?.code === 'commander.optionMissingArgument')
      throw new Error(
        cliText('cli.apiExport.missingValue', '{option} requires a value', { option: args.at(-1) ?? '' }),
      );
    return error(message, options);
  };
  return command;
}
function installCommand(root: Command) {
  return root
    .command('install-pi')
    .description(cliText('cli.setup.install', 'Install Pi providers and add them to providers.packages'))
    .argument(
      '<source...>',
      cliText('cli.setup.source', 'npm:<package>[@version], git:<host>/<repo>[@ref] or a local path'),
    )
    .addHelpText(
      'after',
      '\n' +
        cliText(
          'cli.setup.installExample',
          'Example: po install-pi ./provider. Restart Po to load it. PO_HOME defaults to ~/.po. Exit: 0 on success, 1 on failure.',
        ),
    );
}
// Direct callers use the same definitions without importing or dispatching a handler.
function parse(command: Command, args: readonly string[]) {
  return command
    .exitOverride()
    .configureOutput({ writeErr: () => {} })
    .action(() => {})
    .parse(args.slice(1), { from: 'user' });
}
export function parseSyncArgs(args: readonly string[]) {
  return syncOptions(parse(syncCommand(new Command()), args));
}
export function parseInitArgs(args: readonly string[]) {
  return !!parse(initCommand(new Command()), args).opts().force;
}
export function parseExportArgs(args: readonly string[]) {
  return parse(exportCommand(new Command(), args), args).opts<ExportOptions>();
}
export function parseInstallArgs(args: readonly string[]) {
  return parse(installCommand(new Command()), args).processedArgs[0] as string[];
}

export function addSetupCommands(root: Command, args: string[], finish: (code: number) => void): void {
  initCommand(root).action(async ({ force }) => {
    const { runInit } = await import('./commands/init');
    finish(await runInit(args, undefined, undefined, undefined, { force: !!force }));
  });
  const sync = syncCommand(root);
  sync.action(async () => {
    const { synchronize } = await import('./commands/sync');
    finish(await synchronize(args, undefined, undefined, undefined, { parsed: syncOptions(sync) }));
  });
  root
    .command('doctor')
    .description(cliText('cli.setup.doctor', 'Check configuration and installation strictly without making changes'))
    .addHelpText(
      'after',
      '\n' +
        cliText(
          'cli.setup.doctorExample',
          'Example: po doctor. PO_ROOT selects the repository. Review each section, fix configuration errors and run po sync for missing packages. Exit: 0 when healthy, 1 on failure.',
        ),
    )
    .action(async () => {
      const { runDoctor } = await import('./commands/doctor');
      finish(await runDoctor(args));
    });
  exportCommand(root, args).action(async (options: ExportOptions) => {
    const { runApiExport } = await import('./commands/api-export');
    finish(await runApiExport(args, undefined, undefined, undefined, options));
  });
  installCommand(root).action(async (sources: string[]) => {
    const { runInstallPi } = await import('./commands/install-pi');
    finish(await runInstallPi(args, undefined, undefined, undefined, undefined, sources));
  });
}
