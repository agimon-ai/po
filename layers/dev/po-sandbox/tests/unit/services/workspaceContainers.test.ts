import { createHash } from 'node:crypto';

import type { FileSystem } from '@agimon-ai/po-core/platform';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import type { ContainerEngine, ContainerEngineResult } from '../../../src/services/containerEngine/type';
import { sandboxDockerfile } from '../../../src/services/sandboxImage';
import { sandboxImageTag } from '../../../src/services/sandboxImageTag';
import {
  bootLimit,
  containerWorkspaces,
  CLI_VERSION_REQUIRED,
  WorkspaceContainers,
} from '../../../src/services/workspaceContainers';
import type { WorkspaceContainersOptions } from '../../../src/services/workspaceContainers/type';
import { path } from '../../hostPath';

const POHOME = '/home/ada/.po';
const REAL_POHOME = '/real/ada/.po';
const WORKSPACES = '/home/ada/.po/agent/server/workspaces.json';
const P = `${REAL_POHOME}/sandboxes/w1`;
const HUB = createHash('sha256').update(REAL_POHOME).digest('hex').slice(0, 16);
const DISTRIBUTION = { version: '1.2.3', catalogPackages: ['@agimon-ai/po-help', '@agimon-ai/po-task'] };
const TAG = await sandboxImageTag(sandboxDockerfile(DISTRIBUTION.version));
const IMAGE = `sha256:${'a'.repeat(64)}`;
const SHELF = {
  Type: 'bind',
  Source: `${REAL_POHOME}/agent/po-host-artifacts`,
  Destination: '/po-home/po-host-artifacts',
  RW: true,
};
const SHELF_CONFIG = { Env: ['PO_HOST_ARTIFACTS_DIR=/po-home/po-host-artifacts'] };
/** The workspace container's own run, as opposed to the one-off volume preparation. */
const workspaceRun = (calls: string[][]) => calls.find((call) => call[0] === 'run' && call[1] === '-d') as string[];

type Entry = { kind: 'file'; content: string } | { kind: 'directory' } | { kind: 'symlink' };
const ok = <T>(value: T) => ({ ok: true as const, value });
const notFound = (file: string) => ({
  ok: false as const,
  error: Object.assign(new Error(`missing ${file}`), { code: 'not_found' }),
});

/** An in-memory FileSystem with just what the lifecycle uses. `~/.po` resolves to a different real path. */
function memoryFs(initial: Record<string, Entry>) {
  const entries = new Map<string, Entry>(Object.entries(initial));
  const real = (file: string) => (file.startsWith(POHOME) ? REAL_POHOME + file.slice(POHOME.length) : file);
  const mkdirs = (dir: string) => {
    for (let current = dir; current !== '/'; current = path.dirname(current))
      if (!entries.has(current)) entries.set(current, { kind: 'directory' });
  };
  for (const file of entries.keys()) mkdirs(path.dirname(file));
  const fs = {
    exists: async (file: string) => ok(entries.has(real(file))),
    canonicalPath: async (file: string) => ok(real(file)),
    createDir: async (dir: string) => {
      mkdirs(real(dir));
      return ok(undefined);
    },
    readTextFile: async (file: string) => {
      const entry = entries.get(real(file));
      return entry?.kind === 'file' ? ok(entry.content) : notFound(file);
    },
    writeFile: async (file: string, content: string) => {
      mkdirs(path.dirname(real(file)));
      entries.set(real(file), { kind: 'file', content });
      return ok(undefined);
    },
    fileInfo: async (file: string) => {
      const entry = entries.get(real(file));
      return entry
        ? ok({ name: path.basename(file), path: file, kind: entry.kind, size: 0, mtimeMs: 0 })
        : notFound(file);
    },
    listDir: async (dir: string) =>
      ok(
        [...entries.entries()]
          .filter(([file]) => path.dirname(file) === real(dir))
          .map(([file, entry]) => ({ name: path.basename(file), path: file, kind: entry.kind, size: 0, mtimeMs: 0 })),
      ),
    remove: async (file: string) => {
      for (const key of entries.keys()) if (key === real(file) || key.startsWith(`${real(file)}/`)) entries.delete(key);
      return ok(undefined);
    },
    createTempDir: async () => {
      entries.set('/tmp/build1', { kind: 'directory' });
      return ok('/tmp/build1');
    },
  };
  return { fs: fs as unknown as FileSystem, entries };
}

type Handler = (args: readonly string[]) => Partial<ContainerEngineResult> | undefined;

function fakeEngine(handler: Handler) {
  const calls: string[][] = [];
  const engine: ContainerEngine = {
    run: vi.fn(async (args: readonly string[]) => {
      calls.push([...args]);
      return { exitCode: 0, stdout: '', stderr: '', ...handler(args) };
    }),
  };
  return { engine, calls, verbs: () => calls.map((call) => call[0]) };
}

const workspaces = JSON.stringify([
  { id: 'w1', root: '/home/ada/code/app', sandbox: 'container' },
  { id: 'local', root: '/home/ada/code/other' },
  { id: 'elsewhere', root: '/home/ada/code/x', sandbox: 'other-provider' },
]);

