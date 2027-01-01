// Local checks only: nothing here opens an SSH connection or touches a real host.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { resolveConfig, ConfigError } from '../scripts/config.mjs';
import {
  buildInvocation,
  connectHelp,
  loadInstallId,
  main,
  remoteCommand,
  shellQuote,
  sshArgs,
} from '../scripts/deploy.mjs';

const projectDir = dirname(dirname(fileURLToPath(import.meta.url)));
const remoteScript = join(projectDir, 'scripts', 'remote.sh');
const baseEnv = { PO_VPS_SSH_TARGET: 'admin@203.0.113.7', PO_VPS_INSTALL_ID: '0f8c1d2e-aaaa-bbbb' };

void test('config applies pinned defaults', () => {
  const config = resolveConfig(baseEnv);
  assert.equal(config.serviceUser, 'po-agent');
  assert.equal(config.webPort, 7533);
  assert.equal(config.headlessPort, 7534);
  assert.match(config.poVersion, /^\d+\.\d+\.\d+/);
  assert.equal(config.sshPort, undefined);
});

void test('config rejects values that could change a remote command', () => {
  const bad = [
    { PO_VPS_SSH_TARGET: '-oProxyCommand=touch /tmp/x' },
    { PO_VPS_SSH_TARGET: 'admin@host;reboot' },
    { PO_VPS_SSH_TARGET: 'admin@host name' },
    { PO_VPS_SSH_TARGET: '$(id)@host' },
    { PO_VPS_PO_VERSION: 'latest' },
    { PO_VPS_PO_VERSION: '^0.0.0-alpha.170' },
    { PO_VPS_PO_WEB_VERSION: '1.2' },
    { PO_VPS_SERVICE_USER: 'root' },
    { PO_VPS_SERVICE_USER: 'Bad User' },
    { PO_VPS_WEB_PORT: '80' },
    { PO_VPS_WEB_PORT: '7534' },
    { PO_VPS_SSH_PORT: '22; id' },
    { PO_VPS_SSH_CONFIG: '/tmp/a\n-oProxyCommand=x' },
    { PO_VPS_INSTALL_ID: 'short' },
    { PO_VPS_INSTALL_ID: undefined },
  ];
  for (const override of bad) {
    assert.throws(() => resolveConfig({ ...baseEnv, ...override }), ConfigError, JSON.stringify(override));
  }
});

void test('connection help references SSH variables without logging their contents', () => {
  const config = resolveConfig({ ...baseEnv, PO_VPS_SSH_PORT: '2222', PO_VPS_SSH_CONFIG: '/private/config' });
  const help = connectHelp(config);
  assert.ok(!help.includes(config.sshTarget));
  assert.ok(!help.includes(config.sshConfig));
  assert.ok(help.includes('ssh -F "$PO_VPS_SSH_CONFIG" -p "$PO_VPS_SSH_PORT"'));
  assert.ok(help.includes('-- "$PO_VPS_SSH_TARGET"'));
});

void test('ssh uses strict host keys, batch mode and no forwarding of any kind', () => {
  const args = sshArgs(resolveConfig({ ...baseEnv, PO_VPS_SSH_PORT: '2222', PO_VPS_SSH_CONFIG: '/tmp/ssh_config' }));
  assert.deepEqual(args.slice(0, 2), ['-F', '/tmp/ssh_config']);
  const joined = args.join(' ');
  for (const option of [
    'BatchMode=yes',
    'StrictHostKeyChecking=yes',
    'ForwardAgent=no',
    'ForwardX11=no',
    'ClearAllForwardings=yes',
  ]) {
    assert.ok(joined.includes(`-o ${option}`), option);
  }
  assert.equal(args.at(-2), '--');
  assert.equal(args.at(-1), 'admin@203.0.113.7');
  assert.ok(joined.includes('-p 2222'));
  for (const flag of ['-A', '-L', '-R', '-D', '-X', '-Y']) assert.ok(!args.includes(flag), flag);
});

void test('shellQuote round-trips through a real shell', () => {
  for (const value of ['plain', "it's", 'a b', '$(echo no)', '`no`', 'x;y', 'line\nbreak']) {
    const out = spawnSync('sh', ['-c', `printf %s ${shellQuote(value)}`], { encoding: 'utf8' });
    assert.equal(out.stdout, value);
  }
});

