import type { PoCodemodeNamespace, PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessExecutionContext, PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { PoIsolateRequest, PoIsolateResult, PoIsolateService } from '@agimon-ai/po-core/platform';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

import { createCodemodeRegistry } from '../../../src/services/codemodeRegistry';
import { createCodemodeSurface, memberAllowed } from '../../../src/services/codemodeSurface';
import { createCodemodeTools } from '../../../src/services/codemodeTools';
import { createFilesNamespace } from '../../../src/services/filesNamespace';

type Loose = { readonly [key: string]: Loose } & ((...args: unknown[]) => Loose);
type Script = (globals: Loose, request: PoIsolateRequest) => unknown;

function fakeIsolate(scripts: Record<string, Script>, liveObjects = false): PoIsolateService {
  return {
    abiVersion: 1,
    liveObjects,
    async run(request): Promise<PoIsolateResult> {
      try {
        return { ok: true, value: await scripts[request.source]!(request.globals as unknown as Loose, request) };
      } catch (error) {
        return { ok: false, error: { kind: 'error', name: (error as Error).name, message: (error as Error).message } };
      }
    },
  };
}

const baseExecution = {
  sessionId: 'session-1',
  cwd: '/repo',
  repoRoot: '/repo',
  environment: {},
} as unknown as PoHeadlessExecutionContext;

const textOf = (result: { content: { type: string; text?: string }[] }) =>
  result.content.map((part) => part.text ?? '').join('\n');

function forkExec(
  overrides: Partial<PoHeadlessExecutionContext> & {
    readonly forkReadonly?: boolean;
    readonly allowedMembers?: Readonly<Record<string, readonly string[]>>;
  } = {},
): PoHeadlessExecutionContext {
  return {
    ...baseExecution,
    caller: 'child',
    restrictedTools: ['read', 'grep', 'find', 'ls'],
    forkReadonly: true,
    ...overrides,
  } as unknown as PoHeadlessExecutionContext;
}

function makeHost(): PoHeadlessHostService {
  return {
    context: baseExecution,
    isSourceActive: () => true,
    allowsToolCapability: () => true,
    subscribeSelection: () => () => {},
    registerResource: () => ({ dispose() {} }),
    registerToolRestriction: () => ({ dispose() {} }),
  } as unknown as PoHeadlessHostService;
}

describe('fork-readonly codemode enforcement', () => {
  it('translates forkReadonly execution to run.caller === "fork-readonly" and hides it from main and ordinary child', async () => {
    const registry = createCodemodeRegistry();
    const seenCallers: PoCodemodeRun['caller'][] = [];
    registry.register('@agimon-ai/po-task', {
      name: 'tasks',
      summary: 'Tasks projection',
      declarations:
        'declare const tasks: { list(): Promise<string[]>; inspect(): Promise<string>; upsert(): Promise<void>; };',
      portable: true,
      access: {
        childScope: 'session-only',
        caller: 'any',
        effect: 'read',
        members: {
          list: { caller: 'any', effect: 'read' },
          inspect: { caller: 'fork-readonly', effect: 'read' },
          upsert: { caller: 'any', effect: 'write' },
        },
      },
      bind(run) {
        seenCallers.push(run.caller);
        return {
          list: async () => ['t1'],
          inspect: async () => 'fork-only',
          upsert: async () => {},
        };
      },
    });

    const restricted = fakeIsolate({
      run: async (globals) => ({
        list: await Promise.resolve(globals.tasks.list()),
        inspect: await Promise.resolve(globals.tasks.inspect()),
        hasUpsert: 'upsert' in globals.tasks,
      }),
    });
    const tools = createCodemodeTools({
      registry,
      isolate: () => fakeIsolate({}, true),
      restrictedIsolate: () => restricted,
    });

    const result = await tools.exec.execute(
      'call-1',
      { code: 'run' },
      undefined,
      undefined,
      forkExec({ allowedMembers: { tasks: ['list', 'inspect', 'upsert'] } }),
    );
    expect(result.isError).toBeFalsy();
    expect(seenCallers).toEqual(['fork-readonly']);
    expect(textOf(result)).toContain('t1');
    expect(textOf(result)).toContain('fork-only');
    expect(textOf(result)).toContain('"hasUpsert": false');

    const ns = registry.list()[0]!;
    // Ordinary child (with or without restrictedTools) must never see caller: 'fork-readonly'.
    expect(memberAllowed(registry, ns, 'inspect', { ...baseExecution, caller: 'child' })).toBe(false);
    expect(
      memberAllowed(registry, ns, 'inspect', { ...baseExecution, caller: 'child', restrictedTools: ['read'] }),
    ).toBe(false);
    // Main caller must not see caller: 'fork-readonly'.
    expect(memberAllowed(registry, ns, 'inspect', { ...baseExecution, caller: 'main' })).toBe(false);
  });

  it('fails closed when forkReadonly is paired with main caller or missing restrictedTools', async () => {
    const registry = createCodemodeRegistry();
    const tools = createCodemodeTools({
      registry,
      isolate: () => fakeIsolate({}, true),
      restrictedIsolate: () => fakeIsolate({}, false),
    });

    const mainRes = await tools.exec.execute(
      'c1',
      { code: 'noop' },
      undefined,
      undefined,
      forkExec({ caller: 'main' }),
    );
    expect(mainRes.isError).toBe(true);
    expect(textOf(mainRes)).toContain('child caller');

    const noRestricted = await tools.exec.execute(
      'c2',
      { code: 'noop' },
      undefined,
      undefined,
      forkExec({ restrictedTools: undefined }),
    );
    expect(noRestricted.isError).toBe(true);
    expect(textOf(noRestricted)).toContain('restrictedTools');

    const surface = createCodemodeSurface({
      registry,
      isolate: () => fakeIsolate({}, true),
      restrictedIsolate: () => fakeIsolate({}, false),
    });
    expect(surface.surface(fakeIsolate({}, true), forkExec())).toEqual([]);
    expect(surface.surface(fakeIsolate({}, false), forkExec({ restrictedTools: undefined }))).toEqual([]);
  });

  it('enforces allowedMembers, read-only effect, no approvals, and no shell namespace', () => {
    const registry = createCodemodeRegistry();
    const ns: PoCodemodeNamespace = {
      name: 'notes',
      summary: 'Notes',
      declarations:
        'declare const notes: { read(): string; write(): void; unknown(): string; session(): string; approved(): string; mainOnly(): string; };',
      portable: true,
      access: {
        childScope: 'session-only',
        caller: 'any',
        members: {
          read: { caller: 'any', effect: 'read' },
          write: { caller: 'any', effect: 'write' },
          unknown: { caller: 'any' },
          session: { caller: 'any', effect: 'session' },
          approved: { caller: 'any', effect: 'read' },
          mainOnly: { caller: 'main', effect: 'read', forkReadonly: true },
        },
      },
      approval: {
        approved: { requirement: 'ask', describe: () => ({ title: 'Approve', summary: 'approve' }) },
      },
      bind: () => ({}),
    };
    registry.register('@agimon-ai/po-notes', ns);
    registry.register('@agimon-ai/po-codemode', {
      name: 'shell',
      summary: 'Shell',
      declarations: 'declare const shell: { bash(cmd: string): Promise<string>; };',
      portable: true,
      childTools: ['bash'],
      access: { childScope: 'honors-run-child', caller: 'any', effect: 'write' },
      bind: () => ({}),
    });
    const shellNs = registry.list().find((entry) => entry.name === 'shell')!;

    // No allowedMembers -> fail closed for non-native namespaces.
    expect(memberAllowed(registry, ns, 'read', forkExec())).toBe(false);
    const execCtx = forkExec({
      restrictedTools: ['read', 'bash'],
      childAllowsEffect: () => true,
      allowedMembers: {
        notes: ['read', 'write', 'unknown', 'session', 'approved', 'mainOnly'],
        shell: ['bash'],
      },
    });
    expect(memberAllowed(registry, ns, 'read', execCtx)).toBe(true);
    expect(memberAllowed(registry, ns, 'write', execCtx)).toBe(false);
    expect(memberAllowed(registry, ns, 'unknown', execCtx)).toBe(false);
    expect(memberAllowed(registry, ns, 'session', execCtx)).toBe(false);
    expect(memberAllowed(registry, ns, 'approved', execCtx)).toBe(false);
    expect(memberAllowed(registry, ns, 'mainOnly', execCtx)).toBe(false);
    expect(memberAllowed(registry, shellNs, 'bash', execCtx)).toBe(false);

    // Explicitly omitted member fails closed.
    expect(memberAllowed(registry, ns, 'read', forkExec({ allowedMembers: { notes: [] } }))).toBe(false);
  });

  it('requires a liveObjects: false isolate and blocks scripts, background, run_script, and imports', async () => {
    const registry = createCodemodeRegistry();
    registry.register('@agimon-ai/po-task', {
      name: 'tasks',
      summary: 'Tasks',
      declarations: 'declare const tasks: { list(): Promise<string[]>; };',
      portable: true,
      access: { childScope: 'session-only', caller: 'any', effect: 'read' },
      bind: () => ({ list: async () => ['a'] }),
    });

    const save = vi.fn(async () => ({ specifier: 'session:exec-1', path: '/tmp/exec-1.ts' }));
    const saveLog = vi.fn(async () => '/tmp/exec-1.log');
    const listScripts = vi.fn(async () => [
      { specifier: 'session:exec-1', path: '/tmp/exec-1.ts', description: 'saved script' },
    ]);

    const toolsNoBounded = createCodemodeTools({
      registry,
      isolate: () => fakeIsolate({}, true),
    });
    const noBounded = await toolsNoBounded.exec.execute('c0', { code: 'x' }, undefined, undefined, forkExec());
    expect(noBounded.isError).toBe(true);

    let importError = '';
    const tools = createCodemodeTools({
      registry,
      isolate: () => fakeIsolate({}, true),
      restrictedIsolate: () =>
        fakeIsolate({
          test: async (globals, request) => {
            try {
              await request.resolveImport?.('node:fs');
            } catch (err) {
              importError = err instanceof Error ? err.message : String(err);
            }
            console.log('hi');
            return await Promise.resolve(globals.tasks.list());
          },
        }),
      scripts: {
        save,
        saveLog,
        list: listScripts,
        resolve: async () => ({ id: '/tmp/exec-1.ts', source: 'x' }),
      },
    });

    const bg = await tools.exec.execute('c1', { code: 'test', background: true }, undefined, undefined, forkExec());
    expect(bg.isError).toBe(true);

    const rs = await tools.runScript.execute('c2', { path: 'session:exec-1' }, undefined, undefined, forkExec());
    expect(rs.isError).toBe(true);
    expect(textOf(rs)).toContain('unavailable');

    const disc = await tools.discover.execute(
      'c3',
      {},
      undefined,
      undefined,
      forkExec({ allowedMembers: { tasks: ['list'] } }),
    );
    expect(disc.isError).toBeFalsy();
    expect(textOf(disc)).not.toContain('saved script');
    expect(textOf(disc)).not.toContain('session:exec-1');
    expect(listScripts).not.toHaveBeenCalled();

    const runRes = await tools.exec.execute(
      'c4',
      { code: 'test' },
      undefined,
      undefined,
      forkExec({ allowedMembers: { tasks: ['list'] } }),
    );
    expect(runRes.isError).toBeFalsy();
    expect(importError).toContain('unavailable');
    expect(save).not.toHaveBeenCalled();
    expect(saveLog).not.toHaveBeenCalled();
  });

  it('enforces live revocation and dynamic access resolution on captured closures', async () => {
    const registry = createCodemodeRegistry();
    let allowed = true;
    const listImpl = vi.fn(async () => ['secret']);
    const dynImpl = vi.fn(async () => 'ok');
    registry.register('@agimon-ai/po-task', {
      name: 'tasks',
      summary: 'Tasks',
      declarations:
        'declare const tasks: { list(): Promise<string[]>; query(args: { write?: boolean }): Promise<string>; };',
      portable: true,
      access: {
        childScope: 'session-only',
        caller: 'any',
        effect: 'read',
        resolve: (memberPath, args) =>
          memberPath === 'query' && (args[0] as { write?: boolean } | undefined)?.write
            ? { effect: 'write' }
            : undefined,
      },
      bind: () => ({ list: listImpl, query: dynImpl }),
    });

    const tools = createCodemodeTools({
      registry,
      isolate: () => fakeIsolate({}, true),
      restrictedIsolate: () =>
        fakeIsolate({
          revokeClosure: async (globals) => {
            const fn = globals.tasks.list;
            allowed = false;
            return await Promise.resolve(fn());
          },
          dynamicWrite: async (globals) => await Promise.resolve(globals.tasks.query({ write: true })),
        }),
    });

    const ctx = forkExec({
      allowedMembers: { tasks: ['list', 'query'] },
      verifyChildMember: async () => allowed,
    });

    const revoked = await tools.exec.execute('c1', { code: 'revokeClosure' }, undefined, undefined, ctx);
    expect(revoked.isError).toBe(true);
    expect(listImpl).not.toHaveBeenCalled();

    allowed = true;
    const dyn = await tools.exec.execute('c2', { code: 'dynamicWrite' }, undefined, undefined, ctx);
    expect(dyn.isError).toBe(true);
    expect(dynImpl).not.toHaveBeenCalled();
  });

  it('restricts filesNamespace to read/grep/find/ls, stamps forkReadonly, and verifies reads', async () => {
    const registry = createCodemodeRegistry();
    const files = createFilesNamespace(registry, makeHost(), []);
    const executedContexts: PoHeadlessExecutionContext[] = [];
    const readTool = {
      name: 'read',
      label: 'Read',
      description: 'Read',
      parameters: Type.Object({ path: Type.String() }),
      execute: vi.fn(async (_id, _params, _sig, _upd, ctx: PoHeadlessExecutionContext) => {
        executedContexts.push(ctx);
        return { content: [{ type: 'text' as const, text: 'hello' }] };
      }),
    };
    const writeTool = {
      name: 'write',
      label: 'Write',
      description: 'Write',
      parameters: Type.Object({ path: Type.String(), content: Type.String() }),
      execute: vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'wrote' }] })),
    };
    files.register('pkg', readTool);
    files.register('pkg', writeTool);
    files.register('pkg', { ...readTool, name: 'find', effect: 'write' });
    files.register('pkg', { ...readTool, name: 'ls', mainAgentOnly: true });
    files.register('pkg', {
      ...readTool,
      name: 'grep',
      approval: { requirement: 'ask', describe: () => ({ title: 'Approve', summary: 'approve' }) },
    });
    files.isolate(true);

    const ns = registry.list().find((entry) => entry.name === 'files')!;
    expect(ns.access?.members?.read).toEqual({ effect: 'read', forkReadonly: true });
    for (const name of ['ls', 'grep', 'find']) expect(memberAllowed(registry, ns, name, forkExec())).toBe(false);
    const verify = vi.fn(async () => true);
    const bound = ns.bind({
      sessionId: 'session-1',
      caller: 'fork-readonly',
      callerToolNames: ['read', 'write'],
      child: { cwd: '/child', environment: {}, verify },
      signal: new AbortController().signal,
      onDispose: () => {},
    });

    expect(Object.keys(bound)).toEqual(['read']);
    await (bound.read as (args: { path: string }) => Promise<unknown>)({ path: 'a.txt' });
    expect(verify).toHaveBeenCalledWith('read');
    expect(executedContexts[0]?.caller).toBe('child');
    expect((executedContexts[0] as unknown as { forkReadonly?: boolean }).forkReadonly).toBe(true);
    expect(executedContexts[0]?.cwd).toBe('/child');

    // Revoking verify blocks subsequent reads before tool.execute runs.
    verify.mockResolvedValueOnce(false);
    await expect((bound.read as (args: { path: string }) => Promise<unknown>)({ path: 'b.txt' })).rejects.toThrow(
      'revoked',
    );
    expect(readTool.execute).toHaveBeenCalledTimes(1);
    expect(writeTool.execute).not.toHaveBeenCalled();
  });

  it('rejects guestSource combined with fork-readonly member stripping', () => {
    const registry = createCodemodeRegistry();
    expect(() =>
      registry.register('@agimon-ai/po-test', {
        name: 'bad',
        summary: 'Bad',
        declarations: 'declare const bad: { a(): void; };',
        portable: true,
        guestSource: '(host) => host',
        access: { members: { a: { caller: 'fork-readonly', effect: 'read' } } },
        bind: () => ({ a: () => {} }),
      }),
    ).toThrow(/guestSource/);
  });
});

