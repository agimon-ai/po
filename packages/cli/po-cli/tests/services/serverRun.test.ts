import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ensureGlobalLogSink } from '../../src/builders/server/logSink';
import { runServerRuntime } from '../../src/builders/server/runtime';
import { runServer } from '../../src/cli/server/run';
import * as hostRegistry from '../../src/composition/poHostRegistry';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));
vi.mock('../../src/builders/server/logSink', () => ({ ensureGlobalLogSink: vi.fn() }));
vi.mock('../../src/builders/server/runtime', () => ({ runServerRuntime: vi.fn() }));
vi.mock('../../src/cli/harnessOptions', () => ({ resolveHarnessOptions: vi.fn() }));

describe('runServer', () => {
  let home: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-server-run-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('PO_HOME', path.join(home, '.po'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('starts the runtime without running a sync process', async () => {
    vi.mocked(runServerRuntime).mockResolvedValue(0);

    await expect(runServer(['--auth-token-file', '/tmp/po-test-token'])).resolves.toBe(0);

    // Package installs and the web build happen inside the runtime; nothing compiles first.
    expect(execFile).not.toHaveBeenCalled();
    expect(runServerRuntime).toHaveBeenCalledOnce();
    expect(vi.mocked(runServerRuntime).mock.calls[0]?.[1]).not.toHaveProperty('syncWorkspace');
  });

  it('leaves prebuilt Desktop collector startup to the listening runtime', async () => {
    vi.stubEnv('PO_DISTRIBUTION', 'desktop');
    vi.stubEnv('PO_DESKTOP_PREBUILT', '1');
    vi.stubEnv('PO_SANDBOX_NO_LOGSINK', undefined);
    vi.mocked(runServerRuntime).mockResolvedValueOnce(0);
    await runServer(['--auth-token-file', path.join(home, 'token')]);
    const runtime = vi.mocked(runServerRuntime).mock.calls.at(-1)?.[1];
    expect(runtime?.environment).toMatchObject({ PO_DISTRIBUTION: 'desktop', PO_DESKTOP_PREBUILT: '1' });
    expect(ensureGlobalLogSink).not.toHaveBeenCalled();
    expect(runtime).not.toHaveProperty('logSinkReady');
  });

  it('passes admitted server options through without parsing launch-session flags', async () => {
    const tokenFile = path.join(home, 'token');
    const launchArgs = ['--name', 'not the server session'];
    vi.mocked(runServerRuntime).mockResolvedValueOnce(0);
    await expect(
      runServer([
        '--auth-token-file',
        tokenFile,
        '--no-session',
        '--contained',
        '--workspace-id',
        'workspace',
        '--host',
        '127.0.0.1',
        '--name',
        'server session',
        '--session-id',
        'saved',
        '--web',
        '7534',
        '--',
        ...launchArgs,
      ]),
    ).resolves.toBe(0);
    expect(runServerRuntime).toHaveBeenLastCalledWith(
      {
        tokenFile,
        noSession: true,
        contained: true,
        workspaceId: 'workspace',
        host: '127.0.0.1',
        sessionName: 'server session',
        sessionId: 'saved',
        webPort: 7534,
        launchArgs,
      },
      expect.anything(),
    );
  });

  it.each([
    [[], '--auth-token-file is required'],
    [['--auth-token-file'], '--auth-token-file requires a value'],
    [['--auth-token-file', '--no-session'], '--auth-token-file requires a value'],
    [['--web', '0'], '--web expects a port number'],
    [['--web', '65536'], '--web expects a port number'],
    [['--session-id', 'other/session'], '--session-id must not contain'],
    [['--auth-token-file', 'token', '--workspace-id', 'workspace'], '--workspace-id is only valid'],
    [['--unexpected'], 'Unknown option --unexpected'],
  ] as const)('refuses invalid startup arguments %j before creating local state', async (args, message) => {
    await expect(runServer(args)).rejects.toThrow(message);
    expect(runServerRuntime).not.toHaveBeenCalled();
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it('initializes missing personal configuration before starting the runtime', async () => {
    vi.mocked(runServerRuntime).mockImplementation(async () => {
      for (const file of ['config.yaml', 'presets.yaml', 'domains.yaml', 'profiles.yaml']) {
        expect(fs.existsSync(path.join(home, '.po', file))).toBe(true);
      }
      return 0;
    });

    await expect(runServer(['--auth-token-file', '/tmp/po-test-token'])).resolves.toBe(0);
  });

  it('initializes the admitted PO_HOME instead of the stable home', async () => {
    const namedHome = path.join(home, 'checkout-po', 'test');
    vi.stubEnv('PO_HOME', namedHome);
    vi.mocked(runServerRuntime).mockImplementation(async () => {
      for (const file of ['config.yaml', 'presets.yaml', 'domains.yaml', 'profiles.yaml']) {
        expect(fs.existsSync(path.join(namedHome, file))).toBe(true);
      }
      return 0;
    });

    await expect(runServer(['--auth-token-file', '/tmp/po-test-token'])).resolves.toBe(0);
    expect(fs.existsSync(path.join(home, '.po'))).toBe(false);
  });

  it('fills partial configuration without changing existing config or Pi model settings', async () => {
    const modesPath = path.join(home, '.po', 'presets.yaml');
    const piDirectory = path.join(home, '.pi', 'agent');
    const modes = 'defaultPreset: custom\npreset:\n  custom:\n    layers: []\n';
    const settings = `${JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'fixture-model' })}\n`;
    const auth = `${JSON.stringify({ fixture: { type: 'api_key', key: 'fixture-only' } })}\n`;
    fs.mkdirSync(path.dirname(modesPath), { recursive: true, mode: 0o700 });
    fs.mkdirSync(piDirectory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(modesPath, modes, { mode: 0o600 });
    fs.writeFileSync(path.join(piDirectory, 'settings.json'), settings, { mode: 0o600 });
    fs.writeFileSync(path.join(piDirectory, 'auth.json'), auth, { mode: 0o600 });
    vi.mocked(runServerRuntime).mockResolvedValue(0);

    await runServer(['--auth-token-file', '/tmp/po-test-token']);
    const configPath = path.join(home, '.po', 'config.yaml');
    const config = fs.readFileSync(configPath, 'utf8');
    await runServer(['--auth-token-file', '/tmp/po-test-token']);

    expect(fs.readFileSync(configPath, 'utf8')).toBe(config);
    expect(fs.readFileSync(modesPath, 'utf8')).toBe(modes);
    expect(fs.readFileSync(path.join(piDirectory, 'settings.json'), 'utf8')).toBe(settings);
    expect(fs.readFileSync(path.join(piDirectory, 'auth.json'), 'utf8')).toBe(auth);
  });

  it.each([new Error('registration failed'), 'registration failed'])(
    'leaves startup intact when host registration fails',
    async (cause) => {
      const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      vi.spyOn(hostRegistry, 'registerPoHost').mockRejectedValueOnce(cause);
      vi.mocked(runServerRuntime).mockResolvedValueOnce(0);
      await expect(runServer(['--auth-token-file', '/tmp/po-test-token'])).resolves.toBe(0);
      expect(write).toHaveBeenCalledWith('[po-server] Could not register Po host: registration failed\n');
    },
  );

  it.each(['SIGINT', 'SIGTERM', 'disconnect'] as const)(
    'releases its host record before %s shutdown finishes',
    async (event) => {
      vi.mocked(runServerRuntime).mockImplementation(async (_options, context) => {
        await new Promise<void>((resolve) => context.signal.addEventListener('abort', () => resolve(), { once: true }));
        return 0;
      });
      const on = vi.spyOn(process, 'on');
      const running = runServer(['--auth-token-file', '/tmp/po-test-token']);
      await vi.waitFor(() => expect(runServerRuntime).toHaveBeenCalled());
      const hosts = path.join(home, '.po', 'run', 'hosts');
      expect(fs.readdirSync(hosts)).toHaveLength(1);
      const stop = on.mock.calls.filter(([name]) => name === event).at(-1)?.[1] as () => void;
      stop();
      await expect(running).resolves.toBe(0);
      expect(fs.readdirSync(hosts)).toEqual([]);
    },
  );

  it('releases its host record before normal shutdown finishes', async () => {
    vi.mocked(runServerRuntime).mockResolvedValue(0);
    await runServer(['--auth-token-file', '/tmp/po-test-token']);
    expect(fs.readdirSync(path.join(home, '.po', 'run', 'hosts'))).toEqual([]);
  });

  it.each([new Error('startup failed'), 'startup failed'])(
    'releases the host record after a runtime rejection',
    async (cause) => {
      vi.mocked(runServerRuntime).mockRejectedValueOnce(cause);
      const running = runServer(['--auth-token-file', '/tmp/po-test-token']);
      if (cause instanceof Error) await expect(running).rejects.toBe(cause);
      else await expect(running).rejects.toMatchObject({ message: 'The Po server failed.', cause });
      expect(fs.readdirSync(path.join(home, '.po', 'run', 'hosts'))).toEqual([]);
    },
  );

  it('starts with the external stop reason when already cancelled', async () => {
    const reason = new Error('external stop');
    vi.mocked(runServerRuntime).mockImplementationOnce(async (_options, context) => {
      expect(context.signal.reason).toBe(reason);
      return 0;
    });
    await expect(runServer(['--auth-token-file', '/tmp/po-test-token'], AbortSignal.abort(reason))).resolves.toBe(0);
  });
  it('forwards a later external stop and keeps the runtime notice on stderr', async () => {
    const controller = new AbortController();
    const reason = new Error('external stop');
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.mocked(runServerRuntime).mockImplementationOnce(async (_options, context) => {
      context.notice('runtime ready');
      controller.abort(reason);
      expect(context.signal.reason).toBe(reason);
      return 0;
    });
    await expect(runServer(['--auth-token-file', '/tmp/po-test-token'], controller.signal)).resolves.toBe(0);
    expect(write).toHaveBeenCalledWith('[po-server] runtime ready\n');
    expect(fs.readdirSync(path.join(home, '.po', 'run', 'hosts'))).toEqual([]);
  });

  it('stops when its IPC parent disconnects', async () => {
    let runtimeSignal: AbortSignal | undefined;
    vi.mocked(runServerRuntime).mockImplementation(async (_options, context) => {
      runtimeSignal = context.signal;
      await new Promise<void>((resolve) => context.signal.addEventListener('abort', () => resolve(), { once: true }));
      return 0;
    });
    const on = vi.spyOn(process, 'on');
    const off = vi.spyOn(process, 'off');

    const running = runServer(['--auth-token-file', '/tmp/po-test-token']);
    await vi.waitFor(() => expect(runServerRuntime).toHaveBeenCalled());
    const registration = on.mock.calls.filter(([event]) => event === 'disconnect').at(-1);
    expect(registration).toBeDefined();
    const stop = registration?.[1] as () => void;

    stop();

    await expect(running).resolves.toBe(0);
    expect(runtimeSignal?.aborted).toBe(true);
    expect(off).toHaveBeenCalledWith('disconnect', stop);
  });
});
