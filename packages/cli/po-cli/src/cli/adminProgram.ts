import { Argument, Command, Option } from 'commander';

import { cliHost } from '../bin/hostBootstrap';
import { cliText } from './locale';

function adminGrammar(root: Command) {
  const host = root
    .command('host')
    .description(cliText('cli.host.description', 'Manage host registration, phone pairing and sessions'))
    .addHelpText(
      'after',
      cliText(
        'cli.host.notes',
        '\nExamples:\n  po host status\n  po host sessions\n  po host pair --transport lan\n\nEnvironment: PO_HOME selects the local Po home.\nExit codes: 0 success, 1 failed or missing session.\nRaw reverse proxies are unsupported. Use Private Relay or a configured tunnel.',
      ),
    );
  host.command('sessions [cursor]').description(cliText('cli.host.sessions', 'List a page of open sessions as JSON'));
  host
    .command('session <sessionId>')
    .description(cliText('cli.host.session', 'Show session details and generation as JSON'));
  host
    .command('close <sessionId> <generation>')
    .description(cliText('cli.host.close', 'Close only the generation returned by session (JSON)'));
  host.command('status').description(cliText('cli.host.status', 'Show cloud, transport and pairing status'));
  host
    .command('register')
    .description(cliText('cli.host.register', 'Link this host to Po Cloud without enabling remote access'))
    .option('--name <label>', cliText('cli.host.name', 'Host display name'))
    .option('--origin <https-origin>', cliText('cli.host.origin', 'Cloud HTTPS origin'));
  host
    .command('relay')
    .description(cliText('cli.host.relay', 'Enable or disable Private Relay'))
    .addArgument(new Argument('<state>').choices(['on', 'off']));
  host.command('unlink').description(cliText('cli.host.unlink', 'Unlink this host from Po Cloud'));
  host
    .command('pair')
    .description(cliText('cli.host.pair', 'Pair a phone interactively using Private Relay by default'))
    .addOption(new Option('--tunnel', cliText('cli.host.tunnel', 'Use the configured tunnel')).conflicts('transport'))
    .addOption(
      new Option('--transport <kind>', cliText('cli.host.transport', 'Choose the pairing transport')).choices([
        'relay',
        'tunnel',
        'lan',
      ]),
    );
  host
    .command('approve <approvalRef>')
    .description(cliText('cli.host.approve', 'Review a live request and confirm interactively'));
  host.command('deny <approvalRef>').description(cliText('cli.host.deny', 'Deny a live pairing request'));

  const db = root
    .command('db')
    .description(cliText('cli.db.description', 'Inspect and migrate the shared Po database'))
    .addHelpText(
      'after',
      cliText(
        'cli.db.notes',
        '\nExamples:\n  po db status --json\n  po db migrate --dry-run\n  po db gc --orphans\n\nEnvironment: PO_HOME selects the local Po home.\nExit codes: 0 success, 1 invalid arguments or database operation failed.',
      ),
    );
  const json = cliText('cli.db.json', 'Write a structured JSON report');
  db.command('status')
    .description(cliText('cli.db.status', 'Show namespaces, owners, schema versions, ledger rows and purge lag'))
    .option('--json', json);
  db.command('migrate')
    .description(cliText('cli.db.migrate', 'Choose exactly one of --dry-run and --apply'))
    .addOption(
      new Option(
        '--dry-run',
        cliText('cli.db.plan', 'Plan admitted migrations without writing to the database'),
      ).conflicts('apply'),
    )
    .option('--apply', cliText('cli.db.commit', 'Preflight all migrations, then commit each namespace separately'))
    .option('--json', json);
  db.command('prepare <package>')
    .description(
      cliText('cli.db.prepare', 'Compile your database.models entries for a package and print their SQL for review'),
    )
    .option('--json', json);
  db.command('approve <package> <digest>')
    .description(cliText('cli.db.approve', 'Use the prepared models with this digest on this host'))
    .option('--json', json);
  db.command('gc')
    .description(
      cliText(
        'cli.db.gc',
        'Find orphaned plugin rows. Dry run by default. Refuses an empty session list when rows reference sessions.',
      ),
    )
    .requiredOption('--orphans', cliText('cli.db.orphans', 'Find rows referencing sessions that no longer exist'))
    .option('--apply', cliText('cli.db.purge', 'Record purges for cleanup when each package next mounts'));
  return { host, db };
}

// Direct handler callers use the same grammar, with diagnostics routed through their own sanitized output.
export function parseAdmin(group: 'db' | 'host', args: string[]): Command {
  const root = new Command().exitOverride().configureOutput({ writeErr: () => {}, writeOut: () => {} });
  const parent = adminGrammar(root)[group];
  parent.parse(args, { from: 'user' });
  const leaf = parent.commands.find((command) => command.name() === args[0]);
  if (!leaf) throw new Error('Invalid command');
  return leaf;
}

export function addAdminCommands(root: Command, args: string[], finish: (code: number) => void): void {
  const { host, db } = adminGrammar(root);
  for (const command of host.commands)
    command.action(async () => {
      const { runHost } = await import('./commands/host');
      finish(await runHost(args.slice(1), cliHost.terminal, command));
    });
  for (const command of db.commands)
    command.action(async () => {
      const { runDb } = await import('./commands/db');
      finish(await runDb(args, undefined, undefined, undefined, command));
    });
}