it('rechecks a captured fork method and warm discovery after parent member revocation', async () => {
  const registry = createCodemodeRegistry();
  const inspect = vi.fn(async () => 'visible');
  const forbidden = vi.fn();
  registry.register('pkg', {
    name: 'notes',
    summary: 'Notes',
    declarations: 'declare const notes: { inspect(): string; change(): void; gated(): string; };',
    portable: true,
    access: {
      childScope: 'session-only',
      caller: 'any',
      effect: 'read',
      members: { change: { effect: 'write' } },
    },
    approval: { gated: { requirement: 'ask', describe: forbidden } },
    bind: () => ({ inspect, change: forbidden, gated: forbidden }),
  });
  let allowed = true;
  const context = forkExec({
    allowedMembers: { notes: ['inspect', 'change', 'gated'] },
    childAllowsMember: () => allowed,
  });
  const isolate = fakeIsolate({
    run: async (globals) => {
      expect(Object.keys(globals.notes)).toEqual(['inspect']);
      const captured = globals.notes.inspect;
      await expect(captured()).resolves.toBe('visible');
      allowed = false;
      await expect(captured()).rejects.toMatchObject({ code: 'gate/inactive_namespace', ran: false });
      return 'revocation checked';
    },
  });
  const tools = createCodemodeTools({ registry, isolate: () => isolate, restrictedIsolate: () => isolate });
  const discover = async () =>
    textOf(await tools.discover.execute('d', { namespace: 'notes' }, undefined, undefined, context));
  const before = await discover();
  expect(before).toContain('inspect()');
  expect(before).not.toMatch(/change\(|gated\(/u);
  const result = await tools.exec.execute('e', { code: 'run' }, undefined, undefined, context);
  expect(textOf(result)).toContain('revocation checked');
  expect(await discover()).not.toContain('inspect()');
  expect(inspect).toHaveBeenCalledTimes(1);
  expect(forbidden).not.toHaveBeenCalled();
});
