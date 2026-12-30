/** First-token routing only. Never interpret a web option value as a command. */
export const KNOWN_COMMANDS = ['init', 'sync', 'api-export', 'doctor', 'install-pi', 'db', 'host', 'version'] as const;

export type KnownCommand = (typeof KNOWN_COMMANDS)[number];

const HELP_FLAGS = ['--help', '-h'];
const VERSION_FLAGS = ['--version', '-v', '-V'];
/** Everything after this belongs to a provider or to Pi, never to po. */
const PASSTHROUGH_SEPARATOR = '--';

/**
 * The named subcommand, or undefined for web and harness requests.
 *
 * Reads argv[0] only. A token later in the line is a flag value or prompt text,
 * never a command, so scanning further would let `po --profile sync` look
 * like a sync.
 */
export function routeCommand(args: readonly string[]): KnownCommand | undefined {
  const first = args[0];
  return first !== undefined && (KNOWN_COMMANDS as readonly string[]).includes(first)
    ? (first as KnownCommand)
    : undefined;
}

/**
 * Whether this run asks for help or a version, before the passthrough boundary.
 *
 * The scan stops at the first bare `--` so a provider's own `--help` reaches
 * the provider rather than printing po's help and exiting.
 */
export function informationalRequest(args: readonly string[]): 'help' | 'version' | undefined {
  for (const argument of args) {
    if (argument === PASSTHROUGH_SEPARATOR) return undefined;
    if (HELP_FLAGS.includes(argument)) return 'help';
    if (VERSION_FLAGS.includes(argument)) return 'version';
  }
  return undefined;
}

/** Convenience for a subcommand that only needs to know whether to print help. */
export function wantsHelp(args: readonly string[]): boolean {
  return informationalRequest(args) === 'help';
}
