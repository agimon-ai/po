// Runs from your machine. Sends scripts/remote.sh to the VPS over OpenSSH and runs it there as root.
// Alchemy calls `install` through Command.Exec; the other modes are for you (see README.md).
//
//   node scripts/deploy.mjs install      converge the VPS to the configured release
//   node scripts/deploy.mjs preflight    check the VPS and installation ownership, change nothing
//   node scripts/deploy.mjs uninstall [--purge-data --confirm <install-id>]

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { ConfigError, resolveConfig } from './config.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const projectDir = resolve(here, '..');
const remoteScript = join(here, 'remote.sh');

export const shellQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

// Strict host key checking means the host must already be in known_hosts: verify its
// fingerprint once with a normal `ssh` login. No agent, X11 or port forwarding is ever requested.
export const sshArgs = (config) => [
  ...(config.sshConfig ? ['-F', config.sshConfig] : []),
  '-T',
  '-o',
  'BatchMode=yes',
  '-o',
  'StrictHostKeyChecking=yes',
  '-o',
  'ForwardAgent=no',
  '-o',
  'ForwardX11=no',
  '-o',
  'ClearAllForwardings=yes',
  '-o',
  'ConnectTimeout=15',
  '-o',
  'ServerAliveInterval=15',
  ...(config.sshPort ? ['-p', String(config.sshPort)] : []),
  '--',
  config.sshTarget,
];

export const remoteEnv = (config, extra = {}) => ({
  PO_SELFHOST_INSTALL_ID: config.installId,
  PO_SELFHOST_USER: config.serviceUser,
  PO_SELFHOST_PO_VERSION: config.poVersion,
  PO_SELFHOST_WEB_VERSION: config.poWebVersion,
  PO_SELFHOST_WEB_PORT: String(config.webPort),
  PO_SELFHOST_HEADLESS_PORT: String(config.headlessPort),
  ...extra,
});

// The script arrives on stdin, so nothing from this machine is interpolated into the script itself.
export const remoteCommand = (config, mode, extraEnv = {}) => {
  const assignments = Object.entries(remoteEnv(config, extraEnv))
    .map(([key, value]) => shellQuote(`${key}=${value}`))
    .join(' ');
  return [
    `if [ "$(id -u)" = 0 ]; then SUDO=''; else SUDO='sudo -n'; fi;`,
    `exec $SUDO env ${assignments} sh -s -- ${shellQuote(mode)}`,
  ].join(' ');
};

export const buildInvocation = (config, mode, extraEnv = {}) => ({
  command: 'ssh',
  args: [...sshArgs(config), remoteCommand(config, mode, extraEnv)],
});

export const loadInstallId = (env, directory, { create }) => {
  if (env.PO_VPS_INSTALL_ID) return env.PO_VPS_INSTALL_ID;
  const file = join(directory, '.po-selfhost', 'install-id');
  if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  if (!create) {
    throw new ConfigError(
      `No installation id at ${file}. Set PO_VPS_INSTALL_ID to the id shown by: ssh <host> cat /var/lib/po-selfhost/installation`,
    );
  }
  mkdirSync(dirname(file), { recursive: true });
  const id = randomUUID();
  writeFileSync(file, `${id}\n`, { mode: 0o600 });
  return id;
};

const run = (invocation, script) =>
  new Promise((resolveRun, rejectRun) => {
    const child = spawn(invocation.command, invocation.args, { stdio: ['pipe', 'inherit', 'inherit'] });
    child.on('error', rejectRun);
    child.on('close', (code, signal) => resolveRun(signal ? 1 : (code ?? 1)));
    child.stdin.on('error', (error) => {
      // SSH can close stdin on early exit. The close event reports the remote failure.
      if (error.code !== 'EPIPE') rejectRun(error);
    });
    child.stdin.end(script);
  });

export const connectHelp = (config) => {
  const configFile = config.sshConfig ? ' -F "$PO_VPS_SSH_CONFIG"' : '';
  const port = config.sshPort ? ' -p "$PO_VPS_SSH_PORT"' : '';
  return [
    '',
    `Po is running on the VPS and listens on 127.0.0.1 only.`,
    'On the VPS, run the sudo host controls command printed above. Use register to link, then pair to add a phone.',
    'With the deployment environment loaded, open a loopback tunnel with the same web port at both ends, then browse the local address:',
    `  ssh${configFile}${port} -N -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes -L 127.0.0.1:${config.webPort}:127.0.0.1:${config.webPort} -- "$PO_VPS_SSH_TARGET"`,
    `  http://127.0.0.1:${config.webPort}`,
    '',
  ].join('\n');
};

export const main = async (argv, env = process.env) => {
  const [mode, ...flags] = argv;
  if (!['install', 'preflight', 'uninstall'].includes(mode)) {
    console.error(
      'usage: node scripts/deploy.mjs install | preflight | uninstall [--purge-data --confirm <install-id>]',
    );
    return 2;
  }
  try {
    const installId = loadInstallId(env, env.PO_VPS_STATE_DIR || projectDir, { create: mode !== 'uninstall' });
    const config = resolveConfig({ ...env, PO_VPS_INSTALL_ID: installId });
    const extraEnv = {};
    if (mode === 'uninstall' && flags.includes('--purge-data')) {
      const confirmed = flags[flags.indexOf('--confirm') + 1];
      if (flags.indexOf('--confirm') < 0 || confirmed !== config.installId) {
        throw new ConfigError(
          `--purge-data deletes all Po data on the host. Repeat with: --confirm ${config.installId}`,
        );
      }
      extraEnv.PO_SELFHOST_PURGE = '1';
    }
    const code = await run(buildInvocation(config, mode, extraEnv), readFileSync(remoteScript));
    if (code === 0 && mode === 'install') console.log(connectHelp(config));
    if (code === 20)
      console.error('The host was left unchanged: it already holds something this starter does not own.');
    return code;
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`po-selfhost: ${error.message}`);
      return 2;
    }
    throw error;
  }
};

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
