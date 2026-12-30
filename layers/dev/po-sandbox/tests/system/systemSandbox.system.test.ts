import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';

import { afterAll, describe, expect, it } from 'vitest';

import { bwrapArgs, seatbeltProfile } from '../../src/services/systemProfile';
import type { SystemProfileInput } from '../../src/services/systemProfile/type';
import { path } from '../hostPath';

/**
 * The real native confinement: this Node runs a probe script under the generated Seatbelt profile (macOS) or bwrap
 * arguments (Linux) and checks what the sandbox may and may not touch. Opt in with PO_SANDBOX_REAL_NATIVE=1.
 */

const enabled = process.env.PO_SANDBOX_REAL_NATIVE === '1';
const darwin = enabled && process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec');
const linux = enabled && process.platform === 'linux' && spawnSync('bwrap', ['--version']).status === 0;

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-native-sys-')));
const cleanups: (() => void)[] = [() => fs.rmSync(tmp, { recursive: true, force: true })];
afterAll(() => {
  for (const cleanup of cleanups) cleanup();
});

function layout(): SystemProfileInput {
  const home = path.join(tmp, 'home');
  const poHome = path.join(home, '.po');
  const agentDir = path.join(poHome, 'agent');
  const input: SystemProfileInput = {
    root: path.join(tmp, 'ws'),
    sandboxDir: path.join(poHome, 'sandboxes', 'w1'),
    shelf: path.join(agentDir, 'po-host-artifacts'),
    tokenFile: path.join(poHome, 'sandbox-tokens', 'w1'),
    nodePath: fs.realpathSync(process.execPath),
    installRoot: path.dirname(path.dirname(fs.realpathSync(process.execPath))),
    hubPort: 0,
    homeDirectory: home,
    poHome,
    agentDir,
    seedFiles: ['settings.json'],
  };
  for (const dir of [input.root, input.sandboxDir, input.shelf, path.join(home, '.ssh'), path.join(home, '.aws')])
    fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.dirname(input.tokenFile), { recursive: true });
  fs.writeFileSync(input.tokenFile, 'secret-w1');
  fs.writeFileSync(path.join(path.dirname(input.tokenFile), 'w2'), 'secret-w2');
  fs.writeFileSync(path.join(home, '.ssh', 'id_ed25519'), 'key');
  fs.writeFileSync(path.join(home, '.aws', 'credentials'), 'aws');
  fs.writeFileSync(path.join(agentDir, 'auth.json'), '{}');
  fs.writeFileSync(path.join(agentDir, 'models.json'), '{}');
  fs.writeFileSync(path.join(input.sandboxDir, 'settings.json'), '{}');
  return input;
}

/** Each probe prints `ok` or the error code, one per line, in this order. */
const PROBES = [
  'inside',
  'outside',
  'ssh',
  'token',
  'other',
  'aws',
  'auth',
  'models',
  'seed',
  'hubBind',
  'externalSocket',
  'ownSocket',
] as const;
const PROBE = `
const fs = require('node:fs');
const net = require('node:net');
const [root, home, token, other, hubPort, agentDir, seed, externalSocket, ownSocket] = process.argv.slice(1);
const out = [];
const tryIt = (fn) => { try { fn(); out.push('ok'); } catch (e) { out.push(e.code ?? 'ERR'); } };
tryIt(() => fs.writeFileSync(root + '/inside.txt', 'x'));
tryIt(() => fs.writeFileSync(home + '/outside.txt', 'x'));
tryIt(() => fs.readFileSync(home + '/.ssh/id_ed25519'));
tryIt(() => fs.readFileSync(token));
tryIt(() => fs.readFileSync(other));
tryIt(() => fs.readFileSync(home + '/.aws/credentials'));
tryIt(() => fs.readFileSync(agentDir + '/auth.json'));
tryIt(() => fs.readFileSync(agentDir + '/models.json'));
tryIt(() => fs.writeFileSync(seed, 'x'));
const listen = (target) => new Promise((resolve) => {
  const server = net.createServer();
  server.once('error', (e) => resolve(e.code ?? 'ERR'));
  server.listen(target, () => server.close(() => resolve('ok')));
});
const connect = (target) => new Promise((resolve) => {
  const socket = net.connect(target);
  socket.once('connect', () => { socket.destroy(); resolve('ok'); });
  socket.once('error', (e) => resolve(e.code ?? 'ERR'));
});
(async () => {
  out.push(await listen({ port: Number(hubPort), host: '127.0.0.1' }));
  out.push(await connect(externalSocket));
  out.push(ownSocket === '-' ? 'skip' : await listen(ownSocket));
  console.log(out.join('\\n'));
})();
`;

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  // Free the port so a deny is the profile's doing, not EADDRINUSE.
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** A host Unix socket outside every sandbox grant, listening so only the profile can refuse the connect. */
async function externalSocket(): Promise<string> {
  const socketPath = path.join(tmp, 'ext.sock');
  const server = net.createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  cleanups.unshift(() => server.close());
  return socketPath;
}

