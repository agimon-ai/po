#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Command, Option } from 'commander';
const require = createRequire(import.meta.url);
const { version } = require('../../package.json');
/** @param {'cloudflare'|'vps'} provider @param {string|undefined} target @param {{plan?:boolean,yes?:boolean}} flags */
function deploy(provider, target, flags) {
  const cwd = process.cwd();
  const environment = process.env;
  const flag = flags.plan ? '--plan' : flags.yes ? '--yes' : undefined;
  const state = join(cwd, '.po-deploy', provider);
  for (const directory of [dirname(state), state]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
      throw new Error('Use a private, user-owned .po-deploy directory. Do not use symlinks.');
    }
  }
  try {
    writeFileSync(join(dirname(state), '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
  }

  const prefix = provider === 'vps' ? 'PO_VPS_' : 'PO_CF_';
  /** @type {Record<string, string | undefined>} */
  const env = {
    ...Object.fromEntries(Object.entries(environment).filter(([key]) => key.startsWith(prefix))),
    PATH: environment.PATH,
    HOME: environment.HOME,
    TMPDIR: environment.TMPDIR,
    SSH_AUTH_SOCK: provider === 'vps' ? environment.SSH_AUTH_SOCK : undefined,
    CLOUDFLARE_ACCOUNT_ID: environment.CLOUDFLARE_ACCOUNT_ID,
    CLOUDFLARE_API_TOKEN: provider === 'cloudflare' && flag !== '--plan' ? environment.CLOUDFLARE_API_TOKEN : undefined,
    PO_VPS_STATE_DIR: state,
  };
  if (target) env.PO_VPS_SSH_TARGET = target;
  if (env.PO_VPS_SSH_CONFIG) env.PO_VPS_SSH_CONFIG = resolve(cwd, env.PO_VPS_SSH_CONFIG);
  if (flag === '--plan') delete env.PO_CF_SECRETS_FILE;
  const stack = fileURLToPath(new URL(`../../dist/stacks/${provider}/alchemy.run.mjs`, import.meta.url));
  const destination = provider === 'vps' ? env.PO_VPS_SSH_TARGET : env.PO_CF_INSTALL_ID && `po-${env.PO_CF_INSTALL_ID}`;
  if (destination) process.stdout.write(`Target: ${provider} ${JSON.stringify(destination)}\n`);
  const alchemy = join(dirname(require.resolve('alchemy')), '../bin/cli.js');
  const command = flag === '--plan' ? 'plan' : 'deploy';
  const options = flag === '--yes' ? ['--yes', '--no-input'] : flag === '--plan' ? ['--no-input'] : [];
  const child = spawnSync(process.execPath, [alchemy, command, '--config', stack, '--stage', 'po', ...options], {
    cwd: state,
    env,
    stdio: 'inherit',
  });
  if (child.error) throw child.error;
  return child.status ?? 1;
}

const program = new Command('po-deploy')
  .description('Deploy from a dedicated directory. Alchemy asks before applying by default.')
  .enablePositionalOptions()
  .configureOutput({ writeErr: () => process.stderr.write('Invalid arguments. Use po-deploy --help.\n') });
const cloud = program.command('cloudflare').description('Deploy a Cloudflare Worker.');
const vps = program.command('vps [user@host]').description('Deploy to a VPS over SSH.');
for (const command of [cloud, vps]) {
  command
    .helpGroup('Providers:')
    .addOption(new Option('--plan', 'Preview changes without applying.').conflicts('yes'))
    .option('--yes', 'Apply without prompting for approval.');
}
for (const command of [program, ...program.commands]) {
  command
    .version(version)
    .option('-v', 'Print version.')
    .on('option:v', () => {
      process.stdout.write(version + '\n');
      process.exit(0);
    })
    .addHelpText(
      'after',
      '\nExamples:\n  po-deploy cloudflare --plan\n  po-deploy vps operator@example.org --plan\nEnvironment: PO_CF_* and CLOUDFLARE_ACCOUNT_ID for Cloudflare, PO_VPS_* for SSH. See README for credentials.\nExit codes: 0 success, 1 invalid input or setup failure, otherwise Alchemy status.',
    );
}
program.action(() => program.help());
cloud.action((flags) => {
  process.exitCode = deploy('cloudflare', undefined, flags);
});
vps.action((target, flags) => {
  if (target?.startsWith('-')) vps.error('Invalid host');
  process.exitCode = deploy('vps', target, flags);
});
try {
  program.parse();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : 'Deployment failed.'}\n`);
  process.exitCode = 1;
}