function baseFiles(): Record<string, Entry> {
  return {
    [`${REAL_POHOME}/agent/server/workspaces.json`]: { kind: 'file', content: workspaces },
    [`${REAL_POHOME}/presets.yaml`]: { kind: 'file', content: 'm' },
    [`${REAL_POHOME}/config.yaml`]: { kind: 'file', content: 'c' },
  };
}

function setup(
  handler: Handler,
  files: Record<string, Entry> = baseFiles(),
  overrides: Partial<WorkspaceContainersOptions> = {},
  available:
    | { available: true }
    | { available: false; reason: string }
    | (() => { available: true } | { available: false; reason: string }) = { available: true },
) {
  const { fs, entries } = memoryFs(files);
  const { engine, calls, verbs } = fakeEngine(handler);
  const setMode = vi.fn(async () => {});
  const onNotice = vi.fn();
  const containers = new WorkspaceContainers(
    {
      path,
      invocation: { runExit: Effect.runPromiseExit },
      engine,
      fs,
      poHome: POHOME,
      environment: { HOME: '/home/ada', PO_HOME: POHOME },
      workspacesFile: WORKSPACES,
      distribution: DISTRIBUTION,
      containerUser: async () => ({ uid: 1000, gid: 1000 }),
      allocatePort: async () => 45678,
      createToken: () => 'fresh-token',
      setMode,
      onNotice,
      ...overrides,
    },
    async () => (typeof available === 'function' ? available() : available),
  );
  return { containers, calls, verbs, entries, setMode, onNotice };
}

/** Docker answers for an engine whose image exists and whose `ps` lists `listed`. */
function docker(listed: string, extra: Handler = () => undefined): Handler {
  return (args) =>
    extra(args) ??
    (args[0] === 'image'
      ? { stdout: IMAGE }
      : args[0] === 'inspect'
        ? { stdout: JSON.stringify([{ Image: IMAGE, Mounts: [SHELF], Config: SHELF_CONFIG }]) }
        : args[0] === 'ps'
          ? { stdout: listed }
          : args[0] === 'run'
            ? { stdout: 'c0ffee\n' }
            : { exitCode: 0 });
}

const lockFiles = (): Record<string, Entry> => ({
  [`${P}/agent/server/sessions/durable-v1/s1.sqlite.po-v4.lock`]: { kind: 'file', content: '{"pid":7}' },
  [`${P}/agent/server/sessions/durable-v1/s1.sqlite.po-v4.lock.recovery`]: { kind: 'file', content: '' },
  [`${P}/session/groups.sqlite.po-v4.lock`]: { kind: 'file', content: '' },
  [`${P}/agent/server/sessions/durable-v1/s1.sqlite`]: { kind: 'file', content: 'db' },
  [`${P}/agent/linked.po-v4.lock`]: { kind: 'symlink' },
});

describe('containerWorkspaces', () => {
  it('keeps only well-formed records whose sandbox is container', () => {
    expect(containerWorkspaces(path, workspaces)).toEqual([{ id: 'w1', root: '/home/ada/code/app' }]);
    expect(containerWorkspaces(path, '{')).toEqual([]);
    expect(containerWorkspaces(path, '{}')).toEqual([]);
    expect(containerWorkspaces(path, JSON.stringify([{ id: 'x', root: 'rel', sandbox: 'container' }, null]))).toEqual(
      [],
    );
  });
});

