import { Command, CommanderError, Help } from 'commander';

import { cliHost } from '../bin/hostBootstrap';
import { addAdminCommands } from './adminProgram';
import { addHarnessOptions } from './harnessProgram';
import { cliText } from './locale';
import { informationalRequest, routeCommand } from './router';
import { addSetupCommands } from './setupProgram';
import { colorEnabled, createPalette } from './terminalStyle';
import { HARNESS_VERSION, printVersion } from './version';

interface Output {
  write(text: string): boolean;
  isTTY?: boolean;
}

function configure(command: Command, path: string, output: Output) {
  const palette = createPalette(colorEnabled(output, cliHost.runtime.environment ?? {}));
  const headings: Record<string, string> = {
    'Usage:': cliText('cli.program.usage', 'Usage:'),
    'Options:': cliText('cli.program.options', 'Options:'),
    'Arguments:': cliText('cli.program.arguments', 'Arguments:'),
    'Commands:': cliText('cli.program.commands', 'Commands:'),
  };
  command
    .exitOverride()
    .helpCommand(false)
    .helpOption('-h, --help', cliText('cli.program.help', 'Show command help'))
    .configureOutput({
      writeOut: (text) => {
        output.write(text);
      },
      writeErr: () => {},
    })
    .configureHelp({
      styleTitle: (title) => palette.heading(headings[title] ?? title),
      styleCommandText: palette.accent,
      styleOptionTerm: palette.key,
      formatHelp(cmd, helper) {
        // Commander inserts an ASCII space after every usage heading.
        const text = Help.prototype.formatHelp.call(this, cmd, helper);
        if (!headings['Usage:'].endsWith('：')) return text;
        const usage = helper.styleTitle('Usage:');
        return text.replace(usage + ' ', usage);
      },
    })
    .showSuggestionAfterError()
    .showHelpAfterError(helpHint(path));
  for (const child of command.commands) configure(child, path + ' ' + child.name(), output);
}

function helpHint(path: string) {
  return cliText('cli.program.hint', 'Run {command} for usage.', { command: path + ' --help' });
}

export function createProgram(args: string[], finish: (code: number) => void, output: Output = process.stdout) {
  const root = new Command('po')
    .enablePositionalOptions()
    .description(
      cliText(
        'cli.program.start',
        'Start the web console. On first run, Po initializes its home and syncs configured packages.',
      ),
    )
    .addHelpText('before', 'Po CLI ' + HARNESS_VERSION + '\n')
    .optionsGroup(cliText('cli.program.web', 'Web options (forwarded to po-web):'))
    .option('--port <number>', cliText('cli.program.port', 'HTTP port (default: 7533)'))
    .option('--host <address>', cliText('cli.program.host', 'Bind address (default: 127.0.0.1)'))
    .option('--assets-dir <path>', cliText('cli.program.assets', 'Serve a custom web build (alias: --assets)'))
    .option('--headless-port <number>', cliText('cli.program.backend', 'Local server port (default: 7534)'))
    .option('--headless-url <url>', cliText('cli.program.attach', 'Connect to an existing server'))
    .option('--headless-token <token>', cliText('cli.program.token', 'Authenticate to the existing server'))
    .optionsGroup(cliText('cli.program.diagnostics', 'Harness diagnostics:'));
  addHarnessOptions(root);
  root
    .optionsGroup(cliText('cli.program.general', 'General options:'))
    .option(
      '--environment <name>',
      cliText('cli.program.environment', 'Select checkout home: local, dev, test or staging'),
    )
    .option(
      '--log-level <level>',
      cliText('cli.program.logLevel', 'Minimum level: trace, debug, info, warn, error, fatal or none'),
    )
    .option('-v, --version', cliText('cli.program.raw', 'Print the CLI package version'))
    .option('-V', cliText('cli.program.alias', 'Alias for --version'))
    .addHelpText(
      'after',
      '\n' +
        cliText('cli.program.examples', 'Examples:') +
        '\n  po\n  po --port 8080\n  po init\n  po sync --check\n  po doctor\n  po host status\n  po version --json\n\n' +
        cliText(
          'cli.program.env',
          'Environment: PO_HOME (default: ~/.po), PO_LANG, PO_LOG_LEVEL. Named homes can override listener defaults. Exit: 0 on success, 1 on error. See po <command> --help for details.',
        ),
    );
  const setup = cliText('cli.program.setup', 'Setup and maintenance:');
  root.commandsGroup(setup);
  addSetupCommands(root, args, finish);
  root
    .command('version')
    .description(cliText('cli.program.version', 'Show installed package versions and runtime details'))
    .option('--json', cliText('cli.program.json', 'Print one JSON object'))
    .addHelpText(
      'after',
      '\n' +
        cliText(
          'cli.program.versionExample',
          'Example: po version --json. PO_HOME selects the reported home. Exit: 0 on success, 1 on error.',
        ),
    )
    .action(({ json }) => {
      printVersion(Boolean(json));
      finish(0);
    });
  root.commandsGroup(cliText('cli.program.admin', 'Administration:'));
  addAdminCommands(root, args, finish);
  for (const child of root.commands) {
    if (['api-export', 'install-pi'].includes(child.name()))
      child.helpGroup(cliText('cli.program.development', 'Development:'));
  }
  configure(root, 'po', output);
  return root;
}

function findCommand(root: Command, names: readonly string[]) {
  let command = root;
  for (const name of names) {
    const child = command.commands.find((candidate) => candidate.name() === name);
    if (!child) break;
    command = child;
  }
  return command;
}

export function commandHelp(...names: string[]): string {
  let text = '';
  const root = createProgram(names, () => {}, {
    write(chunk) {
      text += chunk;
      return true;
    },
  });
  findCommand(root, names).outputHelp();
  return text;
}

/** Do not feed web arguments to Commander: only argv[0] can select a command. */
export async function runProgram(args: string[], output: Output = process.stdout): Promise<number | undefined> {
  const request = informationalRequest(args);
  const name = routeCommand(args);
  if (!name && !request) return undefined;
  if (request === 'version') {
    output.write(HARNESS_VERSION + '\n');
    return 0;
  }
  let code = 0;
  const root = createProgram(
    args,
    (result) => {
      code = result;
    },
    output,
  );
  const command = name ? findCommand(root, args) : root;
  if (request === 'help') {
    command.outputHelp();
    return 0;
  }
  try {
    await root.parseAsync(args, { from: 'user' });
    return code;
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error;
    if (error.exitCode === 0) return 0;
    const path =
      command === root ? 'po' : 'po ' + (command.parent === root ? '' : command.parent?.name() + ' ') + command.name();
    // Never echo user values or credentials from the parser's raw diagnostics.
    const message = cliText('cli.program.invalid', 'Invalid arguments for {command}.', { command: path });
    throw new Error(message + ' ' + helpHint(path), { cause: error });
  }
}
