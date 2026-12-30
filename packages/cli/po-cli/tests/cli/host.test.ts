import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { poProtocol } from '@agimon-ai/po-transport';
import { qrMatrix } from '@agimon-ai/po-web-components/qrMatrix';
import { it, expect, vi } from 'vitest';

import { serveHeadlessServer } from '../../src/builders/server/headlessServer';
import { publishHostControl, readHostControl } from '../../src/builders/server/hostControlDescriptor';
import { executeHost, runHost } from '../../src/cli/commands/host';
import { daemonClient } from '../../src/cli/commands/host/daemonClient';
import { terminal, terminalQr } from '../../src/cli/commands/host/presenter';

const token = 'a'.repeat(64);
it('publishes private boot-scoped control, rejects unsafe paths and limits actual HTTP access', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-control-'));
  const directory = path.join(root, 'server');
  const file = path.join(directory, 'host-control.json');
  const hub = createHeadlessHub({
    platform: createNodePlatform(),
    manager: {} as never,
    readGitStatus: async () => undefined,
  });
  const dispatch = vi
    .spyOn(hub, 'requestApi')
    .mockImplementation(async (_scope, _name, req) =>
      Response.json({ path: new URL(req.url).pathname, secret: req.headers.get('x-po-host-control') }),
    );
  const server = await serveHeadlessServer({
    protocol: poProtocol,
    headlessHub: hub,
    port: 0,
    token: 'attach',
    hostControlToken: token,
  });
  try {
    const descriptor = { port: Number(new URL(server.url).port), hostControlToken: token, bootId: 'old' };
    const old = await publishHostControl(fs, directory, descriptor);
    const current = await publishHostControl(fs, directory, { ...descriptor, bootId: 'new' });
    await old();
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect((await readHostControl(fs, directory)).bootId).toBe('new');
    const client = await daemonClient({ PI_CODING_AGENT_DIR: root });
    expect(await client('relay/state')).toEqual({ path: '/relay/state', secret: null });
    const headers = { 'x-po-host-control': token };
    for (const route of ['/api/sessions', '/api/health', '/api/remote-other'])
      expect((await fetch(server.url + route, { headers })).status).toBe(401);
    for (const name of ['forwarded', 'x-forwarded-for', 'x-po-token', 'x-po-host-control'])
      expect(
        (await fetch(server.url + '/api/remote/relay/state', { headers: { ...headers, [name]: 'invalid' } })).status,
      ).toBe(401);
    expect(dispatch).toHaveBeenCalledOnce();
    await current();
    await fs.symlink('target', file);
    await expect(publishHostControl(fs, directory, descriptor)).rejects.toThrow('Unsafe');
    await fs.unlink(file);
    await fs.chmod(directory, 0o777);
    await expect(publishHostControl(fs, directory, descriptor)).rejects.toThrow('private');
  } finally {
    await server.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('reconstructs QR modules from half blocks without DOM or color and suppresses narrow output', () => {
  const text = 'https://example.test/pair#cc=1';
  const matrix = qrMatrix(text);
  const lines = terminalQr(text, 200).split('\n');
  expect(
    matrix.map((row, y) => row.map((_, x) => (y % 2 ? '▄█' : '▀█').includes(lines[2 + Math.floor(y / 2)]![x + 4]!))),
  ).toEqual(matrix);
  expect(terminalQr(text, 20)).toBe('');
});
const pending = {
  approvalRef: 'pair_relay_boot_1',
  approvalRemainingMs: 180000,
  transport: 'relay',
  invitationGeneration: 1,
  comparisonCode: '123456',
  commitmentBound: true,
  userAgent: 'Phone\x1b',
  edgeIp: '192.0.2.1',
  accountProofStatus: 'not_required',
  expiresAt: new Date(Date.now() + 180000).toISOString(),
};
function fixture() {
  const print = vi.fn();
  const ask = vi.fn(async (_text: string) => 'a');
  const hide = vi.fn();
  const io = { print, ask, interactive: true, qr: () => '', showInvitation: () => hide };
  const requests: string[] = [];
  const replies: unknown[] = [];
  const request = async <T>(route: string) => {
    requests.push(route);
    if (!replies.length) throw new Error('Unexpected call');
    return replies.shift() as T;
  };
  return {
    io,
    hide,
    requests,
    replies,
    run: (...args: string[]) => executeHost(args, request, io, 'VPS', async () => {}),
  };
}
it('requires informed interactive approval and denies by default', async () => {
  const f = fixture();
  f.replies.push({ request: pending }, {});
  f.io.ask.mockResolvedValue('');
  await f.run('approve', pending.approvalRef);
  expect(f.requests.at(-1)).toBe('relay/pairing/' + pending.approvalRef + '/deny');
  const text = f.io.print.mock.calls.flat().join(' ');
  for (const field of ['Phone', '123456', 'VPS', 'bound', 'not_required', '180s', '192.0.2.1'])
    expect(text).toContain(field);
  expect(text).not.toContain('\x1b');
  for (const live of [pending, { ...pending, approvalRemainingMs: 0 }, { ...pending, approvalRef: 'other' }]) {
    const test = fixture();
    test.io.interactive = live !== pending;
    test.replies.push({ request: live });
    await expect(test.run('approve', pending.approvalRef)).rejects.toThrow();
    expect(test.requests).toHaveLength(1);
  }
});
it.each([1, 2])('hides the invitation on claim or replacement, correlates generation %i', async (generation) => {
  const f = fixture();
  const state = { transport: 'relay', status: 'on', invitationGeneration: 1 };
  f.replies.push(
    { state },
    { ...state, pairUrl: 'private', expiresAt: pending.expiresAt },
    { state: { ...state, invitationGeneration: generation, invitationState: 'claimed', pending: [pending] } },
    { request: pending },
    {},
    ...['key_registered', 'phone_confirmed'].map((stage) => ({
      state: {
        ...state,
        correlations: [{ stage, approvalRef: pending.approvalRef, federationStatus: 'binding_failed' }],
      },
    })),
  );
  await f.run('pair');
  expect(f.hide).toHaveBeenCalledOnce();
  if (generation === 2) {
    expect(f.requests).toHaveLength(3);
    return;
  }
  expect(f.hide.mock.invocationCallOrder[0]).toBeLessThan(f.io.ask.mock.invocationCallOrder[0]!);
  expect(f.io.print.mock.calls.flat().join(' ')).toMatch(
    /Device key registered.*Paired and confirmed.*binding_failed/u,
  );
});
it.each([
  ['https://app.bampo.dev', []],
  ['https://self.example', ['--origin', 'https://self.example/']],
  ['https://self.example', ['--name=-Server', '--origin=https://self.example/', '--']],
] as const)('uses the browser-safe device code at %s and leaves relay off by default', async (origin, flags) => {
  const f = fixture();
  const url = origin + '/api/owner/device?user_code=ABCD1234';
  const state = { trustedDevices: [], pending: [], status: 'off' };
  f.replies.push(
    { url, userCode: 'ABCD1234', device_code: 'must-not-print', expiresAt: Date.now() + 60000 },
    { status: 'pending' },
    { status: 'linked' },
    { state: { ...state, transport: 'tunnel' } },
    { state: { ...state, transport: 'relay' }, linked: true, origin, org: 'team-1', host: 'host-1', subject: 'alice' },
  );
  f.io.ask.mockResolvedValue('');
  await f.run('register', '--name', 'Server', ...flags);
  const output = f.io.print.mock.calls.flat().join(' ');
  expect(output).toContain(url);
  expect(output).toContain('team-1 / host-1 / alice');
  expect(output).not.toContain('must-not-print');
  expect(f.requests).toEqual(['relay/start', 'relay/finish', 'relay/finish', 'tunnel/state', 'relay/state']);
});

it.each([['--name'], ['--name', '--origin'], ['--unknown=x'], ['extra'], ['--', 'extra'], ['--name=']])(
  'rejects invalid registration arguments starting with %s before contacting the daemon',
  async (...args) => {
    const f = fixture();
    await expect(f.run('register', ...args)).rejects.toThrow();
    expect(f.requests).toEqual([]);
  },
);

it('pins registration to the selected HTTPS origin before printing a code', async () => {
  const f = fixture();
  await expect(f.run('register', '--origin', 'http://self.example')).rejects.toThrow('HTTPS origin');
  expect(f.requests).toEqual([]);
  const code = { userCode: 'ABCD1234', expiresAt: Date.now() + 60000 };
  const path = '/api/owner/device?user_code=' + code.userCode;
  f.replies.push({ ...code, url: 'https://app.bampo.dev' + path });
  await expect(f.run('register', '--origin', 'https://self.example')).rejects.toThrow('Invalid code');
  expect(f.io.print).not.toHaveBeenCalled();
});

function tty() {
  return {
    stdin: Object.assign(new PassThrough(), { isTTY: true }),
    stdout: Object.assign(new PassThrough(), { isTTY: true, columns: 20 }),
    env: { NO_COLOR: '1' },
    once: process.once.bind(process),
    off: process.off.bind(process),
    exit: process.exit,
  };
}

it('routes host help to the supplied terminal and disables approval without prompting capability', async () => {
  const host = { writeStdout: vi.fn() };
  expect(await runHost(['--help'], host)).toBe(0);
  expect(host.writeStdout).toHaveBeenCalledOnce();
  const io = terminal(host, tty());
  expect(io.interactive).toBe(false);
  await expect(io.ask('approve?')).resolves.toBe('');
});

it('keeps the narrow-terminal link private until L and removes the reveal handler on claim', () => {
  const runtime = tty();
  const { stdin, stdout } = runtime;
  const io = terminal({ promptLine: vi.fn(), writeStdout: (text) => stdout.write(text) }, runtime);
  const url = 'https://example.test/pair#cc=1&c=private';
  const hide = io.showInvitation(url);
  try {
    const initial = stdout.read().toString();
    expect(initial).toContain('Terminal too narrow for QR.\n[L] + Enter');
    expect(initial).not.toContain(url);
    stdin.write('L\n');
    expect(stdout.read().toString()).toBe(url + '\n');
  } finally {
    hide();
  }
  expect(stdin.listenerCount('data')).toBe(0);
  expect(stdout.read().toString()).toBe('\x1b[2J\x1b[?1049l');
});

it('never enables pairing by default or accepts a raw proxy transport', async () => {
  const f = fixture();
  f.replies.push({ state: { transport: 'relay', status: 'off' } });
  f.io.ask.mockResolvedValue('');
  await f.run('pair');
  await expect(f.run('pair', '--transport', 'proxy')).rejects.toThrow('Unsupported transport');
  expect(f.requests).toEqual(['relay/state']);
});

it('leaves an interrupted approval pending and refuses a late answer', async () => {
  const f = fixture();
  f.replies.push({ request: pending }, { request: pending });
  f.io.ask.mockRejectedValueOnce(new Error('SSH closed'));
  await expect(f.run('approve', pending.approvalRef)).rejects.toThrow('SSH closed');
  const clock = vi.spyOn(Date, 'now');
  try {
    f.io.ask.mockImplementationOnce(async () => {
      clock.mockReturnValue(Date.parse(pending.expiresAt));
      return 'a';
    });
    await expect(f.run('approve', pending.approvalRef)).rejects.toThrow('Not pending');
  } finally {
    clock.mockRestore();
  }
  expect(f.requests).toEqual(Array(2).fill('pairing/requests/' + pending.approvalRef));
});

it('does not report a stored key as confirmed and resumes via read-only status after disconnect', async () => {
  const f = fixture();
  const state = {
    transport: 'relay',
    status: 'on',
    invitationGeneration: 1,
    pending: [],
    trustedDevices: [{ id: 'phone' }],
  };
  const correlation = { approvalRef: pending.approvalRef, stage: 'key_registered' };
  f.replies.push(
    { state },
    { ...state, pairUrl: 'private', expiresAt: pending.expiresAt },
    { state: { ...state, invitationState: 'claimed', pending: [pending] } },
    { request: pending },
    {},
    { state: { ...state, correlations: [correlation, { approvalRef: 'other', stage: 'phone_confirmed' }] } },
    { state: { ...state, transport: 'tunnel', correlations: [{ ...correlation, stage: 'phone_confirmed' }] } },
  );
  await f.run('pair');
  const output = f.io.print.mock.calls.flat().join(' ');
  expect(output).toContain('Waiting for signed phone reconnect');
  expect(output).toContain('Phone confirmation not observed');
  expect(output).not.toContain('Paired and confirmed');
  const resumed = fixture();
  resumed.replies.push(
    { state: { ...state, transport: 'tunnel' } },
    {
      state: {
        ...state,
        correlations: [{ ...correlation, stage: 'phone_confirmed', federationStatus: 'binding_failed' }],
      },
    },
  );
  await resumed.run('status');
  expect(resumed.requests).toEqual(['tunnel/state', 'relay/state']);
  expect(resumed.io.print).toHaveBeenCalledWith(pending.approvalRef + ' phone_confirmed binding_failed');
  expect(resumed.io.print).toHaveBeenCalledWith('Trusted phones: 1');
});

it('normalizes injected answers and aborts timed-out approvals', async () => {
  const promptLine = vi
    .fn(async (_prompt: string, signal?: AbortSignal) => {
      if (signal) await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
      signal?.throwIfAborted();
      return '';
    })
    .mockResolvedValueOnce(' A ');
  const io = terminal({ promptLine, writeStdout: vi.fn() }, tty());
  await expect(io.ask('approve?')).resolves.toBe('a');
  expect(promptLine).toHaveBeenCalledWith('approve? ', expect.any(AbortSignal));
  await expect(io.ask('approve?', 1)).rejects.toMatchObject({ name: 'AbortError' });
});
