import type { FileSystem } from '@agimon-ai/po-core/platform';
import { PO_SANDBOX_IDENTITY_CONTRACT } from '@agimon-ai/po-core/sandboxIdentity';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Deferred, Effect, Layer } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createSandboxServerRoot } from '../../../src/extensions/workspaces/sessions/(backend)/_lib/serverRoot';
import type { ContainerEngine, ContainerEngineResult } from '../../../src/services/containerEngine/type';
import { containerEnvironment } from '../../../src/services/containerEnvironment';
import { WorkspaceContainers } from '../../../src/services/workspaceContainers';
import type { WorkspaceContainersOptions } from '../../../src/services/workspaceContainers/type';
import { assertWorkspacePlan } from '../../../src/services/workspacePlan';
import { path } from '../../hostPath';

const POHOME = '/home/ada/.po';
const REAL_POHOME = '/real/ada/.po';
const WORKSPACES = '/home/ada/.po/agent/server/workspaces.json';
const DISTRIBUTION = { version: '1.2.3', catalogPackages: ['@agimon-ai/po-help'] };
const IMAGE = `sha256:${'b'.repeat(64)}`;
const WORKSPACE = { id: 'w1', root: '/home/ada/code/app' };

type Entry = { kind: 'file'; content: string } | { kind: 'directory' } | { kind: 'symlink' };
const ok = <T>(value: T) => ({ ok: true as const, value });
const notFound = (file: string) => ({
  ok: false as const,
  error: Object.assign(new Error(`missing ${file}`), { code: 'not_found' }),
});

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

function fakeEngine(handler: (args: readonly string[]) => Partial<ContainerEngineResult> | undefined) {
  const calls: string[][] = [];
  const engine: ContainerEngine = {
    run: vi.fn(async (args: readonly string[]) => {
      calls.push([...args]);
      return { exitCode: 0, stdout: '', stderr: '', ...handler(args) };
    }),
  };
  return { engine, calls };
}

function envEntries(args: readonly string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '-e' && args[i + 1] !== undefined) {
      const pair = args[i + 1]!;
      const eq = pair.indexOf('=');
      env[eq === -1 ? pair : pair.slice(0, eq)] = eq === -1 ? '' : pair.slice(eq + 1);
      i += 1;
    }
  }
  return env;
}

interface SessionBinding {
  readonly profileId: string;
  readonly generation: number;
}

interface SessionSnapshot {
  readonly binding: SessionBinding;
  readonly variables: Readonly<Record<string, string>>;
}

function makeSessionBoundary(initial: SessionSnapshot) {
  let current: SessionSnapshot = initial;
  return {
    switchTo(profileId: string, variables: Readonly<Record<string, string>>): SessionBinding {
      const next = { profileId, generation: current.binding.generation + 1 };
      current = { binding: next, variables };
      return next;
    },
    snapshot(): SessionSnapshot {
      return current;
    },
    runCommand<T>(
      expected: SessionBinding,
      execute: (env: Readonly<Record<string, string>>) => Promise<T>,
    ): Promise<{ ok: true; value: T; binding: SessionBinding } | { ok: false; reason: 'stale-binding' }> {
      if (current.binding.profileId !== expected.profileId || current.binding.generation !== expected.generation) {
        return Promise.resolve({ ok: false, reason: 'stale-binding' });
      }
      const captured = { ...current.variables };
      return execute(captured).then((value) => {
        if (current.binding.profileId !== expected.profileId || current.binding.generation !== expected.generation) {
          return { ok: false as const, reason: 'stale-binding' as const };
        }
        return { ok: true as const, value, binding: expected };
      });
    },
  };
}

