import { PO_LOG_LEVELS, parsePoLogLevel, type PoLogLevel } from '@agimon-ai/po-contract/observability';
import { Command, CommanderError, Option } from 'commander';

import type { ServeOptions } from '../../builders/server/types';
import { cliText } from '../locale';
export type { ServeOptions } from '../../builders/server/types';
const TOKEN_FILE_OPTION = '--auth-token-file';
const CONTAINED_OPTION = '--contained';

const WORKSPACE_ID_OPTION = '--workspace-id';
const DEFAULT_WEB_PORT = 7533;
const DEFAULT_SESSION_NAME = 'untitled';

export const SERVE_USAGE = 'po-server --auth-token-file <file> [options] [-- <po options>]';

function serverProgram() {
  const program = new Command('po-server')
    .exitOverride()
    .configureOutput({ writeErr: () => {}, writeOut: () => {} })
    .usage(SERVE_USAGE.slice('po-server '.length))
    .description('Serve the Po protocol. Arguments after -- go to the launch session.')
    .helpOption(false)
    .option('-h, --help', 'Show server help')
    .option('-v, --version', 'Print the Po CLI version')
    .addOption(new Option('-V').hideHelp())
    .option('--no-session', 'Do not start a session')
    .option('--safe-mode', 'Start in Safe Mode')
    .option('--contained', 'Run a contained workspace')
    .option('--web [port]', 'Listen on port 1..65535 (default: 7533)', (value) => {
      const port = Number(value);
      if (!/^\d+$/u.test(value) || port < 1 || port > 65535)
        throw new Error(
          cliText('cli.error.serverPort', '{value1} expects a port number, received "{value2}".', {
            value1: '--web',
            value2: value,
          }),
        );
      return port;
    });
  for (const [flags, description] of [
    ['--auth-token-file <file>', 'Read the protocol token from this required file'],
    ['--name <name>', 'Launch session name (default: untitled)'],
    ['--session-id <id>', 'Launch session identifier without /'],
    ['--workspace-id <id>', 'Workspace identifier for --contained'],
    ['--host <address>', 'Listen address'],
    ['--log-level <level>', 'Log verbosity: ' + PO_LOG_LEVELS.join(', ')],
  ] as const) {
    const option = new Option(flags, description);
    program.addOption(
      option.argParser((value) => {
        if (value.startsWith('-')) throw missingValue(option.long!);
        if (option.long === '--session-id' && value.includes('/'))
          throw new Error(
            cliText('cli.error.serverSessionId', '{value1} must not contain "/".', { value1: option.long }),
          );
        if (option.long === '--log-level') {
          const parsed = parsePoLogLevel(value);
          if (parsed === undefined)
            throw new Error(
              `Invalid --log-level value: ${JSON.stringify(value)}. Expected one of ${PO_LOG_LEVELS.join(', ')}.`,
            );
          return parsed;
        }
        return value;
      }),
    );
  }
  return program;
}

function missingValue(flag: string) {
  return new Error(cliText('cli.error.missingValuePeriod', '{value1} requires a value.', { value1: flag }));
}

export function serverInformation(argv: readonly string[], version: string): string | undefined {
  for (const arg of argv) {
    if (arg === '--') break;
    if (arg === '--help' || arg === '-h')
      return (
        serverProgram().helpInformation() +
        `
Example: po-server --auth-token-file ./token --web 7533 -- --preset local
Environment: PO_HOME selects the Po home directory.
Exit codes: 0 success, 1 startup failure.
`
      );
    if (arg === '--version' || arg === '-v' || arg === '-V') return version + '\n';
  }
  return undefined;
}

export function parseServeOptions(argv: readonly string[]): ServeOptions {
  const boundary = argv.indexOf('--');
  const own = boundary < 0 ? argv : argv.slice(0, boundary);
  const launchArgs = boundary < 0 ? [] : argv.slice(boundary + 1);
  const program = serverProgram();
  try {
    program.parse(own, { from: 'user' });
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error;
    if (error.code === 'commander.optionMissingArgument') throw missingValue(own.at(-1)!);
    const flag = error.message.match(/unknown option '([^']+)'/u)?.[1] ?? program.args[0] ?? own[0] ?? '';
    throw new Error(
      cliText('cli.error.serverUnknownOption', 'Unknown option {value1}. Usage: {value2}', {
        value1: flag.split('=')[0]!,
        value2: SERVE_USAGE,
      }),
    );
  }
  const {
    authTokenFile: tokenFile,
    session,
    web,
    name: sessionName,
    sessionId,
    workspaceId,
    contained,
    safeMode,
    host,
    logLevel,
  } = program.opts<{
    authTokenFile?: string;
    session?: boolean;
    web?: true | number;
    name?: string;
    sessionId?: string;
    workspaceId?: string;
    contained?: boolean;
    safeMode?: boolean;
    host?: string;
    logLevel?: PoLogLevel;
  }>();
  const webPort = typeof web === 'number' ? web : DEFAULT_WEB_PORT;
  const noSession = session === false;
  if (!tokenFile)
    throw new Error(
      cliText('cli.error.serverRequiredOption', '{value1} is required. Usage: {value2}', {
        value1: TOKEN_FILE_OPTION,
        value2: SERVE_USAGE,
      }),
    );
  if (workspaceId !== undefined && !contained)
    throw new Error(
      cliText('cli.error.serverContainedOption', '{value1} is only valid with {value2}. Usage: {value3}', {
        value1: WORKSPACE_ID_OPTION,
        value2: CONTAINED_OPTION,
        value3: SERVE_USAGE,
      }),
    );
  return {
    ...(noSession ? { noSession: true } : {}),
    ...(contained ? { contained: true } : {}),
    ...(safeMode ? { safeMode: true } : {}),
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(host === undefined ? {} : { host }),
    ...(logLevel === undefined ? {} : { logLevel }),
    tokenFile,
    launchArgs,
    webPort,
    sessionName: sessionName ?? DEFAULT_SESSION_NAME,
    sessionId,
  };
}