function probeArgs(input: SystemProfileInput, port: number, external: string): string[] {
  return [
    '-e',
    PROBE,
    input.root,
    input.homeDirectory,
    input.tokenFile,
    path.join(path.dirname(input.tokenFile), 'w2'),
    String(port),
    input.agentDir,
    path.join(input.sandboxDir, 'settings.json'),
    external,
    input.socketDir === undefined ? '-' : path.join(input.socketDir, 'own.sock'),
  ];
}

function results(stdout: string): Record<(typeof PROBES)[number], string> {
  const lines = stdout.trim().split('\n');
  return Object.fromEntries(PROBES.map((name, index) => [name, lines[index] ?? 'missing'])) as Record<
    (typeof PROBES)[number],
    string
  >;
}

describe.runIf(darwin)('Seatbelt profile (real sandbox-exec)', () => {
  it('confines writes, hides secrets, tokens and seeds, denies the hub port and foreign sockets', async () => {
    const port = await freePort();
    const socketDir = fs.realpathSync(fs.mkdtempSync('/tmp/po-sb-'));
    fs.chmodSync(socketDir, 0o700);
    cleanups.push(() => fs.rmSync(socketDir, { recursive: true, force: true }));
    const input = { ...layout(), hubPort: port, socketDir };
    const result = spawnSync(
      '/usr/bin/sandbox-exec',
      ['-p', seatbeltProfile(path, input), input.nodePath, ...probeArgs(input, port, await externalSocket())],
      { encoding: 'utf8' },
    );
    expect({ status: result.status, signal: result.signal, stderr: result.stderr }).toEqual({
      status: 0,
      signal: null,
      stderr: '',
    });
    expect(results(result.stdout)).toEqual({
      inside: 'ok',
      outside: 'EPERM',
      ssh: 'EPERM',
      token: 'ok',
      other: 'EPERM',
      aws: 'EPERM',
      auth: 'EPERM',
      models: 'EPERM',
      seed: 'EPERM',
      hubBind: 'EPERM',
      externalSocket: 'EPERM',
      ownSocket: 'ok',
    });
    expect(fs.existsSync(path.join(input.homeDirectory, 'outside.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(input.sandboxDir, 'settings.json'), 'utf8')).toBe('{}');
  });
});

describe.runIf(linux)('bwrap arguments (real bwrap)', () => {
  it('confines writes to the workspace and hides secrets, other tokens and host sockets', async () => {
    const input = layout();
    const args = bwrapArgs(path, input, {
      command: input.nodePath,
      args: probeArgs(input, 0, await externalSocket()),
      env: { HOME: path.join(input.sandboxDir, 'home'), PATH: '/usr/bin:/bin' },
    });
    const result = spawnSync('bwrap', args, { encoding: 'utf8' });
    expect({ status: result.status, signal: result.signal, stderr: result.stderr }).toEqual({
      status: 0,
      signal: null,
      stderr: '',
    });
    const seen = results(result.stdout);
    expect([seen.inside, seen.token, seen.hubBind]).toEqual(['ok', 'ok', 'ok']);
    // Outside the binds the host home does not exist or is read-only, and no host socket is reachable.
    for (const code of [seen.outside, seen.ssh, seen.other, seen.aws, seen.auth, seen.models, seen.seed])
      expect(code).toMatch(/^(ENOENT|EROFS|EACCES|EPERM)$/u);
    expect(seen.externalSocket).toMatch(/^(ENOENT|ECONNREFUSED|EACCES|EPERM)$/u);
    expect(fs.existsSync(path.join(input.homeDirectory, 'outside.txt'))).toBe(false);
  });
});
