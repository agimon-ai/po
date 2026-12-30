import { parsePoLogLevel, type PoLogLevel } from '@agimon-ai/po-contract/observability';
import { Command, CommanderError } from 'commander';

export interface ServeOptions {
  port: number;
  host: string;
  assetsDir?: string;
  /** Client-neutral headless HTTP/WebSocket endpoint. Naming one stops the presentation server from starting its own. */
  headlessUrl?: string;
  /** Credential forwarded to the headless endpoint. Naming one stops the presentation server from starting its own. */
  headlessToken?: string;
  /** Port for the headless server this process starts itself. Ignored when it attaches to one. */
  headlessPort?: number;
  /** Per-launch Po Cloud proxy key from `PO_WEB_CLOUD_KEY`. Absent disables the cloud host. */
  cloudKey?: string;
  /** Minimum log level override forwarded to the headless server. */
  logLevel?: PoLogLevel;
  help: boolean;
  version: boolean;
}

const DEFAULT_PORT = 7533;
const DEFAULT_HEADLESS_PORT = 7534;
const DEFAULT_HOST = '127.0.0.1';
/** Environment variable Desktop sets to the per-launch Po Cloud proxy key; never a flag, so it stays out of `ps`. */
export const CLOUD_KEY_ENV = 'PO_WEB_CLOUD_KEY';

function requireValue(flag: string, value: string | undefined): string {
  if (value === undefined || value === '' || value.startsWith('--')) throw new Error(`${flag} needs a value.`);
  return value;
}

function parsePort(flag: string, raw: string): number {
  const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`${flag} expects a port number, received "${raw}".`);
  }
  return parsed;
}

function parseLogLevelOption(raw: string): PoLogLevel {
  const parsed = parsePoLogLevel(raw);
  if (parsed === undefined) {
    throw new Error(`--log-level expects one of trace, debug, info, warn, error, fatal, none, received "${raw}".`);
  }
  return parsed;
}

function serveProgram() {
  const value = (flag: string) => (raw: string) => requireValue(flag, raw);
  return new Command('po-web')
    .exitOverride()
    .configureOutput({ writeErr: () => {}, writeOut: () => {} })
    .helpOption(false)
    .description(
      'Serve the Po web console. Start a local po-server unless --headless-url or --headless-token selects an existing backend.',
    )
    .optionsGroup('Web listener:')
    .option('--host <address>', 'Bind address', value('--host'), DEFAULT_HOST)
    .option('--port <number>', 'HTTP port (default: 7533)', value('--port'))
    .option('--assets-dir <path>', 'Override the built SPA directory', value('--assets-dir'))
    .option('--assets <path>', 'Alias for --assets-dir', value('--assets'))
    .optionsGroup('Backend:')
    .option('--headless-port <number>', 'Local server port (default: 7534)', value('--headless-port'))
    .option('--headless-url <url>', 'Attach to an existing endpoint', value('--headless-url'))
    .option('--headless-token <token>', 'Forward a private credential to the endpoint', value('--headless-token'))
    .optionsGroup('General:')
    .option('--environment <name>', 'Use <checkout>/.po/<name>', value('--environment'))
    .option('--log-level <level>', 'Minimum level: trace, debug, info, warn, error, fatal, none', value('--log-level'))
    .option('-h, --help', 'Show this help')
    .option('-v, --version', 'Show the package version')
    .option('-V', 'Alias for --version');
}

export function parseServeOptions(
  argv: readonly string[],
  defaults: Pick<Partial<ServeOptions>, 'port' | 'headlessPort' | 'cloudKey'> = {},
): ServeOptions {
  const program = serveProgram();
  try {
    const { operands, unknown } = program.parseOptions([...argv]);
    const invalid = operands[0] ?? unknown[0];
    if (invalid !== undefined) {
      const name = invalid.split('=', 1)[0];
      if (!operands.length && name === '--test') throw new Error('--test was removed. Use --environment test instead.');
      throw new Error(`Unknown option "${name}".`);
    }
  } catch (error) {
    if (error instanceof CommanderError && error.code === 'commander.optionMissingArgument') {
      throw new Error(`${argv.at(-1)} needs a value.`);
    }
    throw error;
  }
  const { port, host, assets, assetsDir, headlessUrl, headlessToken, headlessPort, logLevel, help, version, V } =
    program.opts<{
      host: string;
      port?: string;
      assets?: string;
      assetsDir?: string;
      headlessUrl?: string;
      headlessToken?: string;
      headlessPort?: string;
      logLevel?: string;
      help?: boolean;
      version?: boolean;
      V?: boolean;
    }>();
  return {
    port: port === undefined ? (defaults.port ?? DEFAULT_PORT) : parsePort('--port', port),
    host,
    assetsDir: assetsDir ?? assets,
    headlessUrl,
    headlessToken,
    headlessPort:
      headlessPort === undefined
        ? (defaults.headlessPort ?? DEFAULT_HEADLESS_PORT)
        : parsePort('--headless-port', headlessPort),
    ...(defaults.cloudKey ? { cloudKey: defaults.cloudKey } : {}),
    ...(logLevel === undefined ? {} : { logLevel: parseLogLevelOption(logLevel) }),
    help: help ?? false,
    version: version ?? V ?? false,
  };
}

export function serveHelp(): string {
  return `${serveProgram().helpInformation()}
Examples:
  po-web --environment dev --port 8100
  po-web --headless-url http://127.0.0.1:9000

Environment:
  PO_HOME       Po home containing config.yaml
  PO_LOG_LEVEL  Minimum log level unless --log-level is supplied

Listener defaults: dev 7633/7634, test 7733/7734, staging 7833/7834.
The selected home config.yaml can override these defaults. Named ports must
be nonzero and available. Otherwise a busy default backend port can move.

Exit codes: 0 for help, version or clean shutdown; 1 for startup errors.
`;
}
