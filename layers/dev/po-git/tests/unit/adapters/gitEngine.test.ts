import type { PoPlatform, Shell } from '@agimon-ai/po-core/platform';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PoServerScope,
  type PoServerHostService,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, Exit, Scope } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../../generated/server';
import { GIT_ENGINE_CONTRACT } from '../../../src/schemas/gitEngine';
import { createGitOperationDependencies } from '../../../src/services/gitDependencies';
import { workspaceGitEngine } from '../../../src/services/workspaceGitEngine';

const policy = { profilePattern: 'profiles/{profile}.json', baseFolders: [], excludeFolders: [] };
const scopes: PoServerScope[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
});

const registration = () => ({ mounted: true, dispose() {} });
function serverHost(scope: 'workspace' | 'session', environment: Record<string, string>): PoServerHostService {
  return {
    scope,
    context: { environment },
    registerApi: registration,
    registerChannel: registration,
    registerMethod: registration,
    mounted: () => [],
    mountedChannels: () => [],
  } as unknown as PoServerHostService;
}

/** A platform whose execution env is the given shell: serving binds it as both po/fs and po/shell. */
function platform(shell: Pick<Shell, 'exec'>): PoPlatform {
  const { hostProcess, hostRuntime } = createNodePlatform({ homeDirectory: '/home/po' });
  return {
    homeDirectory: '/home/po',
    hostProcess,
    hostRuntime,
    env: () => ({ ...shell, cleanup: vi.fn() }),
  } as unknown as PoPlatform;
}

/** A served workspace (beneath a host) with this package installed. */
async function workspace(shell: Pick<Shell, 'exec'>) {
  const host = await PoServerScope.open('host');
  scopes.push(host);
  const ws = await PoServerScope.open('workspace', host);
  await ws.serve({
    host: serverHost('workspace', { SESSION: 'must-not-be-captured' }),
    platform: platform(shell),
  });
  await ws.install([serverPlugin]);
  return { host, workspace: ws };
}