void test('the remote command quotes every setting and runs the script from stdin', () => {
  const config = resolveConfig(baseEnv);
  const invocation = buildInvocation(config, 'install');
  assert.equal(invocation.command, 'ssh');
  const remote = remoteCommand(config, 'install');
  assert.match(remote, /sh -s -- 'install'$/);
  assert.match(remote, /'PO_SELFHOST_INSTALL_ID=0f8c1d2e-aaaa-bbbb'/);
  assert.match(remote, /sudo -n/);
  assert.equal(invocation.args.at(-1), remote);
});

void test('install id is created once, then reused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'po-vps-id-'));
  try {
    assert.throws(() => loadInstallId({}, dir, { create: false }), ConfigError);
    const first = loadInstallId({}, dir, { create: true });
    assert.equal(loadInstallId({}, dir, { create: true }), first);
    assert.equal(loadInstallId({}, dir, { create: false }), first);
    assert.equal(loadInstallId({ PO_VPS_INSTALL_ID: 'from-the-env-123' }, dir, { create: true }), 'from-the-env-123');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('purging data needs the installation id repeated, before any connection is made', async () => {
  const quiet = console.error;
  console.error = () => {};
  try {
    assert.equal(await main(['uninstall', '--purge-data'], baseEnv), 2);
    assert.equal(await main(['uninstall', '--purge-data', '--confirm', 'wrong-id-0000'], baseEnv), 2);
  } finally {
    console.error = quiet;
  }
});

void test('remote.sh parses as POSIX sh and runs the immutable release on loopback', () => {
  assert.equal(spawnSync('sh', ['-n', remoteScript]).status, 0);
  const script = readFileSync(remoteScript, 'utf8');
  assert.match(script, /^Environment=PO_IMMUTABLE_INSTALL=1$/m);
  assert.match(script, /--host 127\.0\.0\.1/);
  assert.ok(!script.includes('0.0.0.0'));
  assert.ok(
    !/NOPASSWD|usermod|adduser .*sudo|\bsudoers\b/.test(script),
    'must never grant the service user privileges',
  );
});

// The ownership check needs neither root nor Linux, so it can run against temp directories here.
const ownership = (setup, overrides = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'po-vps-host-'));
  const paths = { app: join(root, 'opt', 'po'), state: join(root, 'var', 'po'), unit: join(root, 'etc', 'po.service') };
  mkdirSync(dirname(paths.unit), { recursive: true });
  try {
    setup?.(paths);
    const result = spawnSync('sh', [remoteScript, 'ownership'], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        PO_SELFHOST_INSTALL_ID: '0f8c1d2e-aaaa-bbbb',
        PO_SELFHOST_USER: 'po-test-absent-user',
        PO_SELFHOST_APP_ROOT: paths.app,
        PO_SELFHOST_STATE_ROOT: paths.state,
        PO_SELFHOST_UNIT_PATH: paths.unit,
        ...overrides,
      },
    });
    return result;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};
const marker = (paths, text) => {
  mkdirSync(paths.state, { recursive: true });
  writeFileSync(join(paths.state, 'installation'), text);
};
const populate = (dir) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'something'), 'x');
};

void test('a clean host, or one with only empty directories, is accepted', () => {
  assert.equal(ownership().status, 0);
  assert.equal(
    ownership((p) => {
      mkdirSync(p.app, { recursive: true });
      mkdirSync(p.state, { recursive: true });
    }).status,
    0,
  );
});

void test('a host holding something this starter did not create is refused with exit 20', () => {
  assert.equal(ownership((p) => populate(p.app)).status, 20);
  assert.equal(ownership((p) => populate(p.state)).status, 20);
  assert.equal(ownership((p) => writeFileSync(p.unit, '[Unit]\n')).status, 20);
  // `nobody` exists on Linux and macOS: an existing account must never be adopted.
  assert.equal(ownership(undefined, { PO_SELFHOST_USER: 'nobody' }).status, 20);
});