describe('WorkspaceContainers', () => {
  it('reports a missing engine as unavailable and runs nothing', async () => {
    const test = setup(() => undefined, baseFiles(), {}, { available: false, reason: 'Docker is not installed.' });
    await test.containers.ready;
    expect(test.containers.availability()).toEqual({ state: 'unavailable', reason: 'Docker is not installed.' });
    expect(test.calls).toEqual([]);
  });

  it.each([undefined, { version: 'latest', catalogPackages: [] }])(
    'fails closed without an exact version: %j',
    async (distribution) => {
      const test = setup(docker(''), baseFiles(), { distribution });
      await test.containers.ready;
      expect(test.containers.availability()).toEqual({ state: 'unavailable', reason: CLI_VERSION_REQUIRED });
      expect(test.calls).toEqual([]);
    },
  );

  it('is available and idle when no workspace is sandboxed', async () => {
    const files = baseFiles();
    files[`${REAL_POHOME}/agent/server/workspaces.json`] = { kind: 'file', content: '[]' };
    const test = setup(docker(''), files);
    await test.containers.ready;
    expect(test.containers.availability()).toEqual({ state: 'available' });
    expect(test.calls).toEqual([]);
  });

  it('adopts a running container by its labels instead of starting a duplicate, and leaves P alone', async () => {
    const files = {
      ...baseFiles(),
      ...lockFiles(),
      [`${REAL_POHOME}/sandbox-tokens/w1`]: { kind: 'file' as const, content: 'kept-token\n' },
    };
    const test = setup(docker('abc123\trunning\t41000\n'), files);
    await test.containers.ready;

    expect(test.verbs()).toEqual(['image', 'ps', 'inspect']);
    expect(test.calls[1]).toEqual([
      'ps',
      '-a',
      '--no-trunc',
      '--filter',
      `label=po.owner=${HUB}`,
      '--filter',
      'label=po.workspace=w1',
      '--format',
      '{{.ID}}\t{{.State}}\t{{.Label "po.port"}}',
    ]);
    expect(test.containers.status('w1')).toEqual({
      state: 'running',
      container: {
        workspaceId: 'w1',
        containerId: 'abc123',
        name: 'po-ws-w1',
        port: 41000,
        token: 'kept-token',
        adopted: true,
      },
    });
    // A running container holds its locks: nothing under P is touched.
    expect(test.entries.has(`${P}/session/groups.sqlite.po-v4.lock`)).toBe(true);
    expect(test.containers.status('local')).toBeUndefined();
  });

  it('starts a container when none runs, after clearing stale locks under P', async () => {
    const test = setup(docker(''), { ...baseFiles(), ...lockFiles() });
    await test.containers.ready;

    expect(test.verbs()).toEqual(['image', 'ps', 'run', 'run']);
    // The volumes are prepared first, on the image's world-writable seed folders, as the container user.
    expect(test.calls[2]).toEqual([
      'run',
      '--rm',
      '--network',
      'none',
      '--cap-drop=ALL',
      '--security-opt',
      'no-new-privileges',
      '--user',
      '1000:1000',
      '-v',
      'po-ws-w1-runtime:/po-volumes/runtime',
      '-v',
      'po-ws-w1-git:/po-volumes/git',
      '--entrypoint',
      'true',
      IMAGE,
    ]);
    const run = workspaceRun(test.calls);
    expect(run).toEqual(
      expect.arrayContaining(['--name', 'po-ws-w1', '--label', `po.owner=${HUB}`, '--label', 'po.workspace=w1']),
    );
    expect(run).toContain(IMAGE);
    expect(run).toContain(`${P}:${P}`);
    expect(run).toContain(`PO_HOME=${P}`);
    expect(run).toContain(`${REAL_POHOME}/agent/po-host-artifacts:/po-home/po-host-artifacts:rw`);
    expect(run).toContain('PO_HOST_ARTIFACTS_DIR=/po-home/po-host-artifacts');
    expect(test.setMode).toHaveBeenCalledWith(`${REAL_POHOME}/agent/po-host-artifacts`, 0o700);
    expect(run).toContain(`${REAL_POHOME}/sandbox-tokens/w1:/run/po/auth-token:ro`);
    expect(run).toContain('127.0.0.1:45678:45678');
    // Only seed files that exist are mounted.
    expect(run).toContain(`${REAL_POHOME}/presets.yaml:${P}/presets.yaml:ro`);
    expect(run.some((arg) => arg.includes('domains.yaml'))).toBe(false);
    expect(run[run.indexOf('--user') + 1]).toBe('1000:1000');
    expect(run.slice(run.indexOf(IMAGE) + 1, run.indexOf(IMAGE) + 3)).toEqual(['po-server', '--contained']);
    expect(run.join(' ')).not.toContain('/opt/po');
    expect(run.slice(run.indexOf('--auth-token-file'), run.indexOf('--auth-token-file') + 2)).toEqual([
      '--auth-token-file',
      '/run/po/auth-token',
    ]);
    expect(run.slice(run.indexOf('--web'), run.indexOf('--web') + 2)).toEqual(['--web', '45678']);

    expect(test.entries.has(`${P}/agent/server/sessions/durable-v1/s1.sqlite.po-v4.lock`)).toBe(false);
    expect(test.entries.has(`${P}/agent/server/sessions/durable-v1/s1.sqlite.po-v4.lock.recovery`)).toBe(false);
    expect(test.entries.has(`${P}/session/groups.sqlite.po-v4.lock`)).toBe(false);
    expect(test.entries.has(`${P}/agent/server/sessions/durable-v1/s1.sqlite`)).toBe(true);
    expect(test.entries.get(`${P}/agent/linked.po-v4.lock`)).toEqual({ kind: 'symlink' });
    expect(test.entries.get(`${P}/runtime`)).toEqual({ kind: 'directory' });
    expect(test.entries.get(`${P}/git`)).toEqual({ kind: 'directory' });

    expect(test.entries.get(`${REAL_POHOME}/sandbox-tokens/w1`)).toEqual({ kind: 'file', content: 'fresh-token' });
    expect(test.setMode).toHaveBeenCalledWith(`${REAL_POHOME}/sandbox-tokens`, 0o700);
    expect(test.setMode).toHaveBeenCalledWith(`${REAL_POHOME}/sandbox-tokens/w1`, 0o600);
    expect(test.containers.status('w1')).toEqual({
      state: 'running',
      container: {
        workspaceId: 'w1',
        containerId: 'c0ffee',
        name: 'po-ws-w1',
        port: 45678,
        token: 'fresh-token',
        adopted: false,
      },
    });
  });

  it('replaces a stopped leftover, clearing its stale locks first', async () => {
    const test = setup(docker('old1\texited\t41000\n'), { ...baseFiles(), ...lockFiles() });
    await test.containers.ready;
    expect(test.calls.slice(1).map((call) => call.slice(0, 3))).toEqual([
      ['ps', '-a', '--no-trunc'],
      ['rm', '-f', 'old1'],
      ['run', '--rm', '--network'],
      ['run', '-d', '--name'],
    ]);
    expect(test.entries.has(`${P}/session/groups.sqlite.po-v4.lock`)).toBe(false);
  });

  it('replaces a running container it has no token for', async () => {
    const test = setup(docker('abc123\trunning\t41000\n'));
    await test.containers.ready;
    expect(test.verbs()).toEqual(['image', 'ps', 'rm', 'run', 'run']);
    expect(test.containers.status('w1')).toMatchObject({ state: 'running', container: { adopted: false } });
  });

  it.each([
    { Mounts: [], Config: { Env: [] } },
    { Mounts: [{ Type: 'bind', Source: REAL_POHOME, Destination: '/po-home/po-host-artifacts', RW: true }] },
    {
      Mounts: [
        {
          Type: 'bind',
          Source: `${REAL_POHOME}/agent/po-host-artifacts`,
          Destination: '/po-home/po-host-artifacts',
          RW: false,
        },
      ],
    },
  ])('replaces a running container with an outdated shelf contract, keeping volumes: %j', async (contract) => {
    const files = { ...baseFiles(), [`${REAL_POHOME}/sandbox-tokens/w1`]: { kind: 'file' as const, content: 'kept' } };
    const test = setup(
      docker('old1\trunning\t41000\n', (args) =>
        args[0] === 'inspect' ? { stdout: JSON.stringify([{ Image: IMAGE, ...contract }]) } : undefined,
      ),
      files,
    );
    await test.containers.ready;
    expect(test.calls).toContainEqual(['rm', '-f', 'old1']);
    expect(test.calls.some((call) => call.includes('-v') && call[0] === 'rm')).toBe(false);
    expect(workspaceRun(test.calls)).toContain('po-ws-w1-home:/po-home');
    expect(test.containers.status('w1')).toMatchObject({ state: 'running', container: { adopted: false } });
  });

  it('derives the shelf from the admitted outer agent override, ignoring a shelf env override', async () => {
    const test = setup(docker(''), baseFiles(), {
      environment: { HOME: '/home/ada', PI_CODING_AGENT_DIR: '/custom/agent', PO_HOST_ARTIFACTS_DIR: '/wrong' },
    });
    await test.containers.ready;
    expect(workspaceRun(test.calls)).toContain('/custom/agent/po-host-artifacts:/po-home/po-host-artifacts:rw');
    expect(test.setMode).toHaveBeenCalledWith('/custom/agent/po-host-artifacts', 0o700);
  });

  it('refuses a symlink shelf before mounting or changing its mode', async () => {
    const test = setup(docker(''), { ...baseFiles(), [`${REAL_POHOME}/agent/po-host-artifacts`]: { kind: 'symlink' } });
    await test.containers.ready;
    expect(test.containers.status('w1')).toMatchObject({ state: 'failed', reason: expect.stringContaining('symlink') });
    expect(workspaceRun(test.calls)).toBeUndefined();
    expect(test.setMode).not.toHaveBeenCalled();
  });

  it('runs both the volume preparation and the container as the chosen user', async () => {
    const test = setup(docker(''), baseFiles(), { containerUser: async () => ({ uid: 501, gid: 20 }) });
    await test.containers.ready;
    for (const run of test.calls.filter((call) => call[0] === 'run'))
      expect(run[run.indexOf('--user') + 1]).toBe('501:20');
  });

  it('reports a failed volume preparation without starting the container', async () => {
    const test = setup(
      docker('', (args) => (args[1] === '--rm' ? { exitCode: 125, stderr: 'no space left' } : undefined)),
    );
    await test.containers.ready;
    expect(test.containers.status('w1')).toEqual({
      state: 'failed',
      reason: 'Preparing the volumes for w1 failed: no space left',
    });
    expect(workspaceRun(test.calls)).toBeUndefined();
  });

  it('cancels concurrent image waiters and releases a context acquired during disposal', async () => {
    const { fs, entries } = memoryFs({});
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const create = fs.createTempDir.bind(fs);
    const acquire = vi.spyOn(fs, 'createTempDir').mockImplementation(async (...args) => {
      await wait;
      return create(...args);
    });
    const test = setup(() => ({ exitCode: 1 }), {}, { fs });
    await test.containers.ready;
    const starts = ['a', 'b'].map((id) => test.containers.start({ id, root: '/workspace' }));
    const result = Promise.allSettled(starts);
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce());
    test.containers.dispose();
    release();
    expect(await result).toEqual(
      starts.map(() => ({
        status: 'rejected',
        reason: expect.objectContaining({ message: expect.stringContaining('disposed') }),
      })),
    );
    expect(entries.has('/tmp/build1')).toBe(false);
    expect(test.verbs()).toEqual(['image']);
  });

  it('shares engine and identity probes, but retries failed image builds', async () => {
    let available = false;
    const check = vi.fn(() => ({ available: true as const }));
    const user = vi.fn(async () => ({ uid: 1000, gid: 1000 }));
    const test = setup(
      docker('', ([verb]) =>
        !available && (verb === 'image' || verb === 'build') ? { exitCode: 1, stderr: 'failed build' } : undefined,
      ),
      {},
      { containerUser: user },
      check,
    );
    await test.containers.ready;
    const start = () => ['a', 'b', 'c'].map((id) => test.containers.start({ id, root: '/workspace' }));
    await Promise.all(start().map((task) => expect(task).rejects.toThrow('failed build')));
    expect(check).toHaveBeenCalledTimes(2);
    expect(test.verbs()).toEqual(['image', 'build']);
    expect(test.entries.has('/tmp/build1')).toBe(false);
    available = true;
    await Promise.all(start());
    expect(check).toHaveBeenCalledTimes(3);
    expect(user).toHaveBeenCalledOnce();
    test.containers.dispose();
  });

  it('queues stop behind the entire start including image preparation', async () => {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const engine: ContainerEngine = {
      run: vi.fn(async ([verb]) => {
        if (verb === 'image') await wait;
        return { exitCode: 0, stdout: verb === 'image' ? IMAGE : '', stderr: '' };
      }),
    };
    const test = setup(docker(''), {}, { engine });
    await test.containers.ready;
    const start = test.containers.start({ id: 'a', root: '/workspace' });
    const stop = test.containers.stop('a');
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledOnce());
    release();
    await Promise.all([start, stop]);
    expect(test.containers.status('a')).toBeUndefined();
    test.containers.dispose();
  });

  it('does not let a start jump ahead of an earlier stop', async () => {
    const test = setup(docker(''), {});
    await test.containers.ready;
    await Promise.all([test.containers.stop('w1'), test.containers.start({ id: 'w1', root: '/workspace' })]);
    expect(test.verbs().slice(0, 2)).toEqual(['ps', 'image']);
    expect(test.containers.status('w1')?.state).toBe('running');
    test.containers.dispose();
  });

  it('shares a cold image across concurrent workspace starts', async () => {
    const report = process.env.PO_SANDBOX_PERF === '1';
    const batch = Array.from({ length: 12 }, (_, i) => ({ id: `w${i}`, root: `/home/ada/code/app${i}` }));
    const timings: number[] = [];
    for (let round = 0; round < (report ? 31 : 1); round++) {
      const gate = bootLimit(2);
      let active = 0;
      let peak = 0;
      let built = false;
      const test = setup(
        docker('', ([verb]) => {
          if (verb === 'build') built = true;
          return verb === 'image' && !built ? { exitCode: 1 } : undefined;
        }),
        {},
        {
          bootGate: (work) =>
            gate(async () => {
              active++;
              peak = Math.max(peak, active);
              try {
                return await work();
              } finally {
                active--;
              }
            }),
        },
      );
      try {
        await test.containers.ready;
        const start = performance.now();
        await Promise.all(batch.map((workspace) => test.containers.start(workspace)));
        if (round > 0) timings.push(performance.now() - start);
        const counts = {
          imageChecks: test.verbs().filter((verb) => verb === 'image').length,
          builds: test.verbs().filter((verb) => verb === 'build').length,
          engineCalls: test.calls.length,
          starts: test.calls.filter(([verb, flag]) => verb === 'run' && flag === '-d').length,
          peakBoots: peak,
          openBoots: active,
          openBuildContexts: Number(test.entries.has('/tmp/build1')),
        };
        expect(counts).toMatchObject({
          imageChecks: 2,
          builds: 1,
          engineCalls: 3 + batch.length * 3,
          starts: batch.length,
          peakBoots: 2,
          openBoots: 0,
          openBuildContexts: 0,
        });
        if (timings.length === 30) {
          timings.sort((a, b) => a - b);
          console.info('sandbox cold batch', {
            ...counts,
            samples: timings.length,
            p50Ms: timings[14],
            p95Ms: timings[28],
            processMaxRssKiB: process.resourceUsage().maxRSS,
          });
        }
      } finally {
        test.containers.dispose();
      }
    }
  });

  it('builds a missing image from the Dockerfile in a temporary context', async () => {
    let built = false;
    const test = setup(
      docker('', (args) => {
        if (args[0] === 'build') built = true;
        return args[0] === 'image' && !built ? { exitCode: 1 } : undefined;
      }),
    );
    await test.containers.ready;
    expect(test.calls[1]).toEqual(['build', '-t', TAG, '/tmp/build1']);
    expect(test.entries.has('/tmp/build1')).toBe(false);
    expect(test.onNotice).toHaveBeenCalledWith(expect.stringContaining('Building the workspace container image'));
    expect(test.containers.status('w1')).toMatchObject({ state: 'running' });
  });

  it('replaces an old image only after the new image builds, preserving volumes and workspace data', async () => {
    let built = false;
    const test = setup(
      docker('old1\trunning\t41000\n', (args) => {
        if (args[0] === 'build') built = true;
        if (args[0] === 'image' && !built) return { exitCode: 1 };
        if (args[0] === 'inspect')
          return {
            stdout: JSON.stringify([{ Image: 'sha256:old', Mounts: [SHELF], Config: SHELF_CONFIG }]),
          };
        return undefined;
      }),
      {
        ...baseFiles(),
        ...lockFiles(),
        [`${REAL_POHOME}/sandbox-tokens/w1`]: { kind: 'file', content: 'kept' },
      },
    );
    await test.containers.ready;
    expect(test.verbs()).toEqual(['image', 'build', 'image', 'ps', 'inspect', 'rm', 'run', 'run']);
    expect(test.calls[5]).toEqual(['rm', '-f', 'old1']);
    expect(workspaceRun(test.calls)).toContain('po-ws-w1-home:/po-home');
    expect(test.entries.get(`${P}/agent/server/sessions/durable-v1/s1.sqlite`)).toEqual({
      kind: 'file',
      content: 'db',
    });
    expect(test.containers.status('w1')).toMatchObject({ state: 'running', container: { adopted: false } });
  });

  it('marks workspaces failed and the provider unavailable when the image build fails', async () => {
    const test = setup(
      docker('old1\trunning\t41000\n', (args) =>
        args[0] === 'image'
          ? { exitCode: 1 }
          : args[0] === 'build'
            ? { exitCode: 1, stderr: 'no network\n' }
            : undefined,
      ),
    );
    await test.containers.ready;
    const reason = 'Building the workspace container image failed: no network';
    expect(test.containers.status('w1')).toEqual({ state: 'failed', reason });
    expect(test.containers.availability()).toEqual({ state: 'unavailable', reason });
    expect(test.verbs()).toEqual(['image', 'build']);
  });

  it('reports a failed start on the workspace', async () => {
    const test = setup(
      docker('', (args) => (args[1] === '-d' ? { exitCode: 125, stderr: 'port is already allocated' } : undefined)),
    );
    await test.containers.ready;
    expect(test.containers.status('w1')).toEqual({
      state: 'failed',
      reason: 'Starting the container for w1 failed: port is already allocated',
    });
    expect(test.onNotice).toHaveBeenCalledWith(expect.stringContaining('port is already allocated'));
  });

  it('stops a running container on request and forgets it', async () => {
    const files = { ...baseFiles(), [`${REAL_POHOME}/sandbox-tokens/w1`]: { kind: 'file' as const, content: 't' } };
    const test = setup(docker('abc123\trunning\t41000\n'), files);
    await test.containers.ready;
    await test.containers.stop('w1');
    expect(test.calls.at(-1)).toEqual(['stop', 'abc123']);
    expect(test.containers.status('w1')).toBeUndefined();
  });

  it('counts a workspace as stopped when the engine cannot be reached, so switching off can continue', async () => {
    const files = { ...baseFiles(), [`${REAL_POHOME}/sandbox-tokens/w1`]: { kind: 'file' as const, content: 't' } };
    let down = false;
    const test = setup(
      docker('abc123\trunning\t41000\n', (args) =>
        down && args[0] === 'ps' ? { exitCode: 1, stderr: 'Cannot connect to the Docker daemon.' } : undefined,
      ),
      files,
      {},
      () => (down ? { available: false, reason: 'Docker is installed but not running.' } : { available: true }),
    );
    await test.containers.ready;
    expect(test.containers.status('w1')?.state).toBe('running');
    down = true;
    await expect(test.containers.stop('w1')).resolves.toBeUndefined();
    expect(test.verbs()).not.toContain('stop');
    expect(test.containers.status('w1')).toBeUndefined();
    expect(test.onNotice).toHaveBeenCalledWith(expect.stringContaining('counts as stopped'));
  });

  it('still fails a stop the reachable engine refuses', async () => {
    const files = { ...baseFiles(), [`${REAL_POHOME}/sandbox-tokens/w1`]: { kind: 'file' as const, content: 't' } };
    const test = setup(
      docker('abc123\trunning\t41000\n', (args) =>
        args[0] === 'stop' ? { exitCode: 1, stderr: 'permission denied' } : undefined,
      ),
      files,
    );
    await test.containers.ready;
    await expect(test.containers.stop('w1')).rejects.toThrow('permission denied');
    expect(test.containers.status('w1')?.state).toBe('running');
  });

  it('tells listeners of every availability and status change', async () => {
    const files = { ...baseFiles(), [`${REAL_POHOME}/sandbox-tokens/w1`]: { kind: 'file' as const, content: 't' } };
    const test = setup(docker('abc123\trunning\t41000\n'), files);
    const seen: string[] = [];
    const stop = test.containers.onChange(() =>
      seen.push(`${test.containers.availability().state}:${test.containers.status('w1')?.state ?? 'none'}`),
    );
    await test.containers.ready;
    await test.containers.stop('w1');
    stop();
    await test.containers.start({ id: 'w1', root: '/home/ada/code/app' });
    expect(seen).toEqual(['available:none', 'available:starting', 'available:running', 'available:none']);
  });

  it('does not stop a container that is not running, and stopAll covers every workspace', async () => {
    const test = setup(docker('old1\texited\t41000\n', (args) => (args[0] === 'run' ? { exitCode: 1 } : undefined)));
    await test.containers.ready;
    await test.containers.stopAll();
    expect(test.verbs()).not.toContain('stop');
  });

  it('places empty mount points for the seed files inside P before the run, never copying content', async () => {
    const files = { ...baseFiles(), [`${P}/config.yaml`]: { kind: 'file' as const, content: 'kept' } };
    const test = setup(docker(''), files);
    await test.containers.ready;
    expect(test.entries.get(`${P}/presets.yaml`)).toEqual({ kind: 'file', content: '' });
    // An entry already there is left alone; a seed file the host lacks gets no mount point.
    expect(test.entries.get(`${P}/config.yaml`)).toEqual({ kind: 'file', content: 'kept' });
    expect(test.entries.has(`${P}/domains.yaml`)).toBe(false);
    expect(workspaceRun(test.calls)).toContain(`${REAL_POHOME}/presets.yaml:${P}/presets.yaml:ro`);
  });

  it('mounts a container copy of a presets.yaml naming local packages, by their catalog names, outside P', async () => {
    const modes = [
      'default:',
      '  packages:',
      '    - "../../packages/modes/po-help"',
      '    - "@agimon-ai/po-read"',
      'layers:',
      '  task:',
      '    packages:',
      '      - name: "../../layers/agent/po-task"',
      '        config: { limit: 3 }',
      '  mine:',
      '    packages: ["../../packages/mine"]',
      '    extensions: ["./extensions/x.ts", "builtin"]',
      'defaultPreset: copilot',
      'preset:',
      '  copilot: { description: All, layers: [task, mine] }',
      '',
    ].join('\n');
    const files: Record<string, Entry> = {
      ...baseFiles(),
      [`${REAL_POHOME}/presets.yaml`]: { kind: 'file', content: modes },
      '/real/packages/modes/po-help/package.json': { kind: 'file', content: '{"name":"@agimon-ai/po-help"}' },
      '/real/layers/agent/po-task/package.json': { kind: 'file', content: '{"name":"@agimon-ai/po-task"}' },
      '/real/packages/mine/package.json': { kind: 'file', content: '{"name":"mine"}' },
    };
    const test = setup(docker(''), files);
    await test.containers.ready;
    const copy = `${REAL_POHOME}/sandbox-config/w1/presets.yaml`;
    expect(workspaceRun(test.calls)).toContain(`${copy}:${P}/presets.yaml:ro`);
    const written = test.entries.get(copy);
    expect(written?.kind).toBe('file');
    const text = (written as { content: string }).content;
    expect(text).toContain('- "@agimon-ai/po-help"');
    expect(text).toContain('name: "@agimon-ai/po-task"');
    expect(text).not.toContain('../');
    expect(text).not.toContain('./extensions');
    expect(text).toContain('builtin');
    // The host's own file is untouched, and the notice names what the container leaves out.
    expect(test.entries.get(`${REAL_POHOME}/presets.yaml`)).toEqual({ kind: 'file', content: modes });
    expect(test.onNotice).toHaveBeenCalledWith(expect.stringContaining('../../packages/mine, ./extensions/x.ts'));
  });

  it('starts the container of a workspace switched on after hub start, and reports why one cannot start', async () => {
    const files = {
      ...baseFiles(),
      [`${REAL_POHOME}/agent/server/workspaces.json`]: { kind: 'file' as const, content: '[]' },
    };
    const test = setup(docker(''), files);
    await test.containers.ready;
    expect(test.verbs()).toEqual([]);
    await test.containers.start({ id: 'w1', root: '/home/ada/code/app' });
    expect(test.verbs()).toEqual(['image', 'ps', 'run', 'run']);
    expect(test.containers.status('w1')).toMatchObject({ state: 'running', container: { workspaceId: 'w1' } });

    const failing = setup(
      docker('', (args) => (args[1] === '-d' ? { exitCode: 125, stderr: 'no space left' } : undefined)),
      files,
    );
    await expect(failing.containers.start({ id: 'w1', root: '/home/ada/code/app' })).rejects.toThrow('no space left');

    const missing = setup(docker(''), files, { distribution: undefined });
    await expect(missing.containers.start({ id: 'w1', root: '/home/ada/code/app' })).rejects.toThrow(
      CLI_VERSION_REQUIRED,
    );
  });

  it('checks an unavailable engine again on a timer, starts the sandboxed workspaces once it is up, then stops checking', async () => {
    vi.useFakeTimers();
    try {
      let engine: { available: true } | { available: false; reason: string } = {
        available: false,
        reason: 'Docker is not running.',
      };
      const check = vi.fn(() => engine);
      const test = setup(docker(''), baseFiles(), { recheckMs: 1000 }, check);
      const seen: string[] = [];
      test.containers.onChange(() =>
        seen.push(`${test.containers.availability().state}:${test.containers.status('w1')?.state ?? 'none'}`),
      );
      await test.containers.ready;
      expect(test.containers.availability()).toEqual({ state: 'unavailable', reason: 'Docker is not running.' });

      // Still down: checked again, and listeners hear nothing new.
      await vi.advanceTimersByTimeAsync(1000);
      await test.containers.ready;
      expect(check).toHaveBeenCalledTimes(2);
      expect(seen).toEqual(['unavailable:none']);

      engine = { available: true };
      await vi.advanceTimersByTimeAsync(1000);
      await test.containers.ready;
      expect(check).toHaveBeenCalledTimes(3);
      expect(test.containers.availability()).toEqual({ state: 'available' });
      expect(test.containers.status('w1')?.state).toBe('running');
      expect(seen).toEqual(['unavailable:none', 'available:none', 'available:starting', 'available:running']);

      await vi.advanceTimersByTimeAsync(5000);
      expect(check).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('checks availability again before starting a switched-on workspace, without waiting for the timer', async () => {
    const files = {
      ...baseFiles(),
      [`${REAL_POHOME}/agent/server/workspaces.json`]: { kind: 'file' as const, content: '[]' },
    };
    let engine: { available: true } | { available: false; reason: string } = {
      available: false,
      reason: 'Docker is not running.',
    };
    const test = setup(docker(''), files, {}, () => engine);
    await test.containers.ready;
    await expect(test.containers.start({ id: 'w1', root: '/home/ada/code/app' })).rejects.toThrow(
      'Docker is not running.',
    );
    engine = { available: true };
    await test.containers.start({ id: 'w1', root: '/home/ada/code/app' });
    expect(test.containers.availability()).toEqual({ state: 'available' });
    expect(test.containers.status('w1')?.state).toBe('running');
    test.containers.dispose();
  });

  it('stops checking again once disposed', async () => {
    vi.useFakeTimers();
    try {
      const check = vi.fn(() => ({ available: false as const, reason: 'Docker is not running.' }));
      const test = setup(docker(''), baseFiles(), { recheckMs: 1000 }, check);
      await test.containers.ready;
      test.containers.dispose();
      await vi.advanceTimersByTimeAsync(5000);
      expect(check).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers the real path of the sandbox Po home, creating it', async () => {
    const test = setup(docker(''));
    await expect(test.containers.sessionHome('w1')).resolves.toBe(P);
    expect(test.entries.get(P)).toEqual({ kind: 'directory' });
  });

  it('does not enter the engine when a queued boot is admitted after disposal', async () => {
    let admit!: () => void;
    const waiting = new Promise<void>((resolve) => {
      admit = resolve;
    });
    const queued = vi.fn();
    const test = setup(docker(''), baseFiles(), {
      async bootGate(work) {
        queued();
        await waiting;
        return work();
      },
    });
    try {
      await vi.waitFor(() => expect(queued).toHaveBeenCalledOnce());
      test.containers.dispose();
    } finally {
      admit();
      await test.containers.ready;
    }
    expect(test.verbs()).toEqual(['image']);
    expect(test.onNotice).not.toHaveBeenCalled();
  });
  it('never stops a container when disposed, so the next hub start adopts it', async () => {
    const files = { ...baseFiles(), [`${REAL_POHOME}/sandbox-tokens/w1`]: { kind: 'file' as const, content: 't' } };
    const test = setup(docker('abc123\trunning\t41000\n'), files);
    await test.containers.ready;
    test.containers.dispose();
    expect(test.verbs()).not.toContain('stop');
    expect(test.verbs()).not.toContain('rm');
  });
});

describe('bootLimit', () => {
  it('runs at most the permitted boots at once, in arrival order, and frees a permit on failure', async () => {
    const gate = bootLimit(2);
    let active = 0;
    let peak = 0;
    const started: number[] = [];
    const releases: (() => void)[] = [];
    const boot = (id: number) =>
      gate(async () => {
        started.push(id);
        active += 1;
        peak = Math.max(peak, active);
        await new Promise<void>((resolve) => releases.push(resolve));
        active -= 1;
        if (id === 0) throw new Error('boot failed');
      });
    const runs = [0, 1, 2, 3].map(boot);
    const failed = expect(runs[0]).rejects.toThrow('boot failed');
    await vi.waitFor(() => expect(started).toEqual([0, 1]));
    releases[0]?.();
    await vi.waitFor(() => expect(started).toEqual([0, 1, 2]));
    for (const release of releases.slice(1)) release();
    await vi.waitFor(() => expect(started).toEqual([0, 1, 2, 3]));
    releases[3]?.();
    await failed;
    await Promise.all(runs.slice(1));
    expect(peak).toBe(2);
  });
});