/** The engine build alone, with the shell attached only when given, in a scope the test closes. */
async function engineOnly(shell?: Pick<Shell, 'exec'>) {
  const scope = Effect.runSync(Scope.make());
  const serverScope = {
    follow: (_contract: unknown, attach: (value: unknown) => (() => void) | void) => {
      const cleanup = shell === undefined ? undefined : attach(shell);
      return () => cleanup?.();
    },
  } as unknown as PoServerScopeService;
  const engine = await Effect.runPromise(
    workspaceGitEngine.pipe(
      Effect.provideService(PoInvocation, { runExit: Effect.runPromiseExit }),
      Effect.provideService(PO_SERVER_SCOPE_CONTRACT, serverScope),
      Effect.provideService(PO_FS_CONTRACT, {} as never),
      Effect.provideService(Scope.Scope, scope),
    ),
  );
  return { engine, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}

it('provides the engine to the workspace and descendant sessions, never the host, with request-local environments', async () => {
  const exec = vi.fn<Shell['exec']>(async (_command, options, context) => {
    expect(options).toMatchObject({ inheritEnv: false, timeout: 120_000, cwd: '/repo' });
    expect(context.abortSignal).toBeInstanceOf(AbortSignal);
    await Promise.resolve();
    options!.onOutput!(`profiles/${options!.env!.SESSION}.json\n`, context, { stream: 'stdout' });
    return { ok: true, value: { exitCode: 0 } };
  });
  const { host, workspace: ws } = await workspace({ exec });
  const engine = ws.resolve(GIT_ENGINE_CONTRACT)!;
  expect(engine).toBeDefined();
  // The engine is workspace-scoped: the host level cannot even name it.
  expect(() => host.resolve(GIT_ENGINE_CONTRACT)).toThrow('cannot see the workspace contract');
  const seen: string[][] = [];
  seen.push(
    await engine.profiles('/repo', policy, {
      environment: { SESSION: 'one', OMIT: undefined },
      signal: new AbortController().signal,
    }),
  );
  await Promise.all(
    ['one', 'two'].map(async (name) => {
      const session = await PoServerScope.open('session', ws);
      const visible = session.resolve(GIT_ENGINE_CONTRACT);
      expect(visible).toBe(engine);
      seen.push(
        await visible!.profiles('/repo', policy, {
          environment: { SESSION: name },
          signal: new AbortController().signal,
        }),
      );
      await session.dispose();
    }),
  );
  expect(seen.toSorted((left, right) => left.join().localeCompare(right.join()))).toEqual([
    ['full', 'one'],
    ['full', 'one'],
    ['full', 'two'],
  ]);
  expect(exec.mock.calls.map((call) => call[1]!.env!.SESSION).sort()).toEqual(['one', 'one', 'two']);
  for (const call of exec.mock.calls) expect(Object.keys(call[1]!.env!)).toEqual(['SESSION']);
  await ws.dispose();
  expect(() => ws.resolve(GIT_ENGINE_CONTRACT)).not.toThrow();
  expect(ws.resolve(GIT_ENGINE_CONTRACT)).toBeUndefined();
  await expect(
    engine.profiles('/repo', policy, { environment: {}, signal: new AbortController().signal }),
  ).rejects.toThrow();
});

it('fails clearly when the host shell is missing', async () => {
  const { engine, close } = await engineOnly();
  await expect(
    engine.profiles('/repo', policy, { environment: {}, signal: new AbortController().signal }),
  ).rejects.toThrow('requires the host shell (po/shell)');
  await close();
});

it.each(['operation', 'workspace'] as const)('cancels in-flight shell work on %s cancellation', async (kind) => {
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const exec = vi.fn<Shell['exec']>(async (_command, _options, context) => {
    started();
    await new Promise<void>((_resolve, reject) =>
      context.abortSignal!.addEventListener('abort', () => reject(context.abortSignal!.reason), { once: true }),
    );
    return { ok: true, value: { exitCode: 0 } };
  });
  const { workspace: ws } = await workspace({ exec });
  const controller = new AbortController();
  const pending = ws
    .resolve(GIT_ENGINE_CONTRACT)!
    .profiles('/repo', policy, { environment: { SESSION: kind }, signal: controller.signal });
  const rejected = expect(pending).rejects.toThrow();
  await ready;
  if (kind === 'operation') controller.abort(new Error('cancel operation'));
  else await ws.dispose();
  await rejected;
  expect(exec).toHaveBeenCalledOnce();
});

it('refuses overflowing command output instead of using truncated Git results', async () => {
  const { engine, close } = await engineOnly({
    exec: async (_command, options, context) => {
      options!.onOutput!('x'.repeat(4 * 1024 * 1024 + 1), context, { stream: 'stdout' });
      expect(context.abortSignal!.aborted).toBe(true);
      return { ok: true, value: { exitCode: 0 } };
    },
  });
  await expect(
    engine.profiles('/repo', policy, { environment: {}, signal: new AbortController().signal }),
  ).rejects.toThrow('output exceeded');
  await close();
});

it('withdraws operation dependency engine and filesystem reads when their generation ends', async () => {
  const exec = vi.fn<Shell['exec']>(async (_command, options, context) => {
    options!.onOutput!('profiles/dev.json\n', context, { stream: 'stdout' });
    return { ok: true, value: { exitCode: 0 } };
  });
  const { workspace: ws } = await workspace({ exec });
  const lifetime = new AbortController();
  const deps = createGitOperationDependencies({
    scope: ws,
    host: serverHost('workspace', {}),
    signal: lifetime.signal,
  });
  expect(deps.gitEngine?.()).toBe(ws.resolve(GIT_ENGINE_CONTRACT));
  const retainedEngine = deps.gitEngine!()!;
  expect(
    await retainedEngine.profiles('/repo', policy, { environment: {}, signal: new AbortController().signal }),
  ).toEqual(['full', 'dev']);
  lifetime.abort();
  await ws.dispose();
  expect(deps.gitEngine!()).toBeUndefined();
  await expect(deps.worktreeConfig!('/after-disposal')).rejects.toThrow('filesystem is unavailable');
  await expect(
    retainedEngine.profiles('/repo', policy, { environment: {}, signal: new AbortController().signal }),
  ).rejects.toThrow();
});