void test('an installation marker is honored only for the same id and user', () => {
  const same = 'id=0f8c1d2e-aaaa-bbbb\nuser=po-test-absent-user\nlayout=1\n';
  assert.equal(
    ownership((p) => {
      marker(p, same);
      populate(p.app);
      writeFileSync(p.unit, 'x');
    }).status,
    0,
  );
  assert.equal(ownership((p) => marker(p, 'id=another-install-1\nuser=po-test-absent-user\n')).status, 20);
  assert.equal(ownership((p) => marker(p, 'id=0f8c1d2e-aaaa-bbbb\nuser=someone-else\n')).status, 20);
  assert.equal(ownership((p) => marker(p, '')).status, 20);
});

void test('remote.sh rejects a malformed installation id or the root user', () => {
  assert.equal(ownership(undefined, { PO_SELFHOST_INSTALL_ID: 'x; id' }).status, 1);
  assert.equal(ownership(undefined, { PO_SELFHOST_USER: 'root' }).status, 1);
});

// The stack itself, planned (not deployed) with the locally installed alchemy. Skipped before `npm ci`.
const alchemyBin = join(projectDir, 'node_modules', 'alchemy', 'bin', 'cli.js');
void test(
  'alchemy plans one Command.Exec without SSH and names the missing setting',
  { skip: !existsSync(alchemyBin) },
  () => {
    const root = mkdtempSync(join(tmpdir(), 'po-vps-plan-'));
    const home = join(root, 'home');
    const bin = join(root, 'bin');
    const sshCalled = join(bin, 'ssh-called');
    try {
      mkdirSync(home);
      mkdirSync(bin);
      writeFileSync(join(bin, 'ssh'), '#!/bin/sh\n: > "$(dirname "$0")/ssh-called"\nexit 1\n', { mode: 0o700 });
      for (const path of ['alchemy.run.ts', 'package.json', 'scripts']) {
        cpSync(join(projectDir, path), join(root, path), { recursive: true });
      }
      symlinkSync(join(projectDir, 'node_modules'), join(root, 'node_modules'), 'dir');
      const plan = (env) =>
        spawnSync(process.execPath, [alchemyBin, 'plan', '--no-input'], {
          cwd: root,
          encoding: 'utf8',
          env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, ...env },
        });
      const ok = plan({ PO_VPS_SSH_TARGET: 'admin@203.0.113.7' });
      assert.equal(ok.status, 0, ok.stderr || ok.stdout);
      assert.match(ok.stdout + ok.stderr, /Plan: .*create/);
      const missing = plan({});
      assert.notEqual(missing.status, 0);
      assert.match(missing.stdout + missing.stderr, /PO_VPS_SSH_TARGET/);
      assert.equal(existsSync(sshCalled), false, 'plan must not invoke SSH');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

void test('host wrapper uses current release, preserves collisions and removes only its own symlink', () => {
  const root = mkdtempSync(join(tmpdir(), 'po-wrapper-'));
  try {
    const source = readFileSync(remoteScript, 'utf8');
    const functions = source.slice(source.indexOf('install_wrapper()'), source.indexOf('do_install()'));
    const run = (action) => {
      const result = spawnSync(
        'sh',
        [
          '-ec',
          [
            'APP_ROOT=$PWD/app STATE_ROOT=$PWD/state BIN_ROOT=$PWD NODE_DIR=/usr/bin RUN_PATH=/usr/bin SVC_USER=po-test INSTALL_ID=abcdefgh',
            'install() { mkdir -p "$APP_ROOT/bin"; }',
            'chown() { test "$1" = root:root; }',
            'log() { :; }',
            functions,
            action,
          ].join('\n'),
        ],
        { cwd: root, encoding: 'utf8' },
      );
      assert.equal(result.status, 0, result.stderr);
    };
    const link = join(root, 'po-host');
    run('install_wrapper');
    run('install_wrapper');
    const wrapper = readFileSync(link, 'utf8');
    assert.match(wrapper, /runuser -u 'po-test'/u);
    assert.match(wrapper, /state\/home\/\.po/u);
    assert.match(wrapper, /current\/node_modules\/\.bin\/po' host "\$@"/u);
    run('remove_wrapper');
    assert.equal(existsSync(link), false);
    writeFileSync(link, 'unrelated');
    run('install_wrapper');
    assert.equal(readFileSync(link + '-abcdefgh', 'utf8'), wrapper);
    run('remove_wrapper');
    assert.equal(existsSync(link + '-abcdefgh'), false);
    assert.equal(readFileSync(link, 'utf8'), 'unrelated');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