describe('po-sandbox workspace and multi-session isolation', () => {
  it('keeps workspace container provisioning free of per-session variables and raw credentials', async () => {
    const stopBroker = vi.fn(async () => undefined);
    const startBroker = vi.fn(async () => ({
      endpoint: { transport: 'unix' as const, socketDirectory: '/tmp/po-broker-w1' },
      token: 'broker-session-token',
      providers: ['anthropic'],
      withheldEnv: ['ANTHROPIC_API_KEY'],
      stop: stopBroker,
    }));
    const { engine, calls } = fakeEngine((args) => {
      if (args[0] === 'image' && args[1] === 'inspect') return { stdout: `${IMAGE}\n` };
      if (args[0] === 'ps') return { stdout: '' };
      if (args[0] === 'run' && args[1] === '-d') return { stdout: 'cid-w1\n' };
      return undefined;
    });
    const { fs } = memoryFs({
      [`${REAL_POHOME}/agent/server/workspaces.json`]: {
        kind: 'file',
        content: JSON.stringify([{ id: 'w1', root: '/home/ada/code/app', sandbox: 'container' }]),
      },
    });
    const options: WorkspaceContainersOptions = {
      path,
      invocation: { runExit: Effect.runPromiseExit },
      engine,
      fs,
      poHome: POHOME,
      workspacesFile: WORKSPACES,
      environment: {
        HOME: '/home/ada',
        TERM: 'xterm-256color',
        ANTHROPIC_API_KEY: 'sk-real-host-secret',
        UNBROKERED_API_KEY: 'sk-unbrokered-secret',
        PO_ENV_PROFILE: 'session-a-profile',
        DATABASE_URL: 'postgres://session-a/db',
        SESSION_SECRET: 'must-not-enter-container',
      },
      distribution: DISTRIBUTION,
      credentialBroker: { enabled: true, required: true, startBroker },
      allocatePort: async () => 41234,
      createToken: () => 'auth-token-w1',
      setMode: async () => undefined,
      containerUser: async () => ({ uid: 1000, gid: 1000 }),
      onNotice: vi.fn(),
    };

    const containers = new WorkspaceContainers(options, async () => ({ available: true }));
    await containers.ready;

    const runCall = calls.find((call) => call[0] === 'run' && call[1] === '-d');
    expect(runCall).toBeDefined();
    expect(startBroker).toHaveBeenCalledTimes(1);
    const projected = envEntries(runCall!);
    expect(projected.ANTHROPIC_API_KEY).toBe('broker-session-token');
    expect(projected.PO_BROKER_PROVIDERS).toBe('anthropic');
    expect(projected.PO_BROKER_SOCKET).toBe('/run/po/broker.sock');
    expect(projected.TERM).toBe('xterm-256color');
    expect(Object.values(projected)).not.toContain('sk-real-host-secret');
    expect(Object.values(projected)).not.toContain('sk-unbrokered-secret');
    expect(projected).not.toHaveProperty('UNBROKERED_API_KEY');
    expect(projected).not.toHaveProperty('PO_ENV_PROFILE');
    expect(projected).not.toHaveProperty('DATABASE_URL');
    expect(projected).not.toHaveProperty('SESSION_SECRET');
    expect(runCall).toContain(IMAGE);

    // Confirm a workspace plan without a broker rejects any non-workspace env var.
    expect(() =>
      assertWorkspacePlan(path, runCall!, {
        poHome: REAL_POHOME,
        poHomeSources: [
          `${REAL_POHOME}/sandboxes/w1`,
          `${REAL_POHOME}/agent/po-host-artifacts`,
          `${REAL_POHOME}/sandbox-tokens/w1`,
        ],
      }),
    ).toThrow(/cannot receive|cannot mount/);

    containers.dispose();
    expect(stopBroker).toHaveBeenCalledTimes(1);
  });

  it('keeps one workspace container and broker running while two sessions switch A -> B -> A independently with late results fenced', async () => {
    const stopBroker = vi.fn(async () => undefined);
    const startBroker = vi.fn(async () => ({
      endpoint: { transport: 'tcp' as const, port: 54321 },
      token: 'broker-token-w1',
      providers: ['anthropic'],
      withheldEnv: ['ANTHROPIC_API_KEY'],
      stop: stopBroker,
    }));
    const { engine, calls } = fakeEngine((args) => {
      if (args[0] === 'image' && args[1] === 'inspect') return { stdout: `${IMAGE}\n` };
      if (args[0] === 'ps') return { stdout: '' };
      if (args[0] === 'run' && args[1] === '-d') return { stdout: 'cid-shared-w1\n' };
      return undefined;
    });
    const { fs } = memoryFs({
      [`${REAL_POHOME}/agent/server/workspaces.json`]: {
        kind: 'file',
        content: JSON.stringify([{ id: 'w1', root: '/home/ada/code/app', sandbox: 'container' }]),
      },
    });
    const containers = new WorkspaceContainers(
      {
        path,
        invocation: { runExit: Effect.runPromiseExit },
        engine,
        fs,
        poHome: POHOME,
        workspacesFile: WORKSPACES,
        environment: { HOME: '/home/ada', ANTHROPIC_API_KEY: 'sk-host-only' },
        distribution: DISTRIBUTION,
        credentialBroker: { enabled: true, required: true, startBroker },
        allocatePort: async () => 41235,
        createToken: () => 'auth-token-shared',
        setMode: async () => undefined,
        containerUser: async () => ({ uid: 1000, gid: 1000 }),
        onNotice: vi.fn(),
      },
      async () => ({ available: true }),
    );
    await containers.ready;

    // Two session-scoped sandbox server roots share the workspace container without resolving environment contracts.
    const resolvedContracts: string[] = [];
    type ScopeAccess = Effect.Success<typeof PO_SERVER_SCOPE_CONTRACT>;
    const makeScope = (sessionId: string): ScopeAccess =>
      ({
        resolve: (contract: { readonly key?: string }) => {
          resolvedContracts.push(`${sessionId}:${contract.key ?? 'unknown'}`);
          if (contract === PO_SANDBOX_IDENTITY_CONTRACT) {
            return { provider: 'container', workspaceId: 'w1' };
          }
          return undefined;
        },
      }) as unknown as ScopeAccess;

    const rootA = await Effect.runPromise(
      createSandboxServerRoot.pipe(Effect.provide(Layer.succeed(PO_SERVER_SCOPE_CONTRACT, makeScope('session-a')))),
    );
    const rootB = await Effect.runPromise(
      createSandboxServerRoot.pipe(Effect.provide(Layer.succeed(PO_SERVER_SCOPE_CONTRACT, makeScope('session-b')))),
    );
    expect(rootA.service).toBeDefined();
    expect(rootB.service).toBeDefined();
    expect(resolvedContracts.some((entry) => entry.includes('environment') || entry.includes('shell-variables'))).toBe(
      false,
    );

    // Both sessions share the same sandbox home without restarting the container or broker.
    expect(await containers.sessionHome(WORKSPACE.id)).toBe(`${REAL_POHOME}/sandboxes/w1`);
    expect(await containers.sessionHome(WORKSPACE.id)).toBe(`${REAL_POHOME}/sandboxes/w1`);

    const sessionA = makeSessionBoundary({
      binding: { profileId: 'env-a', generation: 1 },
      variables: { APP_ENV: 'alpha', SESSION_OWNER: 'a-1' },
    });
    const sessionB = makeSessionBoundary({
      binding: { profileId: 'env-b', generation: 1 },
      variables: { APP_ENV: 'beta', SESSION_OWNER: 'b-1' },
    });

    const gateA1 = Deferred.makeUnsafe<void>();
    const a1Binding = sessionA.snapshot().binding;
    const b1Binding = sessionB.snapshot().binding;

    // Launch a slow command in Session A under env-a@1.
    const lateA1Promise = sessionA.runCommand(a1Binding, async (env) => {
      await Effect.runPromise(Deferred.await(gateA1));
      return env;
    });

    // Session B runs concurrently under env-b@1 with zero leakage from Session A.
    const b1Result = await sessionB.runCommand(b1Binding, async (env) => env);
    expect(b1Result).toEqual({
      ok: true,
      binding: { profileId: 'env-b', generation: 1 },
      value: { APP_ENV: 'beta', SESSION_OWNER: 'b-1' },
    });

    // Session A switches A@1 -> B@2 -> A@3 while A@1 is still in flight.
    const a2Binding = sessionA.switchTo('env-b', { APP_ENV: 'beta-from-a', SESSION_OWNER: 'a-2' });
    const a2Result = await sessionA.runCommand(a2Binding, async (env) => env);
    expect(a2Result).toEqual({
      ok: true,
      binding: { profileId: 'env-b', generation: 2 },
      value: { APP_ENV: 'beta-from-a', SESSION_OWNER: 'a-2' },
    });

    const a3Binding = sessionA.switchTo('env-a', { APP_ENV: 'alpha-again', SESSION_OWNER: 'a-3' });
    const a3Result = await sessionA.runCommand(a3Binding, async (env) => env);
    expect(a3Result).toEqual({
      ok: true,
      binding: { profileId: 'env-a', generation: 3 },
      value: { APP_ENV: 'alpha-again', SESSION_OWNER: 'a-3' },
    });

    // Release the late A@1 command after returning to env-a@3: it must be rejected by generation mismatch.
    await Effect.runPromise(Deferred.succeed(gateA1, undefined));
    const lateA1Result = await lateA1Promise;
    expect(lateA1Result).toEqual({ ok: false, reason: 'stale-binding' });

    // Session B remained untouched throughout Session A's switches.
    const b1After = await sessionB.runCommand(b1Binding, async (env) => env);
    expect(b1After).toEqual({
      ok: true,
      binding: { profileId: 'env-b', generation: 1 },
      value: { APP_ENV: 'beta', SESSION_OWNER: 'b-1' },
    });

    // Container and broker were never restarted, stopped, removed, or rebuilt.
    const runCalls = calls.filter((call) => call[0] === 'run' && call[1] === '-d');
    const restartVerbs = calls.filter((call) => call[0] === 'stop' || call[0] === 'rm' || call[0] === 'build');
    expect(runCalls).toHaveLength(1);
    expect(restartVerbs).toHaveLength(0);
    expect(startBroker).toHaveBeenCalledTimes(1);
    expect(stopBroker).not.toHaveBeenCalled();

    containers.dispose();
  });

  it('drops arbitrary session variables and unbrokered credentials in containerEnvironment', () => {
    const projected = containerEnvironment(
      {
        LANG: 'en_US.UTF-8',
        ANTHROPIC_API_KEY: 'raw-anthropic',
        OPENAI_API_KEY: 'raw-openai',
        PO_SESSION_ENV: 'session-only',
        DATABASE_URL: 'postgres://private',
      },
      {
        endpoint: { transport: 'unix', socketDirectory: '/tmp/po-broker-iso' },
        token: 'broker-token',
        providers: ['anthropic'],
        withheldEnv: ['ANTHROPIC_API_KEY'],
      },
    );

    expect(projected).toEqual({
      LANG: 'en_US.UTF-8',
      ANTHROPIC_API_KEY: 'broker-token',
      PO_BROKER_SOCKET: '/run/po/broker.sock',
      PO_BROKER_PORT: '8317',
      PO_BROKER_PROVIDERS: 'anthropic',
    });
    expect(projected).not.toHaveProperty('OPENAI_API_KEY');
    expect(projected).not.toHaveProperty('PO_SESSION_ENV');
    expect(projected).not.toHaveProperty('DATABASE_URL');
  });
});
