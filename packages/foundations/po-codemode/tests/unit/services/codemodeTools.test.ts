import type { PoApprovalRequest, PoApprovalService } from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace, PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessExecutionContext, PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { translateMessage } from '@agimon-ai/po-core/locale';
import type { PoOperationCall, PoOperationRunner } from '@agimon-ai/po-core/operationHook';
import type { FileSystem, PoIsolateRequest, PoIsolateResult, PoIsolateService } from '@agimon-ai/po-core/platform';
import { createPoTelemetry, subscribeTelemetryRecords } from '@agimon-ai/po-core/telemetry';
import { Context, Effect, Logger, References, Tracer } from 'effect';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

import { createCodemodeRegistry } from '../../../src/services/codemodeRegistry';
import { createCodemodeTools } from '../../../src/services/codemodeTools';
import { createFilesNamespace } from '../../../src/services/filesNamespace';
import { REAL_NAMESPACES } from '../../fixtures/realNamespaces';

/** Script globals support chained property reads and calls. */
type Loose = { readonly [key: string]: Loose } & ((...args: unknown[]) => Loose);
type Script = (globals: Loose, request: PoIsolateRequest) => unknown;

/** Runs `source` as a key into `scripts`, so tests drive the tool without a real engine. */
function fakeIsolate(
  scripts: Record<string, Script>,
  liveObjects = true,
): PoIsolateService & { last?: PoIsolateRequest } {
  const service: PoIsolateService & { last?: PoIsolateRequest } = {
    abiVersion: 1,
    liveObjects,
    async run(request): Promise<PoIsolateResult> {
      service.last = request;
      try {
        return { ok: true, value: await scripts[request.source]!(request.globals as unknown as Loose, request) };
      } catch (error) {
        request.onUncaught?.(error instanceof ReferenceError || request.source === 'typo' ? 'script' : 'host', error);
        return { ok: false, error: { kind: 'error', name: (error as Error).name, message: (error as Error).message } };
      }
    },
  };
  return service;
}

const execution = { sessionId: 'session-1', cwd: '/repo' } as unknown as PoHeadlessExecutionContext;

const textOf = (result: { content: { type: string; text?: string }[] }) =>
  result.content.map((part) => part.text ?? '').join('\n');

function namespace(overrides: Partial<PoCodemodeNamespace> = {}): PoCodemodeNamespace {
  return {
    name: 'demo',
    summary: 'A demo namespace',
    declarations: 'declare const demo: {\n  /** Says hi. */\n  hello(name: string): string;\n  count: number;\n};',
    bind: (run) => ({ hello: (name: string) => `hi ${name} from ${run.sessionId}`, count: 1 }),
    ...overrides,
  };
}

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const JPEG = '/9j/';
const CORRUPT_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=';
const WEBP = 'UklGRgAAAABXRUJQ';

describe('createCodemodeRegistry', () => {
  it('filters inactive owners on each read without releasing their names', () => {
    const active = new Set(['default']);
    const registry = createCodemodeRegistry({ isActive: (source) => active.has(source) });
    registry.register('default', namespace({ name: 'llm' }));
    registry.register('default', namespace({ name: 'shell' }));
    const registration = registry.register('layer', namespace());
    const names = () => registry.list().map((entry) => entry.name);
    expect(names()).toEqual(['llm', 'shell']);
    expect(() => registry.register('other', namespace())).toThrow(/already registered by layer/u);
    active.add('layer');
    expect(names()).toEqual(['llm', 'shell', 'demo']);
    active.delete('layer');
    expect(names()).toEqual(['llm', 'shell']);
    registration.dispose();
    active.add('layer');
    expect(names()).toEqual(['llm', 'shell']);
  });

  it("stacks one source's replacement namespace over its retiring registration", () => {
    const registry = createCodemodeRegistry();
    const retiring = registry.register('pkg-a', namespace({ summary: 'old' }));
    const replacement = registry.register('pkg-a', namespace({ summary: 'new' }));
    expect(registry.list().map((entry) => entry.summary)).toEqual(['new']);
    retiring.dispose();
    expect(registry.list().map((entry) => entry.summary)).toEqual(['new']);
    replacement.dispose();
    expect(registry.list()).toEqual([]);
  });

  it('rejects duplicate and reserved names and frees a name on dispose', () => {
    const registry = createCodemodeRegistry();
    const registration = registry.register('pkg-a', namespace());
    expect(() => registry.register('pkg-b', namespace())).toThrow(/pkg-b.*already registered by pkg-a/u);
    expect(() => registry.register('pkg-b', namespace({ name: 'image' }))).toThrow(/reserved/u);
    registration.dispose();
    expect(registry.list()).toEqual([]);
  });

  it('lists detached entries with source and resolved guide', () => {
    const registry = createCodemodeRegistry({ isActive: (source) => source !== 'off' });
    registry.register('pkg-a', namespace({ name: 'dynamicWorkflow', usesServices: ['po/workflow'] }));
    registry.register('pkg-b', namespace({ name: 'other', guide: 'codemode-how-to-workflow', portable: true }));
    registry.register('off', namespace({ name: 'hidden' }));
    expect(registry.entries?.()).toEqual([
      expect.objectContaining({
        source: 'pkg-a',
        name: 'dynamicWorkflow',
        guide: 'codemode-how-to-dynamic-workflow',
        usesServices: ['po/workflow'],
      }),
      expect.objectContaining({ source: 'pkg-b', name: 'other', guide: 'codemode-how-to-workflow', portable: true }),
    ]);
    expect(registry.entries?.()[0]).not.toHaveProperty('bind');
  });
});

describe('createCodemodeTools', () => {
  it('preserves the originating tool signal through exec separately from cancellation composites', async () => {
    const invocation = new AbortController();
    const authority = new WeakMap<AbortSignal, string>([[invocation.signal, 'verified-member']]);
    let bound: PoCodemodeRun | undefined;
    const registry = createCodemodeRegistry();
    registry.register(
      'test',
      namespace({
        bind: (run) => {
          bound = run;
          return { hello: () => run.operationSignal && authority.get(run.operationSignal) };
        },
      }),
    );
    const isolate = fakeIsolate({ main: (globals) => globals.demo.hello() });
    const { exec } = createCodemodeTools({ registry, isolate: () => isolate });
    const result = await exec.execute('signal-proof', { code: 'main' }, invocation.signal, undefined, execution);
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('verified-member');
    expect(bound?.operationSignal).toBe(invocation.signal);
    expect(bound?.signal).not.toBe(invocation.signal);
    expect(authority.get(bound!.signal)).toBeUndefined();
  });

  it('does not give detached exec the originating tool operation signal', async () => {
    const invocation = new AbortController();
    let bound: PoCodemodeRun | undefined;
    const registry = createCodemodeRegistry();
    registry.register(
      'test',
      namespace({
        bind: (run) => {
          bound = run;
          return { hello: () => (run.operationSignal ? 'unexpected authority' : 'unavailable') };
        },
      }),
    );
    const isolate = fakeIsolate({ main: (globals) => globals.demo.hello() });
    const tools = createCodemodeTools({ registry, isolate: () => isolate });
    const context = {
      ...execution,
      session: { admitMessage: vi.fn(async () => undefined) },
    } as unknown as PoHeadlessExecutionContext;
    try {
      const started = await tools.exec.execute(
        'detached-signal-proof',
        { code: 'main', background: true },
        invocation.signal,
        undefined,
        context,
      );
      expect(started.isError).toBeUndefined();
      await vi.waitFor(() => expect(bound?.background).toBe(true));
      expect(bound?.operationSignal).toBeUndefined();
      expect(bound?.signal).not.toBe(invocation.signal);
    } finally {
      await tools.dispose();
    }
  });

  it('routes npm imports to the host and leaves script imports unchanged', async () => {
    let active = true;
    const load = vi.fn(async () => ({ default: 'package' }));
    const resolve = vi.fn(async () => ({ id: 'session:exec-1', source: 'return 1' }));
    const isolate = fakeIsolate({
      npm: (_g, request) => request.resolveImport!('npm:is-number@7'),
      script: (_g, request) => request.resolveImport!('session:exec-1'),
      bare: (_g, request) => request.resolveImport!('os'),
    });
    const { exec } = createCodemodeTools({
      registry: createCodemodeRegistry(),
      isolate: () => isolate,
      npm: () => ({ import: load }),
      bashActive: () => active,
      scripts: { resolve, save: async () => undefined, list: async () => [] },
    });
    const result = await exec.execute('a', { code: 'npm' }, undefined, undefined, execution);
    expect(result.isError).toBeUndefined();
    expect(load).toHaveBeenCalledWith('npm:is-number@7', { sessionId: 'session-1', signal: expect.any(AbortSignal) });
    expect(resolve).not.toHaveBeenCalled();
    expect(result.details).toMatchObject({
      calls: [{ name: 'npm.import', ok: true, args: { specifier: 'npm:is-number@7' } }],
    });
    await exec.execute('b', { code: 'script' }, undefined, undefined, execution);
    expect(resolve).toHaveBeenCalledWith('session:exec-1', undefined, { remote: false });
    // A bare Node built-in name is refused with a hint instead of being looked up as a saved script.
    expect(textOf(await exec.execute('c', { code: 'bare' }, undefined, undefined, execution))).toContain(
      "Use 'node:os' to import the Node built-in module.",
    );
    expect(resolve).toHaveBeenCalledTimes(1);
    active = false;
    expect(textOf(await exec.execute('d', { code: 'npm' }, undefined, undefined, execution))).toContain(
      'npm imports need the bash tool',
    );
    expect(load).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: 'TypeError', rejection: new TypeError('install failed') },
    { name: 'Error', rejection: 'install failed' },
  ])('reports unsupported npm hosts and records import failures as $name', async ({ name, rejection }) => {
    const isolate = fakeIsolate({ main: (_g, request) => request.resolveImport!('npm:nope') });
    const options = { registry: createCodemodeRegistry(), isolate: () => isolate };
    const missing = await createCodemodeTools(options).exec.execute(
      'a',
      { code: 'main' },
      undefined,
      undefined,
      execution,
    );
    expect(missing).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('npm imports are not available') }],
    });
    const broken = createCodemodeTools({
      ...options,
      bashActive: () => true,
      npm: () => ({
        import: vi.fn().mockRejectedValue(rejection),
      }),
    });
    const result = await broken.exec.execute('b', { code: 'main' }, undefined, undefined, execution);
    expect(result).toMatchObject({
      isError: true,
      content: [{ text: `${name}: install failed` }],
      details: { calls: [{ name: 'npm.import', ok: false, error: 'install failed' }] },
    });
  });

  it('serves session fs and path imports without bash, even for remote MCP', async () => {
    const read = vi.fn(async (path: string) =>
      path === '/repo/a.txt'
        ? { ok: true, value: 'alpha' }
        : { ok: false, error: Object.assign(new Error(`missing ${path}`), { code: 'not_found' }) },
    );
    const files = { readTextFile: read } as unknown as FileSystem;
    const isolate = fakeIsolate({
      main: async (_g, request) => {
        const fs = (await request.resolveImport!('node:fs')) as unknown as { exports: Loose };
        const promises = (await request.resolveImport!('fs/promises')) as unknown as { exports: Loose };
        const path = (await request.resolveImport!('node:path')) as unknown as { exports: Loose };
        const missing = await Promise.resolve(fs.exports.readFileSync('b.txt', 'utf8')).catch(
          (error: { code: string }) => error.code,
        );
        return [
          await Promise.resolve(fs.exports.readFileSync('a.txt', 'utf8')),
          await Promise.resolve(promises.exports.readFile('/repo/a.txt', { encoding: 'utf8' })),
          missing,
          path.exports.join('a', 'b'),
        ];
      },
    });
    const { exec } = createCodemodeTools({
      registry: createCodemodeRegistry(),
      isolate: () => isolate,
      fs: () => files,
      deniedImports: async () => {
        throw new Error('mapped imports must not read the denylist');
      },
    });
    const result = await exec.execute('a', { code: 'main' }, undefined, undefined, {
      ...execution,
      mcpSkills: { list: async () => [], read: async () => '' },
    });
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual(['alpha', 'alpha', 'ENOENT', 'a/b']);
  });

  it('prefers injected full host path with win32/posix over npm.import for node:path', async () => {
    const nativePath = await import('node:path');
    const load = vi.fn(async () => {
      throw new Error('must not call npm.import when full path is injected');
    });
    const isolate = fakeIsolate({
      main: async (_g, request) => {
        const imported = (await request.resolveImport!('node:path')) as unknown as { exports: Loose };
        const p = imported.exports;
        return {
          win32Join: p.win32.join('C:\\repo', 'src', 'a.ts'),
          posixResolve: p.posix.resolve('sub'),
          cwdResolve: p.resolve('src', 'index.ts'),
          delimiter: p.delimiter,
        };
      },
    });
    const { exec } = createCodemodeTools({
      registry: createCodemodeRegistry(),
      isolate: () => isolate,
      path: nativePath.default,
      npm: () => ({ import: load }),
      deniedImports: async () => {
        throw new Error('mapped imports must not read the denylist');
      },
    });
    const result = await exec.execute('p1', { code: 'main' }, undefined, undefined, execution);
    expect(load).not.toHaveBeenCalled();
    expect(JSON.parse(textOf(result))).toEqual({
      win32Join: 'C:\\repo\\src\\a.ts',
      posixResolve: '/repo/sub',
      cwdResolve: '/repo/src/index.ts',
      delimiter: nativePath.default.delimiter,
    });
  });

  it('keeps minimal injected paths isolated from npm on local and remote runs', async () => {
    const nativePath = await import('node:path');
    const minimalPath = {
      ...nativePath.posix,
      delimiter: undefined,
      posix: undefined,
      win32: undefined,
    } as unknown as Parameters<typeof createCodemodeTools>[0]['path'];
    const load = vi.fn(async () => nativePath.default);
    const isolate = fakeIsolate({
      main: async (_g, request) => {
        const imported = (await request.resolveImport!('node:path')) as unknown as { exports: Loose };
        const p = imported.exports;
        return {
          hasWin32: typeof p.win32?.join === 'function',
          cwdResolve: p.resolve('src', 'index.ts'),
          win32Join: p.win32?.join('C:\\repo', 'a.ts'),
        };
      },
    });
    const { exec } = createCodemodeTools({
      registry: createCodemodeRegistry(),
      isolate: () => isolate,
      path: minimalPath,
      npm: () => ({ import: load }),
      deniedImports: async () => {
        throw new Error('mapped imports must not read the denylist');
      },
    });
    const local = await exec.execute('p-local', { code: 'main' }, undefined, undefined, execution);
    expect(load).not.toHaveBeenCalled();
    expect(JSON.parse(textOf(local))).toEqual({ hasWin32: false, cwdResolve: '/repo/src/index.ts' });
    const remote = await exec.execute('p-remote', { code: 'main' }, undefined, undefined, {
      ...execution,
      mcpSkills: { list: async () => [], read: async () => '' },
    });
    expect(load).not.toHaveBeenCalled();
    expect(JSON.parse(textOf(remote))).toEqual({
      hasWin32: false,
      cwdResolve: '/repo/src/index.ts',
    });
  });

  it('exposes the full injected Buffer constructor only on admitted live runs', async () => {
    const native = await import('node:buffer');
    const injected = new Proxy(native.Buffer, {});
    let active = true;
    let denied: string[] = [];
    const load = vi.fn(async () => ({ Buffer: injected }));
    const isolate = fakeIsolate({ Buffer: () => 'ok', plain: () => 'ok' });
    const { exec } = createCodemodeTools({
      registry: createCodemodeRegistry(),
      isolate: () => isolate,
      npm: () => ({ import: load }),
      bashActive: () => active,
      deniedImports: async () => denied,
    });
    const run = async (code = 'Buffer', context = execution) => {
      expect(textOf(await exec.execute('a', { code }, undefined, undefined, context))).toContain('ok');
      return isolate.last?.globals.Buffer;
    };
    expect(await run('plain')).toBeUndefined();
    expect(
      await run('Buffer', { ...execution, mcpSkills: { list: async () => [], read: async () => '' } }),
    ).toBeUndefined();
    denied = ['node:buffer'];
    expect(await run()).toBeUndefined();
    denied = [];
    active = false;
    expect(await run()).toBeUndefined();
    expect(load).not.toHaveBeenCalled();
    active = true;
    expect(await run()).toBe(injected);
    expect(load).toHaveBeenCalledWith('node:buffer', {
      sessionId: execution.sessionId,
      signal: expect.any(AbortSignal),
    });
    load.mockRejectedValueOnce(new Error('unsupported built-in'));
    expect(await run()).toBeUndefined();
    load.mockImplementationOnce(async () => {
      active = false;
      return { Buffer: injected };
    });
    expect(await run()).toBeUndefined();
  });

  it('loads a direct built-in with active bash and matches only exact or slash-delimited deny entries', async () => {
    const load = vi.fn(async () => ({ default: 'builtin' }));
    let active = true;
    const isolate = fakeIsolate({
      main: (_g, request) => request.resolveImport!('node:streaming'),
      exact: (_g, request) => request.resolveImport!('node:test'),
      descendant: (_g, request) => request.resolveImport!('node:stream/promises'),
      changing: async (_g, request) => {
        await request.resolveImport!('node:crypto');
        active = false;
        return request.resolveImport!('node:os');
      },
    });
    const { exec } = createCodemodeTools({
      registry: createCodemodeRegistry(),
      isolate: () => isolate,
      npm: () => ({ import: load }),
      bashActive: () => active,
      deniedImports: async () => ['node:test', 'node:stream'],
    });
    const run = (code: string) => exec.execute('a', { code }, undefined, undefined, execution);
    expect(await run('main')).toMatchObject({
      details: { calls: [{ name: 'npm.import', ok: true, args: { specifier: 'node:streaming' } }] },
    });
    for (const code of ['exact', 'descendant']) {
      expect(textOf(await run(code))).toContain('is blocked by deniedImports');
    }
    expect(textOf(await run('changing'))).toContain('Node built-ins need the bash tool');
    expect(load.mock.calls).toHaveLength(2);
  });

  it('fails closed for missing host or bash, remote MCP, and a failed config read', async () => {
    const scripts = {
      main: (_g: Loose, request: PoIsolateRequest) => request.resolveImport!('node:os'),
      npm: (_g: Loose, request: PoIsolateRequest) => request.resolveImport!('npm:left-pad'),
      plain: () => 'ok',
    };
    const load = vi.fn(async () => ({ default: 'builtin' }));
    const options = {
      registry: createCodemodeRegistry(),
      isolate: () => fakeIsolate(scripts),
      npm: () => ({ import: load }),
      bashActive: () => true,
    };
    const run = (
      overrides: Partial<typeof options> & { deniedImports?: () => Promise<readonly string[]> },
      remote = false,
      code = 'main',
    ) =>
      createCodemodeTools({ ...options, ...overrides }).exec.execute('a', { code }, undefined, undefined, {
        ...execution,
        ...(remote ? { mcpSkills: { list: async () => [], read: async () => '' } } : {}),
      });
    expect(textOf(await run({ isolate: () => fakeIsolate(scripts, false) }))).toContain(
      'Node built-ins are not available on this host',
    );
    expect(textOf(await run({ npm: undefined }))).toContain('Node built-ins are not available on this host');
    expect(textOf(await run({ bashActive: undefined }))).toContain('Node built-ins need the bash tool');
    expect(textOf(await run({}, true))).toContain('Remote MCP callers cannot import Node built-ins');
    expect(textOf(await run({}, true, 'npm'))).toContain('Remote MCP callers cannot import npm packages');
    const deniedImports = vi.fn(async () => {
      throw new Error('bad config');
    });
    expect(textOf(await run({ deniedImports }))).toContain('bad config');
    expect((await run({ deniedImports }, false, 'plain')).isError).toBeUndefined();
    expect(deniedImports).toHaveBeenCalledTimes(1);
    expect(load).not.toHaveBeenCalled();
  });
  it('binds namespaces per run with the session id and returns logs, value and images', async () => {
    const registry = createCodemodeRegistry();
    const demo = namespace();
    const bind = vi.fn(demo.bind);
    registry.register('test', { ...demo, bind });
    const isolate = fakeIsolate({
      main: (g) => {
        g.console.log('started', { a: 1 });
        g.image({ data: JPEG, mimeType: 'image/jpeg' });
        return g.demo.hello('po');
      },
    });
    const { exec } = createCodemodeTools({ registry, isolate: () => isolate });
    const result = await exec.execute('id', { code: 'main' }, undefined, undefined, execution);
    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([
      { type: 'text', text: 'started {\n  "a": 1\n}\nhi po from session-1' },
      { type: 'image', data: JPEG, mimeType: 'image/jpeg' },
    ]);
    expect(bind.mock.calls[0]?.[0].source).toBe('main');
    expect(isolate.last?.deadlineMs).toBe(1_800_000);
  });

  it('shapes every image form, log level and return kind within the caps', async () => {
    const registry = createCodemodeRegistry();
    const changed = vi.fn();
    const unsubscribe = registry.subscribe(changed);
    registry.register('test', namespace()).dispose();
    expect(changed).toHaveBeenCalledTimes(2);
    unsubscribe();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const isolate = fakeIsolate({
      forms: async (g) => {
        g.console.warn('careful');
        g.console.error('bad');
        g.image(`data:image/webp;base64,${WEBP}`);
        g.image(new Uint8Array([0xff, 0xd8, 0xff]), 'image/jpeg');
        g.image({ images: [{ data: PNG }] });
        await Promise.resolve(g.sleep(1));
        return cyclic;
      },
      bytes: () => new Uint8Array([1]),
      quiet: () => undefined,
      badImage: (g) => g.image(42),
      tooMany: (g) => {
        for (let index = 0; index < 5; index += 1) g.image(PNG);
      },
      tooBig: (g) => g.image('A'.repeat(8_000_000)),
    });
    const { exec } = createCodemodeTools({ registry, isolate: () => isolate });
    const run = async (code: string) => (await exec.execute('id', { code }, undefined, undefined, execution)).content;
    expect(await run('forms')).toEqual([
      { type: 'text', text: '[warn] careful\n[error] bad\n[object Object]' },
      { type: 'image', data: WEBP, mimeType: 'image/webp' },
      { type: 'image', data: JPEG, mimeType: 'image/jpeg' },
      { type: 'image', data: PNG, mimeType: 'image/png' },
    ]);
    expect(await run('bytes')).toEqual([{ type: 'text', text: expect.stringContaining('image(data, mimeType)') }]);
    expect(await run('quiet')).toEqual([{ type: 'text', text: '(no return value)' }]);
    expect(await run('badImage')).toEqual([{ type: 'text', text: expect.stringContaining('base64 text, bytes') }]);
    expect(await run('tooMany')).toEqual([
      { type: 'text', text: expect.stringContaining('at most 4 images') },
      ...Array.from({ length: 4 }, () => ({ type: 'image', data: PNG, mimeType: 'image/png' })),
    ]);
    expect(await run('tooBig')).toEqual([{ type: 'text', text: expect.stringContaining('exceed 5 MB') }]);
  });

  it('rejects an undecodable image instead of passing it to the model', async () => {
    const registry = createCodemodeRegistry();
    const isolate = fakeIsolate({
      corrupt: (g) => g.image(CORRUPT_PNG),
      wrongMime: (g) => g.image(JPEG),
    });
    const { exec } = createCodemodeTools({ registry, isolate: () => isolate });
    const run = async (code: string) => (await exec.execute('id', { code }, undefined, undefined, execution)).content;
    expect(await run('corrupt')).toEqual([{ type: 'text', text: expect.stringContaining('failed its checksum') }]);
    expect(await run('wrongMime')).toEqual([{ type: 'text', text: expect.stringContaining('not a PNG') }]);
  });

  it('does not count a refused image against the images that follow', async () => {
    const isolate = fakeIsolate({
      recover: (g) => {
        try {
          g.image('A'.repeat(8_000_000));
        } catch (error) {
          g.console.log((error as Error).message);
        }
        g.image(PNG);
      },
    });
    const { exec } = createCodemodeTools({ registry: createCodemodeRegistry(), isolate: () => isolate });
    const result = await exec.execute('id', { code: 'recover' }, undefined, undefined, execution);
    expect(result.content).toContainEqual({ type: 'text', text: expect.stringContaining('exceed 5 MB') });
    expect(result.content).toContainEqual({ type: 'image', data: PNG, mimeType: 'image/png' });
  });

  it('adds a namespace note to the run output and drops one sent after the run ended', async () => {
    let bound: PoCodemodeRun | undefined;
    const registry = createCodemodeRegistry();
    registry.register(
      'test',
      namespace({
        bind: (run) => {
          bound = run;
          return { warn: (message: string) => run.note?.(message) };
        },
      }),
    );
    const isolate = fakeIsolate({
      warn: (g) => {
        g.demo.warn('Form review warning [tone]: Soften it');
      },
    });
    const { exec } = createCodemodeTools({ registry, isolate: () => isolate });
    const result = await exec.execute('a', { code: 'warn' }, undefined, undefined, execution);
    expect(result.content).toEqual([{ type: 'text', text: '[note] Form review warning [tone]: Soften it' }]);
    bound!.note!('too late');
    const again = await exec.execute('b', { code: 'warn' }, undefined, undefined, execution);
    expect(JSON.stringify(again.content)).not.toContain('too late');
  });

  it('lets a namespace show images to the model within the limits image() shares, without throwing', async () => {
    let bound: PoCodemodeRun | undefined;
    const registry = createCodemodeRegistry();
    registry.register(
      'test',
      namespace({
        bind: (run) => {
          bound = run;
          return { show: (data: string) => run.emitImage?.({ data, mimeType: 'image/png' }) };
        },
      }),
    );
    const isolate = fakeIsolate({
      one: (g) => {
        g.demo.show(PNG);
      },
      full: (g) => {
        for (let index = 0; index < 3; index += 1) g.image(PNG);
        return [g.demo.show(PNG), g.demo.show(PNG), g.demo.show(CORRUPT_PNG)];
      },
    });
    const { exec } = createCodemodeTools({ registry, isolate: () => isolate });
    const one = await exec.execute('a', { code: 'one' }, undefined, undefined, execution);
    expect(one.content).toEqual([
      { type: 'text', text: '(no return value)' },
      { type: 'image', data: PNG, mimeType: 'image/png' },
    ]);
    // Once the run ends, a late emission is refused rather than published.
    expect(bound!.emitImage!({ data: PNG, mimeType: 'image/png' })).toEqual({
      emitted: false,
      warning: 'The exec run has ended.',
    });
    const full = await exec.execute('b', { code: 'full' }, undefined, undefined, execution);
    expect(full.isError).toBeUndefined();
    const [body, ...images] = full.content as Array<{ type: string; text?: string }>;
    const bodyText = body!.text!;
    const jsonStart = bodyText.indexOf('\n[');
    expect(bodyText.slice(0, jsonStart)).toMatch(/^\[note\] Image not shown to the model: .*at most 4 images/mu);
    expect(JSON.parse(bodyText.slice(jsonStart + 1))).toEqual([
      { emitted: true },
      { emitted: false, warning: expect.stringContaining('at most 4 images') },
      { emitted: false, warning: expect.stringContaining('at most 4 images') },
    ]);
    expect(images).toHaveLength(4);
  });

  it('runs cleanups in reverse after the run', async () => {
    const order: string[] = [];
    const registry = createCodemodeRegistry();
    registry.register(
      'test',
      namespace({
        bind: (run) => {
          run.onDispose(() => void order.push('first'));
          run.onDispose(() => void order.push('second'));
          return {};
        },
      }),
    );
    const isolate = fakeIsolate({ quick: () => 1 });
    const { exec } = createCodemodeTools({ registry, isolate: () => isolate });
    await exec.execute('a', { code: 'quick' }, undefined, undefined, execution);
    expect(order).toEqual(['second', 'first']);
  });

  it('collects the calls namespaces record into the result details, bounded, and adds none when nothing was recorded', async () => {
    const registry = createCodemodeRegistry();
    registry.register(
      'test',
      namespace({
        name: 'demo',
        bind: (run) => ({
          tick: () =>
            run.record?.({
              name: 'demo.tick',
              tool: 'task',
              args: { action: 'list' },
              ok: true,
              ms: 3.6,
              result: {
                content: [
                  { type: 'text', text: 'x'.repeat(20_000) },
                  { type: 'image', data: PNG, mimeType: 'image/png' },
                ],
                details: { big: 'y'.repeat(20_000) },
              },
            }),
          hello: () => 'hi',
        }),
      }),
    );
    const isolate = fakeIsolate({
      many: (g) => {
        for (let index = 0; index < 60; index += 1) g.demo.tick();
      },
      none: (g) => g.demo.hello(),
    });
    const { exec } = createCodemodeTools({ registry, isolate: () => isolate });
    const many = await exec.execute('a', { code: 'many' }, undefined, undefined, execution);
    const calls = (many.details as { calls: Array<{ result: { content: Array<{ type: string; text: string }> } }> })
      .calls;
    expect(calls).toHaveLength(50);
    expect(calls[0]).toMatchObject({ name: 'demo.tick', tool: 'task', args: { action: 'list' }, ok: true, ms: 4 });
    expect(calls[0]!.result.content).toEqual([
      { type: 'text', text: expect.stringMatching(/^x{8000}/u) },
      { type: 'image', data: PNG, mimeType: 'image/png' },
      { type: 'text', text: '[details not kept: larger than 16000 characters]' },
    ]);
    expect(calls[0]!.result.content[0].text.length).toBeLessThan(8_100);
    expect(calls[0]!.result).not.toHaveProperty('details');
    // The run keeps four pictures, as image() does; later ones leave a note, never a silent gap.
    expect(calls[3]!.result.content[1]).toMatchObject({ type: 'image' });
    expect(calls[4]!.result.content[1]).toEqual({ type: 'text', text: expect.stringContaining('picture not kept') });
    const none = await exec.execute('b', { code: 'none' }, undefined, undefined, execution);
    expect(none.details).toEqual({ bodyUnits: 2, originalBodyUnits: 2, spill: 'none' });
  });

  it('streams the finished calls while the script still runs', async () => {
    const registry = createCodemodeRegistry();
    registry.register(
      'test',
      namespace({
        name: 'demo',
        bind: (run) => ({ tick: () => run.record?.({ name: 'demo.tick', tool: 'task', args: {}, ok: true, ms: 1 }) }),
      }),
    );
    const isolate = fakeIsolate({
      slow: async (g) => {
        g.demo.tick();
        await new Promise((resolve) => setTimeout(resolve, 700));
      },
    });
    const onUpdate = vi.fn();
    const { exec } = createCodemodeTools({ registry, isolate: () => isolate });
    await exec.execute('a', { code: 'slow' }, undefined, onUpdate, execution);
    expect(onUpdate).toHaveBeenCalledExactlyOnceWith({
      content: [],
      details: { calls: [expect.objectContaining({ name: 'demo.tick' })] },
    });
  });

  it('lets the main agent and its subagents run at once, up to a limit', async () => {
    const releases: Array<() => void> = [];
    const registry = createCodemodeRegistry();
    registry.register('test', namespace());
    const isolate = fakeIsolate({ slow: () => new Promise<void>((resolve) => releases.push(resolve)) });
    const { exec } = createCodemodeTools({ registry, isolate: () => isolate });
    const runs = Array.from({ length: 8 }, (_, index) =>
      exec.execute(`run-${index}`, { code: 'slow' }, undefined, undefined, execution),
    );
    await vi.waitFor(() => expect(releases).toHaveLength(8));
    const refused = await exec.execute('late', { code: 'slow' }, undefined, undefined, execution);
    expect(refused).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('8 exec runs') }] });
    for (const release of releases) release();
    await Promise.all(runs);
    const again = exec.execute('again', { code: 'slow' }, undefined, undefined, execution);
    await vi.waitFor(() => expect(releases).toHaveLength(9));
    releases[8]!();
    expect((await again).isError).not.toBe(true);
  });

  it('shares 128 permits across sessions and recovers capacity after disposal and defects', async () => {
    const isolate = fakeIsolate({ wait: (_globals, request) => waitForAbort(request), ok: () => 'ok' });
    const sessions = Array.from({ length: 16 }, () =>
      createCodemodeTools({ registry: createCodemodeRegistry(), isolate: () => isolate }),
    );
    let broken = false;
    const extra = createCodemodeTools({
      registry: createCodemodeRegistry(),
      isolate: () => {
        if (broken) throw new Error('sensitive defect');
        return isolate;
      },
    });
    const run = () => extra.exec.execute('extra', { code: 'ok' }, undefined, undefined, execution);
    const pending = sessions.flatMap(({ exec }) =>
      Array.from({ length: 8 }, (_, i) => exec.execute(String(i), { code: 'wait' }, undefined, undefined, execution)),
    );
    try {
      expect(textOf(await run())).toContain('128 exec runs active across sessions');
      await sessions[0]!.dispose();
      broken = true;
      for (let i = 0; i < 8; i++)
        expect(textOf(await run()).split('\n')[0]).toBe('Code mode could not run the script. Nothing ran.');
      broken = false;
      expect((await run()).isError).not.toBe(true);
    } finally {
      await Promise.all([...sessions, extra].map((tools) => tools.dispose()));
      await Promise.all(pending);
    }
  });

  it('maps failures and hides non-portable namespaces on hosts without live objects', async () => {
    const registry = createCodemodeRegistry();
    registry.register('test', namespace());
    registry.register(
      'test',
      namespace({ name: 'json', summary: 'JSON only', portable: true, bind: () => ({ ping: () => 'pong' }) }),
    );
    const isolate = fakeIsolate(
      {
        check: (g) => [typeof g.demo, typeof g.json],
        boom: () => {
          throw new Error('bad');
        },
      },
      false,
    );
    const { exec, discover } = createCodemodeTools({ registry, isolate: () => isolate });
    expect((await exec.execute('a', { code: 'check' }, undefined, undefined, execution)).content[0]).toEqual({
      type: 'text',
      text: '[\n  "undefined",\n  "object"\n]',
    });
    expect(await exec.execute('b', { code: 'boom' }, undefined, undefined, execution)).toMatchObject({
      isError: true,
      content: [{ text: 'Error: bad' }],
    });
    const index = await discover.execute('c', {}, undefined, undefined, execution);
    expect(index.content[0]).toMatchObject({ text: expect.stringContaining('json') });
    expect(index.content[0]).toMatchObject({ text: expect.not.stringContaining('demo') });
  });

  it('lists only namespace members, not fields in supporting interfaces', async () => {
    const registry = createCodemodeRegistry();
    registry.register(
      'test',
      namespace({
        declarations:
          'interface Result {\n  status: string;\n  value: number;\n}\ndeclare const demo: {\n  read(): Promise<Result>;\n};\ninterface Other {\n  hidden: string;\n}',
      }),
    );
    const { discover } = createCodemodeTools({ registry, isolate: () => fakeIsolate({}) });
    const result = await discover.execute('a', {}, undefined, undefined, execution);
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining('members: read') });
    expect(result.content[0]).toMatchObject({ text: expect.not.stringContaining('status,') });
    expect(result.content[0]).toMatchObject({ text: expect.not.stringContaining('hidden') });
  });

  it.each([true, false])('discovers without acquiring execution providers (live objects: %s)', async (liveObjects) => {
    const registry = createCodemodeRegistry();
    let touches = 0;
    const demo = namespace({ portable: true });
    Object.defineProperty(demo, 'bind', {
      enumerable: true,
      get() {
        touches++;
        throw new Error('early bind');
      },
    });
    registry.register('test', demo);
    const { discover, exec } = createCodemodeTools({
      registry,
      allowBackground: liveObjects,
      discovery: () => ({ liveObjects }),
      isolate() {
        touches++;
        throw new Error('early isolate');
      },
      restrictedIsolate() {
        touches++;
        throw new Error('early remote isolate');
      },
    });
    JSON.stringify([exec.description, exec.promptSnippet, exec.promptGuidelines]);
    for (const request of [{}, { namespace: 'demo' }, { query: 'hello' }]) {
      expect(textOf(await discover.execute('list', request, undefined, undefined, execution))).toContain('hello');
    }
    expect(touches).toBe(0);
  });

  it('discovers an index, one namespace in full, and matching members', async () => {
    const registry = createCodemodeRegistry();
    registry.register('test', namespace());
    const isolate = fakeIsolate({});
    const { discover } = createCodemodeTools({ registry, isolate: () => isolate });
    const index = await discover.execute('a', {}, undefined, undefined, execution);
    expect(index.content[0]).toMatchObject({
      text: expect.stringContaining('- demo: A demo namespace\n  members: hello, count'),
    });
    const full = await discover.execute('b', { namespace: 'demo' }, undefined, undefined, execution);
    expect(full.content[0]).toMatchObject({
      text: `Guide: codemode-how-to-demo (skills.load)\nOwner: test\n${namespace().declarations}`,
    });
    registry.register(
      'help',
      namespace({ name: 'links', discoveryHint: (name) => `Related: brain.related({ id: 'namespace:${name}' })` }),
    );
    const linked = await discover.execute('e', { namespace: 'demo' }, undefined, undefined, execution);
    expect(linked.content[0]).toMatchObject({
      text: expect.stringContaining("Owner: test\nRelated: brain.related({ id: 'namespace:demo' })\n"),
    });
    const hits = await discover.execute('c', { query: 'hello' }, undefined, undefined, execution);
    expect(hits.content[0]).toMatchObject({ text: 'demo.hello: /** Says hi. */ hello(name: string): string' });
    expect(await discover.execute('d', { namespace: 'nope' }, undefined, undefined, execution)).toMatchObject({
      isError: true,
    });
  });

  it('lists overloaded names once while keeping both overload declarations', async () => {
    const registry = createCodemodeRegistry();
    const declarations = 'declare const demo: {\n  list(): string[];\n  list(filter: string): string[];\n};';
    registry.register('test', namespace({ declarations }));
    const { discover } = createCodemodeTools({ registry, isolate: () => fakeIsolate({}) });
    expect(textOf(await discover.execute('index', {}, undefined, undefined, execution))).toContain('members: list\n');
    expect(textOf(await discover.execute('types', { namespace: 'demo' }, undefined, undefined, execution))).toContain(
      declarations,
    );
    const hits = textOf(await discover.execute('query', { query: 'list' }, undefined, undefined, execution));
    expect(hits.match(/demo\.list:/gu)).toHaveLength(1);
  });

  it('resolves overload inputs and shared transitive result types once', async () => {
    const registry = createCodemodeRegistry();
    const declarations = `declare const demo: {
      list(): Promise<Page>;
      list(filter: Filter): Promise<Page>;
      listMore(): Row[];
    };
    interface Filter { active: boolean }
    type Page = { rows: Row[] };
    interface Row { title: string }
    interface Unused { secret: string }`;
    registry.register('test', namespace({ declarations }));
    const { discover } = createCodemodeTools({ registry, isolate: () => fakeIsolate({}) });
    expect(textOf(await discover.execute('index', {}, undefined, undefined, execution))).toContain(
      "discover({ query: 'ns.member' })",
    );
    const hits = textOf(await discover.execute('query', { query: 'list' }, undefined, undefined, execution));
    expect(hits).toContain('list(): Promise<Page>');
    expect(hits).toContain('list(filter: Filter): Promise<Page>');
    expect(hits).toContain('listMore(): Row[]');
    expect(hits).toContain('interface Filter { active: boolean }');
    expect(hits).toContain('type Page = { rows: Row[] }');
    expect(hits.match(/interface Row \{ title: string \}/gu)).toHaveLength(1);
    expect(hits).not.toContain('Unused');
  });

  it('keeps large contracts whole and prioritizes exact lookups for omitted paths', async () => {
    const registry = createCodemodeRegistry();
    const first = "type First = '" + 'a'.repeat(13000) + "';";
    const second = "type Second = '" + 'b'.repeat(13000) + "';";
    const declarations = ['declare const demo: { first(): First; second(): Second; };', first, second].join('\n');
    registry.register('test', namespace({ declarations }));
    const { discover } = createCodemodeTools({ registry, isolate: () => fakeIsolate({}) });
    for (const args of [{ namespace: 'demo' }, { query: 'demo' }]) {
      const result = textOf(await discover.execute('d', args, undefined, undefined, execution));
      expect(result).toContain(first);
      expect(result).not.toContain('Second');
      expect(result).toContain("discover({ query: 'demo.second' })");
    }
    const exact = textOf(await discover.execute('d', { query: 'demo.second' }, undefined, undefined, execution));
    expect(exact).toContain(second);
    expect(exact).not.toContain('First');
  });

  it('bounds omission lists and never redirects an oversized exact match to itself', async () => {
    const registry = createCodemodeRegistry();
    const members = Array.from({ length: 300 }, (_, i) => 'item' + i + 'x'.repeat(100) + '(): void;');
    const declarations = [
      'declare const demo: { huge(): Huge; hugeOther(): void;',
      ...members,
      '};',
      "type Huge = '" + 'a'.repeat(24000) + "';",
    ].join('\n');
    registry.register('test', namespace({ declarations }));
    const { discover } = createCodemodeTools({ registry, isolate: () => fakeIsolate({}) });
    for (const args of [{ namespace: 'demo' }, { query: 'demo' }]) {
      const result = textOf(await discover.execute('d', args, undefined, undefined, execution));
      expect(result.length).toBeLessThanOrEqual(24000);
      expect(result).toContain(' more. Look up one');
    }
    const exact = textOf(await discover.execute('d', { query: 'demo.huge' }, undefined, undefined, execution));
    expect(exact).toContain('Omitted: demo.huge.');
    expect(exact).toContain('declaration source');
    expect(exact).not.toMatch(/discover\(|hugeOther|type Huge|huge\(\)/);
  });

  // Benchmark: the expected member must rank in the top 3; abstentions must return nothing.
  const DISCOVER_POSITIVES: readonly [query: string, expected: string][] = [
    ['take a screenshot of the page', 'browser.screenshot'],
    ['click a button', 'browser.click'],
    ['navigate to a url', 'browser.navigate'],
    ['list network requests', 'browser.listNetworkRequests'],
    ['check files against lint rules', 'lint.check'],
    ['reload lint rules', 'lint.reload'],
    ['list cloudflare workers', 'mcp.cloudflare-observability.workers_list'],
    ['run a child agent in a workflow step', 'dynamicWorkflow.agent'],
    ['create a workflow', 'dynamicWorkflow.createWorkflow'],
    ['create or change tasks', 'tasks.upsert'],
    ['hand tasks to background subagents', 'tasks.assign'],
    ['export a canvas board to png', 'canvas.exportImage'],
    ['reply to a comment thread', 'canvas.reply'],
    ['search logs', 'logsink.search'],
    ['token usage metrics', 'logsink.metrics'],
    ['deduplicated incidents', 'logsink.agentIssues'],
  ];
  const DISCOVER_ABSTENTIONS = [
    'send an email',
    'weather forecast tomorrow',
    'deploy kubernetes',
    'translate into french',
  ];

  it('finds the expected member for real queries and abstains on unrelated ones', async () => {
    const registry = createCodemodeRegistry();
    for (const real of REAL_NAMESPACES) registry.register('real', real);
    const { discover } = createCodemodeTools({ registry, isolate: () => fakeIsolate({}) });
    const top = async (query: string) =>
      textOf(await discover.execute('q', { query }, undefined, undefined, execution))
        .split('\n')
        .filter((line) => !line.startsWith('No members'))
        .map((line) => line.slice(0, line.indexOf(': ')));
    expect((await top('compaction notes')).slice(0, 3)).toContain('autocompact.list');
    const misses: string[] = [];
    for (const [query, expected] of DISCOVER_POSITIVES)
      if (!(await top(query)).slice(0, 3).includes(expected)) misses.push(`${query} -> ${expected}`);
    const noisy: string[] = [];
    for (const query of DISCOVER_ABSTENTIONS) if ((await top(query)).length > 0) noisy.push(query);
    // Plan target: 14 of 16 positives in the top 3 and 4 of 4 abstentions empty.
    // Measured 2026-12-03: 15 of 16 (miss: the screenshot query), 4 of 4 abstentions.
    expect(noisy).toEqual([]);
    expect(misses.length, misses.join('; ')).toBeLessThanOrEqual(2);
  });
  it('says so when the host has no isolate', async () => {
    const { exec } = createCodemodeTools({ registry: createCodemodeRegistry(), isolate: () => undefined });
    expect(await exec.execute('a', { code: '1' }, undefined, undefined, execution)).toMatchObject({
      isError: true,
      content: [{ text: 'Code mode is not available on this host. Nothing ran.' }],
      details: { recovery: { status: 'refused', started: false } },
    });
    expect(vi.isMockFunction(exec.execute)).toBe(false);
  });
});

describe('invocation cancellation', () => {
  function barrier() {
    let open!: () => void;
    const ready = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { open, ready };
  }

  it('keeps the incumbent usable after a staged replacement rolls back', async () => {
    const script = vi.fn(() => 'ok');
    const isolate = fakeIsolate({ script });
    const mount = () => createCodemodeTools({ registry: createCodemodeRegistry(), isolate: () => isolate });
    const incumbent = mount();
    const candidate = mount();
    try {
      await candidate.dispose();
      const stale = await candidate.exec.execute('old', { code: 'script' }, undefined, undefined, execution);
      expect(textOf(stale)).toContain('session is disposing');
      await incumbent.exec.execute('current', { code: 'script' }, undefined, undefined, execution);
      expect(script).toHaveBeenCalledOnce();
    } finally {
      await incumbent.dispose();
    }
  });

  it('distinguishes a pre-start interrupt from owner disposal', async () => {
    const isolate = fakeIsolate({});
    const tools = createCodemodeTools({ registry: createCodemodeRegistry(), isolate: () => isolate }, undefined, {
      runExit: () => Effect.runPromiseExit(Effect.interrupt),
    });
    try {
      const result = await tools.exec.execute('a', { code: 'never' }, undefined, undefined, execution);
      expect(result).toMatchObject({ details: { recovery: { started: false } } });
      expect(textOf(result)).toContain('Script launch was aborted. Nothing ran.');
      expect(isolate.last).toBeUndefined();
    } finally {
      await tools.dispose();
    }
  });

  it.each([false, true])(
    'isolates sender interruption and drains owner retirement (background: %s)',
    async (background) => {
      const owner = new AbortController();
      const sender = new AbortController();
      const sibling = barrier();
      const started = barrier();
      const cancelled = barrier();
      const cleaning = barrier();
      const release = barrier();
      const registry = createCodemodeRegistry();
      registry.register(
        'test',
        namespace({
          bind: (run) => {
            run.onDispose(async () => {
              if (!owner.signal.aborted) return cancelled.open();
              cleaning.open();
              await release.ready;
            });
            return {};
          },
        }),
      );
      const fresh = vi.fn(() => 'fresh');
      const isolate = fakeIsolate({
        sibling: (g) => {
          sibling.open();
          return g.sleep(100_000);
        },
        target: (g) => {
          started.open();
          return g.sleep(100_000);
        },
        fresh,
      });
      const admitMessage = vi.fn(async () => undefined);
      const context = { ...execution, session: { admitMessage } } as unknown as PoHeadlessExecutionContext;
      let sending = false;
      const tools = createCodemodeTools({ registry, isolate: () => isolate, signal: owner.signal }, undefined, {
        runExit: (program, options) =>
          Effect.runPromiseExit(program, {
            signal: AbortSignal.any([
              owner.signal,
              ...(options?.signal ? [options.signal] : []),
              ...(sending ? [sender.signal] : []),
            ]),
          }),
      });
      const launch = (code: string, background = false) =>
        tools.exec.execute(code, { code, background }, undefined, undefined, context);
      try {
        await launch('sibling', true);
        await sibling.ready;
        const siblingSignal = isolate.last!.signal;
        sending = true;
        const target = launch('target', background);
        await started.ready;
        if (background) await target;
        sending = false;
        const targetSignal = isolate.last!.signal;
        sender.abort();
        await target;
        await cancelled.ready;
        expect(targetSignal.aborted).toBe(true);
        expect(siblingSignal.aborted).toBe(false);
        await launch('fresh');
        expect(fresh).toHaveBeenCalledOnce();
        owner.abort();
        await cleaning.ready;
        expect(siblingSignal.aborted).toBe(true);
        const drained = vi.fn();
        const disposal = tools.dispose().then(drained);
        expect(textOf(await launch('fresh'))).toContain('session is disposing');
        expect(drained).not.toHaveBeenCalled();
        release.open();
        await disposal;
        expect(tools.backgroundWork.listActiveWork()).toEqual([]);
        expect(admitMessage).not.toHaveBeenCalled();
        const replacement = createCodemodeTools({ registry, isolate: () => isolate });
        try {
          await replacement.exec.execute('new', { code: 'fresh' }, undefined, undefined, context);
          expect(fresh).toHaveBeenCalledTimes(2);
        } finally {
          await replacement.dispose();
        }
      } finally {
        release.open();
        await tools.dispose();
      }
    },
  );
});

describe('background exec ownership', () => {
  it.each([false, true])('hands off one stable completion even on producer retirement (retire: %s)', async (retire) => {
    const complete = vi.fn(async () => undefined);
    const admitMessage = vi.fn();
    const context = {
      ...execution,
      session: { admitMessage, bindCompletion: () => complete },
    } as unknown as PoHeadlessExecutionContext;
    const run = vi.fn(() => 'done');
    const tools = createCodemodeTools({
      registry: createCodemodeRegistry(),
      isolate: () =>
        fakeIsolate({
          work: (g) => {
            const result = run();
            return retire ? g.sleep(100_000) : result;
          },
        }),
    });
    try {
      const result = await tools.exec.execute('a', { code: 'work', background: true }, undefined, undefined, context);
      const { id } = JSON.parse(textOf(result)) as { id: string };
      await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
      if (retire) await tools.dispose();
      await vi.waitFor(() =>
        expect(complete).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            type: 'po-codemode-finished',
            text: expect.stringContaining(retire ? 'lost its reporting context' : 'done'),
          }),
          `po-codemode-finished:session-1:${id}`,
        ),
      );
      expect(admitMessage).not.toHaveBeenCalled();
      expect(run).toHaveBeenCalledOnce();
    } finally {
      if (!retire) await tools.dispose();
    }
  });

  it('preserves a failed script report when admission rejects after retirement', async () => {
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((_, fail) => {
      reject = fail;
    });
    const complete = vi.fn(async () => {}).mockReturnValueOnce(pending);
    const context = {
      ...execution,
      session: { admitMessage: vi.fn(), bindCompletion: () => complete },
    } as unknown as PoHeadlessExecutionContext;
    const work = vi.fn(() => {
      throw new Error('script failure');
    });
    const tools = createCodemodeTools({ registry: createCodemodeRegistry(), isolate: () => fakeIsolate({ work }) });
    try {
      await tools.exec.execute('a', { code: 'work', background: true }, undefined, undefined, context);
      await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
    } finally {
      await tools.dispose();
      reject(new Error('admission failed'));
    }
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(2));
    expect(complete.mock.calls[1]).toEqual(complete.mock.calls[0]);
    expect(complete).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining('script failure') }),
      expect.any(String),
    );
    expect(work).toHaveBeenCalledOnce();
  });
  it('interrupts pending completion admission on disposal without retrying or retaining a job', async () => {
    const admitMessage = vi.fn(() => new Promise<void>(() => {}));
    const context = { ...execution, session: { admitMessage } } as unknown as PoHeadlessExecutionContext;
    const tools = createCodemodeTools(
      { registry: createCodemodeRegistry(), isolate: () => fakeIsolate({ done: () => 'ok' }) },
      undefined,
      { runExit: Effect.runPromiseExit },
    );
    try {
      await tools.exec.execute('a', { code: 'done', background: true }, undefined, undefined, context);
      await vi.waitFor(() => expect(admitMessage).toHaveBeenCalledOnce());
    } finally {
      await tools.dispose();
    }
    expect(tools.backgroundWork.listActiveWork()).toEqual([]);
    expect(admitMessage).toHaveBeenCalledOnce();
  });

  it('outlives launch, waits for namespace cleanup, and retains ownership through admission retries', async () => {
    const registry = createCodemodeRegistry();
    let finish!: (value: string) => void;
    let clean!: () => void;
    let accept!: () => void;
    let runSignal: AbortSignal | undefined;
    const cleanup = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          clean = resolve;
        }),
    );
    registry.register(
      'test',
      namespace({
        bind: (run) => {
          runSignal = run.signal;
          run.onDispose(cleanup);
          return {};
        },
      }),
    );
    const admit = vi
      .fn()
      .mockRejectedValueOnce(new Error('retry'))
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            accept = resolve;
          }),
      );
    const context = {
      ...execution,
      session: { admitMessage: admit },
      client: { notify: vi.fn() },
    } as unknown as PoHeadlessExecutionContext;
    const isolate = fakeIsolate({
      wait: (g, request) => {
        g.console.log('still owned');
        return new Promise<string>((resolve) => {
          finish = resolve;
          request.signal.addEventListener('abort', () => resolve('stopped'), { once: true });
        });
      },
    });
    const change = vi.fn();
    const tools = createCodemodeTools({ registry, isolate: () => isolate, onBackgroundChange: change });
    const launch = new AbortController();
    try {
      const started = await tools.exec.execute(
        'a',
        { code: 'wait', background: true },
        launch.signal,
        undefined,
        context,
      );
      const { id } = started.details as { id: string };
      expect(id).toBeTypeOf('string');
      expect(tools.backgroundWork.listActiveWork()).toMatchObject([
        { id, sessionId: execution.sessionId, status: 'running' },
      ]);
      expect(isolate.last?.deadlineMs).toBe(1_800_000);
      launch.abort();
      expect(runSignal?.aborted).toBe(false);
      finish('finished value');
      await vi.waitFor(() => expect(cleanup).toHaveBeenCalledOnce());
      expect(admit).not.toHaveBeenCalled();
      expect(tools.backgroundWork.listActiveWork()).toHaveLength(1);
      clean();
      await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(2));
      expect(tools.backgroundWork.listActiveWork()).toMatchObject([{ id, status: 'reporting' }]);
      expect(admit.mock.calls[0]).toEqual(admit.mock.calls[1]);
      expect(admit.mock.calls[1]).toMatchObject([
        { type: 'po-codemode-finished', text: expect.stringContaining('finished value') },
        'steer',
        `po-codemode-finished:${execution.sessionId}:${id}`,
      ]);
      expect(admit.mock.calls[1]?.[0].text).toContain('still owned');
      accept();
      await vi.waitFor(() => expect(tools.backgroundWork.listActiveWork()).toEqual([]));
      expect(change).toHaveBeenCalledTimes(3);
    } finally {
      finish?.('stopped');
      clean?.();
      accept?.();
      await tools.dispose();
    }
  });

  it.each(['cancel', 'stop', 'deadline', 'dispose'] as const)(
    '%s aborts the namespace and awaits cleanup',
    async (mode) => {
      vi.useFakeTimers();
      const registry = createCodemodeRegistry();
      const clean = vi.fn(async () => undefined);
      let runSignal: AbortSignal | undefined;
      registry.register(
        'test',
        namespace({
          bind: (run) => {
            runSignal = run.signal;
            run.onDispose(clean);
            return {};
          },
        }),
      );
      const admit = vi.fn(async (_message: unknown) => undefined);
      const context = { ...execution, session: { admitMessage: admit } } as unknown as PoHeadlessExecutionContext;
      const tools = createCodemodeTools({ registry, isolate: () => fakeIsolate({ wait: (g) => g.sleep(100_000) }) });
      try {
        const started = await tools.exec.execute(
          'a',
          { code: 'wait', timeoutMs: 1000, background: true },
          undefined,
          undefined,
          context,
        );
        const { id } = started.details as { id: string };
        await Promise.resolve();
        if (mode === 'cancel') {
          const other = { ...context, sessionId: 'other' };
          expect((await tools.execCancel.execute('b', { id }, undefined, undefined, other)).isError).toBe(true);
          expect(runSignal?.aborted).toBe(false);
          expect(
            await tools.execCancel.execute('b', { id, reason: 'stop' }, undefined, undefined, context),
          ).toMatchObject({ content: [{ text: JSON.stringify({ id, status: 'stopping' }) }] });
        } else if (mode === 'stop') {
          // The page's stop control: the same ownership check as exec_cancel, reported through a notice.
          const notify = vi.fn(async () => undefined);
          expect(tools.backgroundScripts(execution.sessionId)).toMatchObject([
            { id, label: 'wait', status: 'running' },
          ]);
          expect(tools.backgroundScripts('other')).toEqual([]);
          const other = { ...context, sessionId: 'other', client: { notify } } as unknown as PoHeadlessExecutionContext;
          await tools.stopCommand.execute(id, other);
          expect(runSignal?.aborted).toBe(false);
          expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ level: 'warning' }));
          await tools.stopCommand.execute(` ${id} `, {
            ...context,
            client: { notify },
          } as unknown as PoHeadlessExecutionContext);
          expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ level: 'info' }));
        } else if (mode === 'deadline') await vi.advanceTimersByTimeAsync(1000);
        else await tools.dispose();
        await vi.waitFor(() => expect(clean).toHaveBeenCalledOnce());
        expect(runSignal?.aborted).toBe(true);
        await vi.waitFor(() => expect(tools.backgroundWork.listActiveWork()).toEqual([]));
        expect(admit).toHaveBeenCalledTimes(mode === 'dispose' ? 0 : 1);
        if (mode !== 'dispose')
          expect(admit.mock.calls[0]?.[0]).toMatchObject({
            details: { status: mode === 'deadline' ? 'timed-out' : 'stopped' },
          });
      } finally {
        await tools.dispose();
        vi.useRealTimers();
      }
    },
  );

  it('detaches the same foreground run without restarting its deadline or streaming after the handoff', async () => {
    vi.useFakeTimers();
    const bind = vi.fn((run: PoCodemodeRun) => {
      run.record?.({ name: 'demo.first', tool: 'demo', args: {}, ms: 0, ok: true });
      return {
        record: () => run.record?.({ name: 'demo.after', tool: 'demo', args: {}, ms: 0, ok: true }),
      };
    });
    const registry = createCodemodeRegistry();
    registry.register('test', namespace({ bind }));
    const save = vi.fn(async () => undefined);
    const isolate = fakeIsolate({
      wait: async (g) => {
        await Promise.resolve(g.sleep(30_100));
        g.demo.record();
        await Promise.resolve(g.sleep(100_000));
      },
    });
    const admit = vi.fn(async (_message: unknown) => undefined);
    const context = {
      ...execution,
      caller: 'main',
      session: { admitMessage: admit },
    } as unknown as PoHeadlessExecutionContext;
    const tools = createCodemodeTools({
      registry,
      isolate: () => isolate,
      scripts: { save, resolve: async () => ({ id: 'unused', source: '' }), list: async () => [] },
    });
    const turn = new AbortController();
    const update = vi.fn();
    try {
      const pending = tools.exec.execute('a', { code: 'wait', timeoutMs: 31_000 }, turn.signal, update, context);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(tools.backgroundScripts(context.sessionId)).toEqual([]);
      expect(update).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      const { id } = (await pending).details as { id: string };
      expect(tools.backgroundScripts(context.sessionId)).toMatchObject([{ id, status: 'running' }]);
      turn.abort();
      await vi.advanceTimersByTimeAsync(999);
      expect(isolate.last?.signal?.aborted).toBe(false);
      expect(admit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(admit).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ details: expect.objectContaining({ id, status: 'timed-out' }) }),
        'steer',
        `po-codemode-finished:${context.sessionId}:${id}`,
      );
      expect(update).toHaveBeenCalledOnce();
      expect(bind).toHaveBeenCalledOnce();
      expect(save).toHaveBeenCalledOnce();
      expect(tools.backgroundScripts(context.sessionId)).toEqual([]);
    } finally {
      await tools.dispose();
      vi.useRealTimers();
    }
  });

  it('keeps a run in the foreground while a member holds it, and refuses a hold once detached', async () => {
    vi.useFakeTimers();
    let answer: () => void = () => undefined;
    const registry = createCodemodeRegistry();
    registry.register(
      'test',
      namespace({
        bind: (run) => ({
          review: async () => {
            const release = run.holdForeground!();
            await new Promise<void>((resolve) => (answer = resolve));
            release();
            return 'answered';
          },
          hold: () => run.holdForeground!(),
        }),
      }),
    );
    const isolate = fakeIsolate({
      review: async (g) => g.demo.review(),
      late: async (g) => {
        await Promise.resolve(g.sleep(31_000));
        try {
          g.demo.hold();
        } catch (error) {
          return (error as Error).message;
        }
        return 'held';
      },
    });
    const admit = vi.fn(async (_message: unknown) => undefined);
    const context = {
      ...execution,
      caller: 'main',
      session: { admitMessage: admit },
    } as unknown as PoHeadlessExecutionContext;
    const tools = createCodemodeTools({ registry, isolate: () => isolate });
    try {
      const held = tools.exec.execute('a', { code: 'review', timeoutMs: 120_000 }, undefined, undefined, context);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(tools.backgroundScripts(context.sessionId)).toEqual([]);
      answer();
      expect(textOf(await held)).toBe('answered');

      const late = tools.exec.execute('b', { code: 'late', timeoutMs: 120_000 }, undefined, undefined, context);
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await late).details).toMatchObject({ id: expect.any(String) });
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() =>
        expect(admit).toHaveBeenCalledWith(
          expect.objectContaining({ text: expect.stringContaining('already in the background') }),
          'steer',
          expect.any(String),
        ),
      );
    } finally {
      await tools.dispose();
      vi.useRealTimers();
    }
  });
  it.each(['child', 'unknown', 'no admission'] as const)('does not detach for %s', async (mode) => {
    vi.useFakeTimers();
    const admit = vi.fn(async () => undefined);
    const context = {
      ...execution,
      ...(mode === 'unknown' ? {} : { caller: mode === 'child' ? 'child' : 'main' }),
      ...(mode === 'no admission' ? {} : { session: { admitMessage: admit } }),
    } as PoHeadlessExecutionContext;
    const tools = createCodemodeTools({
      registry: createCodemodeRegistry(),
      isolate: () =>
        fakeIsolate({
          wait: async (g) => {
            await Promise.resolve(g.sleep(31_000));
            return 'foreground';
          },
        }),
    });
    try {
      const result = tools.exec.execute('a', { code: 'wait' }, undefined, undefined, context);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(textOf(await result)).toBe('foreground');
      expect(admit).not.toHaveBeenCalled();
      expect(tools.backgroundScripts(context.sessionId)).toEqual([]);
    } finally {
      await tools.dispose();
      vi.useRealTimers();
    }
  });

  it('disposal waits for foreground cleanup without handing off an aborted run', async () => {
    const registry = createCodemodeRegistry();
    let finishCleanup!: () => void;
    const cleanup = new Promise<void>((resolve) => {
      finishCleanup = resolve;
    });
    const clean = vi.fn(() => cleanup);
    registry.register(
      'test',
      namespace({
        bind: (run) => {
          run.onDispose(clean);
          return {};
        },
      }),
    );
    const isolate = fakeIsolate({ wait: (g) => g.sleep(100_000) });
    const admit = vi.fn(async () => undefined);
    const context = {
      ...execution,
      caller: 'main',
      session: { admitMessage: admit },
    } as unknown as PoHeadlessExecutionContext;
    const tools = createCodemodeTools({ registry, isolate: () => isolate });
    const run = tools.exec.execute('a', { code: 'wait' }, undefined, undefined, context);
    await vi.waitFor(() => expect(isolate.last).toBeDefined());
    const settled = vi.fn();
    const disposed = tools.dispose().then(settled);
    try {
      await vi.waitFor(() => expect(clean).toHaveBeenCalledOnce());
      expect(isolate.last?.signal?.aborted).toBe(true);
      expect(settled).not.toHaveBeenCalled();
      expect(tools.backgroundScripts(context.sessionId)).toEqual([]);
    } finally {
      finishCleanup();
      await Promise.all([run, disposed]);
    }
    expect(admit).not.toHaveBeenCalled();
  });
  it('shares the eight-run quota with foreground exec and refuses launches after disposal', async () => {
    const registry = createCodemodeRegistry();
    const context = {
      ...execution,
      session: { admitMessage: vi.fn(async () => undefined) },
    } as unknown as PoHeadlessExecutionContext;
    const tools = createCodemodeTools({ registry, isolate: () => fakeIsolate({ wait: (g) => g.sleep(100_000) }) });
    let foreground: Promise<unknown> | undefined;
    try {
      for (let n = 0; n < 7; n++)
        expect(
          (await tools.exec.execute(String(n), { code: 'wait', background: true }, undefined, undefined, context))
            .isError,
        ).toBeUndefined();
      foreground = tools.exec.execute('fg', { code: 'wait' }, undefined, undefined, context);
      expect(
        (await tools.exec.execute('full', { code: 'wait', background: true }, undefined, undefined, context)).isError,
      ).toBe(true);
      expect((await tools.exec.execute('full', { code: 'wait' }, undefined, undefined, context)).isError).toBe(true);
      expect(tools.backgroundWork.listActiveWork()).toHaveLength(7);
    } finally {
      await tools.dispose();
      await foreground;
    }
    expect(
      (await tools.exec.execute('closed', { code: 'wait', background: true }, undefined, undefined, context)).isError,
    ).toBe(true);
    expect(tools.backgroundWork.listActiveWork()).toEqual([]);
  });

  it('rejects unnotifiable sessions without creating a job, on Node and edge runners', async () => {
    for (const live of [true, false]) {
      const tools = createCodemodeTools({ registry: createCodemodeRegistry(), isolate: () => fakeIsolate({}, live) });
      expect(tools.execCancel.mainAgentOnly).toBe(true);
      expect(
        (await tools.exec.execute('a', { code: 'wait', background: true }, undefined, undefined, execution)).isError,
      ).toBe(true);
      expect(tools.backgroundWork.listActiveWork()).toEqual([]);
      await tools.dispose();
    }
  });

  it('refuses background for a subagent without running anything', async () => {
    const admit = vi.fn(async () => undefined);
    const child = {
      ...execution,
      caller: 'child',
      session: { admitMessage: admit },
    } as unknown as PoHeadlessExecutionContext;
    const run = vi.fn(() => 'ran');
    const tools = createCodemodeTools({ registry: createCodemodeRegistry(), isolate: () => fakeIsolate({ run }) });
    try {
      const result = await tools.exec.execute('a', { code: 'run', background: true }, undefined, undefined, child);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('main agent only');
      expect(run).not.toHaveBeenCalled();
      expect(tools.backgroundWork.listActiveWork()).toEqual([]);
    } finally {
      await tools.dispose();
    }
  });

  it('runs background exec on an edge runner without live objects', async () => {
    const admit = vi.fn(async () => undefined);
    const context = { ...execution, session: { admitMessage: admit } } as unknown as PoHeadlessExecutionContext;
    const tools = createCodemodeTools({
      registry: createCodemodeRegistry(),
      isolate: () => fakeIsolate({ done: () => 'done' }, false),
    });
    try {
      expect(
        (await tools.exec.execute('edge', { code: 'done', background: true }, undefined, undefined, context)).isError,
      ).toBe(undefined);
      await vi.waitFor(() => expect(admit).toHaveBeenCalledOnce());
    } finally {
      await tools.dispose();
    }
  });

  it.each(['rejected', 'pending'] as const)(
    'reports cleanup failure and can dispose while completion admission is %s',
    async (admission) => {
      const registry = createCodemodeRegistry();
      registry.register(
        'test',
        namespace({
          bind: (run) => {
            run.onDispose(() => {
              throw new Error('cleanup broke');
            });
            return {};
          },
        }),
      );
      const admit = vi.fn(async (_message: unknown, _delivery: unknown, _id: unknown) => {
        if (admission === 'pending') return await new Promise<void>(() => undefined);
        throw new Error('offline');
      });
      const context = {
        ...execution,
        session: { admitMessage: admit },
        client: { notify: vi.fn() },
      } as unknown as PoHeadlessExecutionContext;
      const tools = createCodemodeTools({ registry, isolate: () => fakeIsolate({ done: () => 'done' }) });
      try {
        await tools.exec.execute('a', { code: 'done', background: true }, undefined, undefined, context);
        await vi.waitFor(() => expect(admit).toHaveBeenCalledOnce());
        expect(admit.mock.calls[0]?.[0]).toMatchObject({
          details: { status: 'failed', result: { isError: true } },
          text: expect.stringContaining('cleanup broke'),
        });
        expect(tools.backgroundWork.listActiveWork()).toHaveLength(1);
      } finally {
        await tools.dispose();
      }
      expect(tools.backgroundWork.listActiveWork()).toEqual([]);
    },
  );
});

describe('code-mode approval', () => {
  /** A namespace whose `send` and `mail.send` count real side effects; `peek` is ungated. */
  function counted(requirement: 'ask' | 'human' = 'ask') {
    const sent: unknown[] = [];
    const runs: PoCodemodeRun[] = [];
    const describe = vi.fn((input: unknown) => ({ title: 'Send', summary: `to ${(input as { to: string }).to}` }));
    const ns = namespace({
      name: 'outbox',
      declarations: 'declare const outbox: {\n  send(input: { to: string }): Promise<number>;\n  peek(): number;\n};',
      approval: { send: { requirement, describe }, 'mail.send': { requirement, describe } },
      bind: (run) => {
        runs.push(run);
        const mail = {
          count: 0,
          send(input: unknown) {
            this.count += 1;
            sent.push(input);
            return this.count;
          },
        };
        return { send: async (input: unknown) => sent.push(input), peek: () => sent.length, mail };
      },
    });
    return { sent, describe, ns, runs };
  }

  /** A `po/approval` that records each request as pending, like the durable queue does. */
  function approvals() {
    const submitted: PoApprovalRequest[] = [];
    const service: PoApprovalService = {
      submit: vi.fn(async (request: PoApprovalRequest) => {
        submitted.push(request);
        return { id: `a${submitted.length}` };
      }),
      registerExecutor: () => () => undefined,
    };
    return { submitted, service };
  }

  function tools(ns: PoCodemodeNamespace) {
    const registry = createCodemodeRegistry();
    const registration = registry.register('pkg', ns);
    const { submitted, service } = approvals();
    const isolate = fakeIsolate({
      send: (g) => g.outbox.send({ to: 'ann', secret: 'raw' }),
      positional: (g) => g.outbox.send(['ann'], { subject: 'hello' }),
      zeroArguments: (g) => g.outbox.send(),
      failedAfterPending: async (g) => {
        await expect(Promise.resolve(g.outbox.send({ to: 'ann' }))).rejects.toMatchObject({
          name: 'ApprovalPendingError',
          approvalId: 'a1',
        });
        throw new Error('a real failure');
      },
      spoofPending: () => {
        const error = new Error('not a submitted approval');
        error.name = 'ApprovalPendingError';
        throw error;
      },
      caught: async (g) => {
        try {
          await Promise.resolve(g.outbox.send({ to: 'ann' }));
          return 'ran';
        } catch (error) {
          return `${(error as Error).name}:${(error as { approvalId?: string }).approvalId}`;
        }
      },
      spoof: (g) => g.outbox.send({ to: 'ann', interaction: 'interactive', caller: 'main' }),
      spoofAssistant: (g) => g.outbox.send({ to: 'ann', bot: {}, isTrustedAssistantSession: true }),
      nested: async (g) => [
        await Promise.resolve(g.outbox.mail.send({ to: 'bob' })).catch(() => 'pending'),
        await Promise.resolve(g.outbox.mail.send({ to: 'cy' })).catch(() => 'pending'),
      ],
      peek: (g) => g.outbox.peek(),
      typo: () => {
        throw new TypeError('outbox.sned is not a function');
      },
    });
    const built = createCodemodeTools({
      registry,
      isolate: () => isolate,
      restrictedIsolate: () => ({ ...isolate, liveObjects: false }),
      approval: () => service,
    });
    return { ...built, submitted, submit: service.submit, registry, registration };
  }

  it('records a gated call and returns at once, running nothing and listing the pending receipt', async () => {
    const { sent, ns } = counted();
    const { exec, submitted } = tools(ns);
    const result = await exec.execute('call-1', { code: 'send' }, undefined, undefined, execution);
    expect(sent).toEqual([]);
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toMatchObject({
      sessionId: 'session-1',
      toolCallId: 'call-1',
      operation: { kind: 'codemode', name: 'outbox.send' },
      requirement: 'ask',
      description: { title: 'Send', summary: 'to ann' },
      input: [{ to: 'ann', secret: 'raw' }],
      argumentFormat: 'positional',
    });
    expect(JSON.stringify(submitted[0]!.description)).not.toContain('raw');
    expect(textOf(result)).toContain("Waiting for the person's approval: outbox.send (approval a1)");
    expect(textOf(result)).not.toContain('ApprovalPendingError:');
    expect(result.isError).toBeUndefined();
    expect(result.details).toMatchObject({ approvals: [{ approvalId: 'a1', name: 'outbox.send' }] });
  });

  it('reports cleanup failure even when the script is waiting for approval', async () => {
    const { ns } = counted();
    const built = tools({
      ...ns,
      bind: (run) => {
        run.onDispose(() => {
          throw new Error('cleanup broke');
        });
        return ns.bind(run);
      },
    });
    const result = await built.exec.execute('call-1', { code: 'send' }, undefined, undefined, execution);
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({
      failure: { kind: 'unknown', reason: 'CleanupError' },
      approvals: [{ approvalId: 'a1', name: 'outbox.send' }],
      recovery: { status: 'pending_approval' },
    });
    expect(textOf(result)).toContain('cleanup broke');
  });

  it('replays every positional argument, including array inputs and zero arguments, without changing legacy receipts', async () => {
    const received: unknown[][] = [];
    const ns = namespace({
      name: 'outbox',
      approval: { send: { requirement: 'human', describe: () => ({ title: 'Send', summary: 'Review this call' }) } },
      bind: () => ({ send: (...args: unknown[]) => received.push(args) }),
    });
    const built = tools(ns);
    for (const code of ['positional', 'zeroArguments']) {
      await built.exec.execute('call-1', { code }, undefined, undefined, execution);
      const saved = built.submitted.at(-1)!;
      expect(saved.argumentFormat).toBe('positional');
      expect(received).toHaveLength(code === 'positional' ? 0 : 1);
      await built.runApproved(
        { approvalId: 'a', operation: saved.operation, input: saved.input, argumentFormat: saved.argumentFormat },
        new AbortController().signal,
        'session-1',
      );
    }
    expect(received).toEqual([[['ann'], { subject: 'hello' }], []]);
    await built.runApproved(
      { approvalId: 'old', operation: { kind: 'codemode', name: 'outbox.send' }, input: ['legacy-array'] },
      new AbortController().signal,
      'session-1',
    );
    expect(received.at(-1)).toEqual([['legacy-array']]);
    await expect(
      built.runApproved(
        {
          approvalId: 'bad',
          operation: { kind: 'codemode', name: 'outbox.send' },
          input: {},
          argumentFormat: 'positional',
        },
        new AbortController().signal,
        'session-1',
      ),
    ).rejects.toThrow('invalid saved argument list');
    expect(received).toHaveLength(3);
  });

  it.each(['failedAfterPending', 'spoofPending'])('keeps %s marked as a real failure', async (code) => {
    const { ns } = counted();
    const { exec } = tools(ns);
    const result = await exec.execute('call-1', { code }, undefined, undefined, execution);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(code === 'failedAfterPending' ? 'a real failure' : 'not a submitted approval');
  });

  it('throws a catchable ApprovalPendingError carrying the approval id', async () => {
    const { sent, ns } = counted();
    const { exec } = tools(ns);
    const result = await exec.execute('call-1', { code: 'caught' }, undefined, undefined, execution);
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('ApprovalPendingError:a1');
    expect(result.content.map((part) => (part.type === 'text' ? part.text : '')).join('')).toContain(
      "ApprovalPendingError:a1\nWaiting for the person's approval:",
    );
    expect(sent).toEqual([]);
  });

  it('keeps frozen gated namespaces JSON-shaped and replays on the original receiver', async () => {
    const received: { receiver: unknown; args: unknown[] }[] = [];
    const nested = Object.freeze({
      send(...args: unknown[]) {
        received.push({ receiver: this, args });
        return 'ran';
      },
    });
    const target = Object.freeze({ nested });
    const registry = createCodemodeRegistry();
    registry.register(
      'pkg',
      namespace({
        portable: true,
        approval: {
          'nested.send': { requirement: 'human', describe: () => ({ title: 'Send', summary: 'Review this call' }) },
        },
        bind: () => target,
      }),
    );
    const { service, submitted } = approvals();
    const isolate = fakeIsolate(
      {
        portable: async (globals) => {
          expect(Object.getPrototypeOf(globals.demo)).toBeNull();
          expect(Object.getPrototypeOf(globals.demo.nested)).toBeNull();
          expect(Object.keys(globals.demo)).toEqual(['nested']);
          expect(Object.keys(globals.demo.nested)).toEqual(['send']);
          await Promise.resolve(globals.demo.nested.send(['ann'], { note: 'saved' })).catch((error) => {
            expect(error).toMatchObject({ name: 'ApprovalPendingError', approvalId: 'a1' });
          });
          return 'continued';
        },
      },
      false,
    );
    const built = createCodemodeTools({ registry, isolate: () => isolate, approval: () => service });
    const result = await built.exec.execute('call', { code: 'portable' }, undefined, undefined, execution);
    expect(result.isError, textOf(result)).toBeUndefined();
    expect(textOf(result)).toContain('continued');
    expect(received).toEqual([]);
    expect(submitted).toHaveLength(1);
    const saved = submitted[0]!;
    expect(
      await built.runApproved(
        { approvalId: 'a1', operation: saved.operation, input: saved.input, argumentFormat: saved.argumentFormat },
        new AbortController().signal,
        'session-1',
      ),
    ).toBe('ran');
    expect(received[0]?.receiver).toBe(nested);
    expect(received[0]?.args).toEqual([['ann'], { note: 'saved' }]);
    expect(Object.isFrozen(target)).toBe(true);
    expect(Object.isFrozen(nested)).toBe(true);
    await built.dispose();
  });

  it('records nested gated paths per call and leaves ungated members alone', async () => {
    const { sent, ns } = counted();
    const { exec, submitted } = tools(ns);
    const result = await exec.execute('call-1', { code: 'nested' }, undefined, undefined, execution);
    expect(textOf(result)).toContain('"pending"');
    expect(submitted.map((request) => request.operation.name)).toEqual(['outbox.mail.send', 'outbox.mail.send']);
    const peek = await exec.execute('call-2', { code: 'peek' }, undefined, undefined, execution);
    expect(textOf(peek)).toContain('0');
    expect(sent).toEqual([]);
  });

  it('only suggests a gated member: calling it waits for the person, a denial runs nothing, approval runs it once', async () => {
    const { sent, ns } = counted('human');
    const { exec, submitted, runApproved } = tools(ns);
    const typo = await exec.execute('call-1', { code: 'typo' }, undefined, undefined, execution);
    expect(textOf(typo)).toContain('Did you mean `outbox.send`');
    expect(submitted).toEqual([]);
    const pending = await exec.execute('call-2', { code: 'send' }, undefined, undefined, execution);
    expect(textOf(pending)).toContain("Waiting for the person's approval: outbox.send (approval a1)");
    expect(pending.details).toMatchObject({ recovery: { status: 'pending_approval' } });
    expect(textOf(pending)).not.toContain('Did you mean');
    // A denial never reaches runApproved; po-approval's headlessPlugin test returns the feedback to the session.
    expect(sent).toEqual([]);
    const saved = submitted[0]!;
    await runApproved(
      { approvalId: 'a1', operation: saved.operation, input: saved.input, argumentFormat: saved.argumentFormat },
      new AbortController().signal,
      'session-1',
    );
    expect(sent).toEqual([{ to: 'ann', secret: 'raw' }]);
  });

  it('replays an approved member once with the saved argument, as the main agent', async () => {
    const { sent, ns, runs } = counted();
    const { exec, runApproved } = tools(ns);
    await exec.execute('call-1', { code: 'peek' }, undefined, undefined, execution);
    // Only the host's replay of a person-approved call is marked; a script's own run never is.
    expect(runs.at(-1)?.approvedCall).toBeUndefined();
    const call = {
      approvalId: 'a1',
      pinnedSnapshots: [{ path: 'a.png', label: 'A', sha256: 'a'.repeat(64), sizeBytes: 10, snapshotPath: 'pin' }],
      operation: { kind: 'codemode' as const, name: 'outbox.mail.send' },
      input: { to: 'bob' },
    };
    expect(await runApproved(call, new AbortController().signal, 'session-1')).toBe(1);
    expect(sent).toEqual([{ to: 'bob' }]);
    expect(runs.at(-1)).toMatchObject({
      caller: 'main',
      sessionId: 'session-1',
      toolCallId: 'approval:a1',
      approvedCall: { approvalId: 'a1', pinnedSnapshots: call.pinnedSnapshots },
    });
  });

  it('refuses to replay when the namespace left, the member is no longer gated, or the call was aborted', async () => {
    const { sent, ns } = counted();
    const built = tools(ns);
    const signal = new AbortController().signal;
    await expect(
      built.runApproved(
        { approvalId: 'a1', operation: { kind: 'codemode', name: 'outbox.peek' }, input: {} },
        signal,
        's',
      ),
    ).rejects.toThrow('no longer asks for approval');
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      built.runApproved(
        { approvalId: 'a1', operation: { kind: 'codemode', name: 'outbox.send' }, input: {} },
        aborted.signal,
        's',
      ),
    ).rejects.toThrow();
    built.registration.dispose();
    await expect(
      built.runApproved(
        { approvalId: 'a1', operation: { kind: 'codemode', name: 'outbox.send' }, input: {} },
        signal,
        's',
      ),
    ).rejects.toThrow('no longer active');
    expect(sent).toEqual([]);
  });

  it.each(['ask', 'human'] as const)(
    'preserves the foreground %s approval rule after detaching',
    async (requirement) => {
      vi.useFakeTimers();
      const { sent, ns } = counted(requirement);
      const { submitted, service } = approvals();
      const registry = createCodemodeRegistry();
      registry.register('pkg', ns);
      const admit = vi.fn(async () => undefined);
      const context = {
        ...execution,
        caller: 'main',
        session: { admitMessage: admit },
      } as unknown as PoHeadlessExecutionContext;
      const built = createCodemodeTools({
        registry,
        isolate: () =>
          fakeIsolate({
            send: async (g) => {
              await Promise.resolve(g.sleep(31_000));
              return g.outbox.send({ to: 'ann' });
            },
          }),
        approval: () => service,
      });
      try {
        const pending = built.exec.execute('call-1', { code: 'send' }, undefined, undefined, context);
        await vi.advanceTimersByTimeAsync(30_000);
        expect((await pending).details).toEqual({
          id: expect.any(String),
          bodyUnits: expect.any(Number),
          originalBodyUnits: expect.any(Number),
          spill: 'none',
        });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(sent).toEqual([]);
        expect(submitted).toMatchObject([{ operation: { name: 'outbox.send' } }]);
        expect(admit).toHaveBeenCalledOnce();
      } finally {
        await built.dispose();
        vi.useRealTimers();
      }
    },
  );

  it.each([true, false])(
    'keeps design reads when bind omits main-only approval members (restricted: %s)',
    async (restricted) => {
      const { ns, describe } = counted('human');
      const child = tools({
        ...ns,
        portable: true,
        access: {
          caller: 'any',
          childScope: 'session-only',
          effect: 'read',
          members: { applyStyleRuleProposal: { caller: 'main' } },
        },
        approval: { applyStyleRuleProposal: { requirement: 'human', describe } },
        bind: () => ({ peek: () => 42 }),
      });
      const asChild = {
        ...execution,
        caller: 'child',
        ...(restricted ? { restrictedTools: [] } : {}),
      } as PoHeadlessExecutionContext;
      const result = await child.exec.execute('child-read', { code: 'peek' }, undefined, undefined, asChild);
      expect(textOf(result)).toContain('42');
      expect(child.submit).not.toHaveBeenCalled();
    },
  );

  it('refuses human members for subagents and background runs without asking, and runs ask members', async () => {
    const human = counted('human');
    const child = tools(human.ns);
    const asChild = { ...execution, caller: 'child' } as PoHeadlessExecutionContext;
    const refused = await child.exec.execute('call-1', { code: 'send' }, undefined, undefined, asChild);
    expect(textOf(refused)).toContain('needs a person');
    expect(human.sent).toEqual([]);
    expect(child.submit).not.toHaveBeenCalled();

    const ask = counted('ask');
    const childAsk = tools(ask.ns);
    await childAsk.exec.execute('call-1', { code: 'send' }, undefined, undefined, asChild);
    expect(ask.sent).toHaveLength(1);
    expect(childAsk.submit).not.toHaveBeenCalled();

    const background = counted('human');
    const registry = createCodemodeRegistry();
    registry.register('pkg', background.ns);
    const admit = vi.fn(async (_message: unknown) => undefined);
    const { service } = approvals();
    const bg = createCodemodeTools({
      registry,
      isolate: () => fakeIsolate({ send: (g) => g.outbox.send({ to: 'ann' }) }),
      approval: () => service,
    });
    try {
      const context = { ...execution, session: { admitMessage: admit } } as unknown as PoHeadlessExecutionContext;
      await bg.exec.execute('call-bg', { code: 'send', background: true }, undefined, undefined, context);
      await vi.waitFor(() => expect(admit).toHaveBeenCalledOnce());
      expect(admit.mock.calls[0]?.[0]).toMatchObject({ text: expect.stringContaining('needs a person') });
      expect(background.sent).toEqual([]);
      expect(service.submit).not.toHaveBeenCalled();
    } finally {
      await bg.dispose();
    }
  });

  it.each(['ask', 'human'] as const)(
    'uses trusted interaction, never labels or member arguments (%s)',
    async (requirement) => {
      const sessionContext = {
        sessionId: 'session-1',
        workspaceId: 'w',
        workspaceRoot: '/repo',
        checkoutRoot: '/repo',
        cwd: '/repo',
        provenance: 'calendar',
      };
      for (const context of [
        { ...execution, interaction: 'unattended' as const },
        { ...execution, caller: 'child' as const, interaction: 'interactive' as const },
        { ...execution, sessionContext: { ...sessionContext, interaction: 'unattended' as const } },
      ]) {
        const test = counted(requirement);
        const built = tools(test.ns);
        const result = await built.exec.execute('call', { code: 'spoof' }, undefined, undefined, context);
        const child = context.caller === 'child';
        expect(result.isError === true).toBe(requirement === 'human' && child);
        expect(test.sent).toHaveLength(requirement === 'human' ? 0 : 1);
        expect(test.runs[0]?.interaction).toBe('unattended');
        if (requirement === 'human' && !child) {
          expect(built.submit).toHaveBeenCalledOnce();
          expect(result.details).toMatchObject({ approvals: [{ approvalId: 'a1', name: 'outbox.send' }] });
          const saved = built.submitted[0]!;
          expect(saved).toMatchObject({
            sessionId: 'session-1',
            input: [{ to: 'ann', interaction: 'interactive', caller: 'main' }],
          });
          await built.runApproved(
            { approvalId: 'a1', operation: saved.operation, input: saved.input, argumentFormat: saved.argumentFormat },
            new AbortController().signal,
            'session-1',
          );
          expect(test.sent).toEqual([{ to: 'ann', interaction: 'interactive', caller: 'main' }]);
          expect(test.runs.at(-1)).toMatchObject({ sessionId: 'session-1', caller: 'main', toolCallId: 'approval:a1' });
        } else expect(built.submit).not.toHaveBeenCalled();
      }
      const test = counted(requirement);
      const built = tools(test.ns);
      await built.exec.execute('call', { code: 'send' }, undefined, undefined, { ...execution, sessionContext });
      expect(test.runs[0]?.interaction).toBe('interactive');
      expect(built.submit).toHaveBeenCalledOnce();
    },
  );

  it.each(['ask', 'human'] as const)(
    'uses current durable trusted assistant state only at the %s gate',
    async (requirement) => {
      let trusted = true;
      const isTrustedAssistantSession = vi.fn(async () => trusted);
      const test = counted(requirement);
      const built = tools(test.ns);
      const context = { ...execution, interaction: 'interactive' as const, isTrustedAssistantSession };
      await built.exec.execute('trusted', { code: 'send' }, undefined, undefined, context);
      expect(test.sent).toHaveLength(requirement === 'ask' ? 1 : 0);
      expect(built.submitted).toHaveLength(requirement === 'human' ? 1 : 0);
      expect(test.runs[0]?.interaction).toBe('interactive');
      trusted = false;
      await built.exec.execute('ordinary', { code: 'spoofAssistant' }, undefined, undefined, context);
      expect(test.sent).toHaveLength(requirement === 'ask' ? 1 : 0);
      expect(built.submitted).toHaveLength(requirement === 'human' ? 2 : 1);
      expect(isTrustedAssistantSession).toHaveBeenCalledTimes(requirement === 'ask' ? 2 : 0);
    },
  );

  it('routes ask to unattended only for a trusted assistant through isTrustedAssistantSession', async () => {
    const test = counted('ask');
    const built = tools(test.ns);
    await built.exec.execute('ordinary', { code: 'send' }, undefined, undefined, {
      ...execution,
      interaction: 'interactive' as const,
      isTrustedAssistantSession: async () => false,
    });
    // An ordinary session takes the interactive ask path.
    expect(test.sent).toHaveLength(0);
    expect(built.submitted).toHaveLength(1);
    await built.exec.execute('trusted', { code: 'send' }, undefined, undefined, {
      ...execution,
      interaction: 'interactive' as const,
      isTrustedAssistantSession: async () => true,
    });
    expect(test.sent).toHaveLength(1);
    expect(built.submitted).toHaveLength(1);
  });

  it('does not infer trusted assistant approval from member arguments without a host reader', async () => {
    const test = counted('ask');
    const built = tools(test.ns);
    await built.exec.execute('call', { code: 'spoofAssistant' }, undefined, undefined, execution);
    expect(test.sent).toHaveLength(0);
    expect(built.submitted).toHaveLength(1);
  });

  it('refuses human members when approvals are not bound, and marks gated members in discover', async () => {
    const { sent, ns } = counted('human');
    const registry = createCodemodeRegistry();
    registry.register('pkg', ns);
    const isolate = fakeIsolate({ send: (g) => g.outbox.send({ to: 'ann' }) });
    const { exec, discover } = createCodemodeTools({ registry, isolate: () => isolate });
    const result = await exec.execute('call-1', { code: 'send' }, undefined, undefined, execution);
    expect(textOf(result)).toContain('approvals are not available');
    expect(sent).toEqual([]);
    const listing = await discover.execute('d', {}, undefined, undefined, execution);
    expect(textOf(listing)).toContain('members: send (needs the person), peek');
  });

  it('leaves out a namespace whose gated path is not a function and rejects invalid policies', async () => {
    const registry = createCodemodeRegistry();
    const describe = () => ({ title: 't', summary: 's' });
    expect(() =>
      registry.register('pkg', namespace({ approval: { 'bad path': { requirement: 'ask', describe } } })),
    ).toThrow(/invalid approval/u);
    expect(() =>
      registry.register('pkg', namespace({ approval: { hello: { requirement: 'maybe' as 'ask', describe } } })),
    ).toThrow(/invalid approval/u);
    registry.register('pkg', namespace({ approval: { count: { requirement: 'ask', describe } } }));
    const isolate = fakeIsolate({ probe: (g) => typeof g.demo });
    const { exec } = createCodemodeTools({ registry, isolate: () => isolate });
    const result = await exec.execute('call-1', { code: 'probe' }, undefined, undefined, execution);
    expect(textOf(result)).toContain('undefined');
    expect(textOf(result)).toContain('demo.count declares approval but is not a function');
  });

  it('accepts hyphenated member paths and rejects whitespace, empty segments and a non-function applies', () => {
    const registry = createCodemodeRegistry();
    const describe = () => ({ title: 't', summary: 's' });
    for (const path of ['a b', 'a..b', '.a', 'a.']) {
      expect(() =>
        createCodemodeRegistry().register('pkg', namespace({ approval: { [path]: { requirement: 'ask', describe } } })),
      ).toThrow(/invalid approval/u);
    }
    expect(() =>
      createCodemodeRegistry().register(
        'pkg',
        namespace({ approval: { ok: { requirement: 'ask', describe, applies: true as unknown as () => boolean } } }),
      ),
    ).toThrow(/invalid approval/u);
    expect(() =>
      registry.register(
        'pkg',
        namespace({ approval: { 'my-server.create-issue': { requirement: 'ask', describe, applies: () => true } } }),
      ),
    ).not.toThrow();
  });

  it('gates and replays a hyphenated member, and runs it directly when applies returns false', async () => {
    const calls: unknown[] = [];
    let gated = true;
    const ns = namespace({
      name: 'mcp',
      approval: {
        'my-server.create-issue': {
          requirement: 'ask',
          describe: () => ({ title: 'Create issue', summary: 's' }),
          applies: () => gated,
        },
      },
      bind: () => ({ 'my-server': { 'create-issue': async (input: unknown) => calls.push(input) } }),
    });
    const registry = createCodemodeRegistry();
    registry.register('pkg', ns);
    const { submitted, service } = approvals();
    const isolate = fakeIsolate({
      create: (g) => g.mcp['my-server']['create-issue']({ title: 'x' }),
    });
    const { exec } = createCodemodeTools({ registry, isolate: () => isolate, approval: () => service });
    const pending = await exec.execute('call-1', { code: 'create' }, undefined, undefined, execution);
    expect(textOf(pending)).toContain("Waiting for the person's approval: mcp.my-server.create-issue");
    expect(submitted).toHaveLength(1);
    expect(calls).toEqual([]);
    gated = false;
    await exec.execute('call-2', { code: 'create' }, undefined, undefined, execution);
    expect(submitted).toHaveLength(1);
    expect(calls).toEqual([{ title: 'x' }]);
  });
});

describe('exec operation hooks', () => {
  const hookedNamespace = (ran: unknown[]) =>
    namespace({
      sync: ['peek'],
      bind: () =>
        Object.freeze({
          fill: (text: string) => (ran.push(text), `filled ${text}`),
          form: { type: (text: string) => (ran.push(text), `typed ${text}`) },
          peek: () => 'sync',
        }),
    });
  const setup = (runOperation: PoOperationRunner, ran: unknown[]) => {
    const registry = createCodemodeRegistry();
    registry.register('pkg', hookedNamespace(ran));
    const isolate = fakeIsolate({
      fill: (g) => g.demo.fill('hello'),
      type: (g) => g.demo.form.type('nested'),
      peek: (g) => {
        const value = g.demo.peek() as unknown;
        return value instanceof Promise ? 'promise' : value;
      },
      caught: (g) => Promise.resolve(g.demo.fill('hello')).catch(() => 'script recovered'),
    });
    return createCodemodeTools({ registry, isolate: () => isolate, runOperation });
  };

  it('routes ordinary and nested members by default and keeps declared builders synchronous', async () => {
    const ran: unknown[] = [];
    const seen: PoOperationCall[] = [];
    const runner: PoOperationRunner = async (call, perform) => {
      seen.push(call);
      return { status: 'executed', value: await perform(['patched']), notes: ['checked'] };
    };
    const { exec } = setup(runner, ran);
    const filled = await exec.execute('call-1', { code: 'fill' }, undefined, undefined, execution);
    expect(textOf(filled)).toContain('filled patched');
    expect(textOf(filled)).toContain('[note] checked');
    await exec.execute('call-2', { code: 'type' }, undefined, undefined, execution);
    expect(ran).toEqual(['patched', 'patched']);
    expect(seen.map((call) => [call.operation, call.args, call.callId])).toEqual([
      [{ kind: 'codemode', name: 'demo.fill' }, ['hello'], 'call-1:1'],
      [{ kind: 'codemode', name: 'demo.form.type' }, ['nested'], 'call-2:1'],
    ]);
    const peek = await exec.execute('call-3', { code: 'peek' }, undefined, undefined, execution);
    expect(textOf(peek)).toContain('sync');
  });

  it('records synchronous fluent builders without treating their then method as a promise', async () => {
    const registry = createCodemodeRegistry();
    // Reproduce the workflow builder's synchronous .then(step) API.
    // oxlint-disable-next-line unicorn/no-thenable
    const builder = { then: vi.fn(), commit: () => 'committed' };
    registry.register(
      'pkg',
      namespace({
        declarations: 'declare const demo: { build(): { commit(): string } };',
        sync: ['build'],
        bind: () => ({ build: () => builder }),
      }),
    );
    const recordEvent = vi.fn();
    const isolate = fakeIsolate({ build: (g) => g.demo.build().commit() });
    const { exec } = createCodemodeTools({ registry, isolate: () => isolate, recordEvent });

    const result = await exec.execute('call-1', { code: 'build' }, undefined, undefined, execution);
    expect(textOf(result)).toContain('committed');
    expect(builder.then).not.toHaveBeenCalled();
    expect(recordEvent).toHaveBeenCalledWith('po_codemode.member_call', { operation: 'demo.build', outcome: 'ok' });
  });

  it('warns without a logger when telemetry fails and still returns the member result', async () => {
    const registry = createCodemodeRegistry();
    registry.register('pkg', hookedNamespace([]));
    const isolate = fakeIsolate({ peek: (g) => g.demo.peek() });
    const warn = vi.fn();
    const logger = Logger.make(({ logLevel, message }) => warn(logLevel, message));
    const context = Context.make(References.MinimumLogLevel, 'Info').pipe(
      Context.add(Logger.CurrentLoggers, new Set([logger])),
    );
    const { exec } = createCodemodeTools(
      {
        registry,
        isolate: () => isolate,
        recordEvent: () => {
          throw new Error('private sink details');
        },
      },
      undefined,
      { runExit: Effect.runPromiseExitWith(context) },
    );
    const result = await exec.execute('call-1', { code: 'peek' }, undefined, undefined, execution);
    expect(textOf(result)).toContain('sync');
    expect(warn).toHaveBeenCalledExactlyOnceWith('Warn', ['Codemode telemetry failed for po_codemode.member_call.']);
  });

  it('exports only closed-schema counters: no script text, no raw session id', async () => {
    const token = 'SYNTHETICtoken42';
    const records: unknown[] = [];
    const unsubscribe = subscribeTelemetryRecords((record) => records.push(record));
    const telemetry = createPoTelemetry({ serviceName: 'po-codemode', env: { AGENT_TELEMETRY_DISABLED: '1' } });
    const registry = createCodemodeRegistry();
    // Only `fill` is declared, so the undeclared `form.type` path is reported as `other`.
    registry.register('pkg', {
      ...hookedNamespace([]),
      declarations: 'declare const demo: {\n  fill(text: string): string;\n  peek(): string;\n};',
    });
    const isolate = fakeIsolate({
      fill: (g) => g.demo.fill(token),
      type: (g) => g.demo.form.type(token),
      peek: (g) => g.demo.peek(),
    });
    const { exec, discover } = createCodemodeTools({
      registry,
      isolate: () => isolate,
      runOperation: async (call, perform) => ({ status: 'executed', value: await perform(call.args), notes: [] }),
      recordEvent: (event, attributes) =>
        void telemetry.recordEvent(event, { ...attributes, 'session.id': 'raw-session-7' }),
    });
    try {
      await exec.execute('c1', { code: 'fill' }, undefined, undefined, execution);
      await exec.execute('c2', { code: 'type' }, undefined, undefined, execution);
      await exec.execute('c3', { code: 'peek' }, undefined, undefined, execution);
      await discover.execute('c4', { query: token }, undefined, undefined, execution);
      await telemetry.flush();
    } finally {
      unsubscribe();
      await telemetry.shutdown();
    }
    const text = JSON.stringify(records);
    expect(text).not.toContain(token);
    expect(text).not.toContain('raw-session-7');
    expect(records).toEqual([
      expect.objectContaining({
        event: 'po_codemode.member_call',
        attributes: expect.objectContaining({
          operation: 'demo.fill',
          outcome: 'ok',
          'session.id': expect.any(String),
        }),
      }),
      expect.objectContaining({
        event: 'po_codemode.member_call',
        attributes: expect.objectContaining({ operation: 'other', outcome: 'ok' }),
      }),
      expect.objectContaining({
        event: 'po_codemode.member_call',
        attributes: expect.objectContaining({ operation: 'demo.peek', outcome: 'ok' }),
      }),
      expect.objectContaining({
        event: 'po_codemode.search',
        attributes: expect.objectContaining({ tool_name: 'discover', count: 0, empty: true }),
      }),
    ]);
  });

  it.each(['gated', 'hooked', 'hookless', 'replay', 'pending', 'selfDispatch', 'conflict'] as const)(
    'records one closed member event for %s (none for selfDispatch)',
    async (path) => {
      const registry = createCodemodeRegistry();
      const recordEvent = vi.fn();
      const configured = path === 'gated' || path === 'pending' || path === 'replay' || path === 'conflict';
      registry.register(
        'pkg',
        namespace({
          declarations: 'declare const demo: { save(): void; };',
          errorCodes: ['draft_invalid', 'draft_pending'],
          ...(path === 'selfDispatch' ? { selfDispatch: true as const } : {}),
          ...(configured
            ? {
                approval: {
                  save: {
                    requirement: 'human' as const,
                    resolve: (args: readonly unknown[]) => args,
                    describe: () => {
                      if (path === 'gated') throw Object.assign(new Error('private'), { code: 'draft_invalid' });
                      return { title: 'Save', summary: 'Save draft' };
                    },
                  },
                },
              }
            : {}),
          bind: () => ({
            save: () => {
              throw Object.assign(new Error('private'), { code: 'SECRET' });
            },
          }),
        }),
      );
      const runner: PoOperationRunner = async (call, perform) => {
        if (path === 'replay') {
          expect(call.approvedCall).toEqual({ approvalId: 'a1', strictArgs: true });
          return { status: 'blocked', reason: 'private', code: 'operation/approved-args-changed', notes: [] };
        }
        if (path === 'hooked') return { status: 'blocked', reason: 'private', code: 'SECRET', notes: [] };
        return { status: 'executed', value: await perform(call.args), notes: [] };
      };
      const service: PoApprovalService = {
        submit: async () => ({ id: 'a1' }),
        registerExecutor: () => () => undefined,
      };
      const tools = createCodemodeTools({
        registry,
        recordEvent,
        isolate: () => fakeIsolate({ save: (g) => g.demo.save() }),
        approval: () =>
          path === 'conflict'
            ? {
                ...service,
                submit: async () => {
                  throw Object.assign(new Error('private'), { code: 'draft_pending' });
                },
              }
            : service,
        ...(path === 'hookless' ? {} : { runOperation: runner }),
      });
      if (path === 'replay') {
        await expect(
          tools.runApproved(
            { approvalId: 'a1', operation: { kind: 'codemode', name: 'demo.save' }, input: {} },
            new AbortController().signal,
            's',
          ),
        ).rejects.toThrow();
      } else {
        await tools.exec.execute('save', { code: 'save' }, undefined, undefined, execution);
      }
      const fields = {
        gated: { outcome: 'blocked', code: 'draft_invalid' },
        hooked: { outcome: 'blocked', code: 'hook/blocked' },
        hookless: { outcome: 'error', code: 'member/internal_error' },
        replay: { outcome: 'blocked', code: 'operation/approved-args-changed' },
        pending: { outcome: 'pending' },
        conflict: { outcome: 'blocked', code: 'draft_pending' },
        selfDispatch: undefined,
      }[path];
      expect(recordEvent.mock.calls.filter(([name]) => name === 'po_codemode.member_call')).toEqual(
        fields === undefined ? [] : [['po_codemode.member_call', { operation: 'demo.save', ...fields }]],
      );
    },
  );

  it('counts skills.search hits without the query', async () => {
    const registry = createCodemodeRegistry();
    registry.register(
      'pkg',
      namespace({
        name: 'skills',
        declarations: 'declare const skills: {\n  search(input: { query: string }): Promise<unknown[]>;\n};',
        bind: () => ({ search: async () => [{ name: 'a' }, { name: 'b' }] }),
      }),
    );
    const recordEvent = vi.fn();
    const { exec } = createCodemodeTools({
      registry,
      isolate: () => fakeIsolate({ find: (g) => g.skills.search({ query: 'secret words' }) }),
      runOperation: async (call, perform) => ({ status: 'executed', value: await perform(call.args), notes: [] }),
      recordEvent,
    });
    await exec.execute('c1', { code: 'find' }, undefined, undefined, execution);
    expect(recordEvent).toHaveBeenCalledWith('po_codemode.search', {
      tool_name: 'skills.search',
      count: 2,
      empty: false,
    });
    expect(JSON.stringify(recordEvent.mock.calls)).not.toContain('secret');
  });

  it('records po_codemode.skill_load only for successful loads of declared skills without payloads', async () => {
    const registry = createCodemodeRegistry();
    registry.register(
      'pkg',
      namespace({
        name: 'skills',
        skillLoader: true,
        skillNames: () => ['alpha-skill'],
        declarations: 'declare const skills: {\n  load(input: { name: string }): Promise<string>;\n};',
        bind: () => ({
          load: async (input: { name: string }) => {
            if (input.name === 'alpha-skill') return 'SECRET_SKILL_BODY';
            throw new Error(`Missing ${input.name}`);
          },
        }),
      }),
    );
    const recordEvent = vi.fn();
    const { exec } = createCodemodeTools({
      registry,
      isolate: () =>
        fakeIsolate({
          loadDeclared: (g) => g.skills.load({ name: 'alpha-skill', extra: 'SECRET_INPUT' }),
          loadMissing: (g) => g.skills.load({ name: 'missing-secret' }),
        }),
      runOperation: async (call, perform) => ({ status: 'executed', value: await perform(call.args), notes: [] }),
      recordEvent,
    });
    await exec.execute('c1', { code: 'loadDeclared' }, undefined, undefined, execution);
    await exec.execute('c2', { code: 'loadMissing' }, undefined, undefined, execution);
    expect(recordEvent.mock.calls.filter(([event]) => event === 'po_codemode.skill_load')).toEqual([
      ['po_codemode.skill_load', { skill: 'alpha-skill' }],
    ]);
    const serialized = JSON.stringify(recordEvent.mock.calls);
    expect(serialized).not.toContain('SECRET_SKILL_BODY');
    expect(serialized).not.toContain('SECRET_INPUT');
    expect(serialized).not.toContain('missing-secret');
  });

  it('records po_codemode.skill_load on hookless runs and drops undeclared or non-executed skill loads', async () => {
    const registry = createCodemodeRegistry();
    registry.register(
      'pkg',
      namespace({
        name: 'skills',
        skillLoader: true,
        skillNames: () => ['declared-skill'],
        declarations: 'declare const skills: {\n  load(input: { name: string }): Promise<string>;\n};',
        bind: () => ({ load: async () => 'BODY' }),
      }),
    );
    const hooklessEvents: [string, Readonly<Record<string, string | number | boolean>>][] = [];
    const { exec: hooklessExec } = createCodemodeTools({
      registry,
      isolate: () =>
        fakeIsolate({
          ok: (g) => g.skills.load({ name: 'declared-skill' }),
          undeclared: (g) => g.skills.load({ name: 'undeclared-secret' }),
        }),
      recordEvent: (event, attributes) => hooklessEvents.push([event, attributes]),
    });
    await hooklessExec.execute('c1', { code: 'ok' }, undefined, undefined, execution);
    await hooklessExec.execute('c2', { code: 'undeclared' }, undefined, undefined, execution);
    expect(hooklessEvents.filter(([event]) => event === 'po_codemode.skill_load')).toEqual([
      ['po_codemode.skill_load', { skill: 'declared-skill' }],
    ]);

    const blockedEvents: [string, Readonly<Record<string, string | number | boolean>>][] = [];
    const { exec: blockedExec } = createCodemodeTools({
      registry,
      isolate: () => fakeIsolate({ ok: (g) => g.skills.load({ name: 'declared-skill' }) }),
      runOperation: async () => ({ status: 'blocked', reason: 'no', notes: [] }),
      recordEvent: (event, attributes) => blockedEvents.push([event, attributes]),
    });
    await blockedExec.execute('c3', { code: 'ok' }, undefined, undefined, execution);
    expect(blockedEvents.filter(([event]) => event === 'po_codemode.skill_load')).toEqual([]);
    expect(blockedEvents.filter(([event]) => event === 'po_codemode.member_call')).toEqual([
      ['po_codemode.member_call', { operation: 'skills.load', outcome: 'blocked', code: 'hook/blocked' }],
    ]);
  });

  it('throws a block into the script and never performs', async () => {
    const ran: unknown[] = [];
    const { exec } = setup(async () => ({ status: 'blocked', reason: 'Lint error. Nothing ran.', notes: [] }), ran);
    const result = await exec.execute('call-1', { code: 'fill' }, undefined, undefined, execution);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Lint error. Nothing ran.');
    expect(ran).toEqual([]);
  });

  it('retains caught policy feedback without treating an after block as a rollback', async () => {
    const ran: unknown[] = [];
    const { exec } = setup(
      async (call, perform) => ({
        status: 'executed',
        value: await perform(call.args),
        failure: 'Rewrite this draft.',
        failureCode: 'draft/rewrite',
        notes: ['Use a neutral tone.'],
      }),
      ran,
    );
    const result = await exec.execute('after', { code: 'caught' }, undefined, undefined, execution);
    expect(textOf(result)).toContain('script recovered');
    expect(textOf(result)).toContain(
      '[failed review] demo.fill (draft/rewrite): Rewrite this draft. The call ran; its effects remain.',
    );
    expect(textOf(result)).toContain('Use a neutral tone.');
    expect(result.details).toMatchObject({
      rejections: [{ operation: 'demo.fill', code: 'draft/rewrite', ran: true }],
    });
    expect(ran).toEqual(['hello']);
  });

  it('tracks only successful imported filesystem destinations after hook patches', async () => {
    const success = async () => ({ ok: true, value: undefined });
    const isolate = fakeIsolate({
      main: async (_, request) => {
        const imported = await request.resolveImport!('node:fs');
        if (imported.kind !== 'module') throw new Error('Expected a file module');
        const files = imported.exports as Record<
          'writeFile' | 'appendFile' | 'copyFile' | 'rename',
          (...args: string[]) => Promise<unknown>
        >;
        await files.writeFile('draft', 'text');
        await files.appendFile('appended', 'text');
        await files.copyFile('source', 'copy');
        await files.rename('old', 'new');
        await files.rename('old', 'failed');
      },
    });
    const { exec } = createCodemodeTools({
      registry: createCodemodeRegistry(),
      isolate: () => isolate,
      fs: () =>
        ({
          writeFile: success,
          appendFile: success,
          readBinaryFile: async () => ({ ok: true, value: new Uint8Array() }),
          renameFile: async (_: string, target: string) =>
            target.endsWith('failed') ? { ok: false, error: new Error('failed') } : success(),
        }) as unknown as FileSystem,
      runOperation: async (call, perform) => ({
        status: 'executed',
        notes: [],
        value: await perform(call.operation.name === 'fs.writeFile' ? ['patched', call.args[1]] : call.args),
      }),
    });
    const result = await exec.execute('fs', { code: 'main' }, undefined, undefined, execution);
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({
      fileOperations: { read: [], written: ['/repo/patched', '/repo/appended', '/repo/copy', '/repo/new'], edited: [] },
    });
  });

  it('blocks imported writes before the filesystem is touched and reports alias calls once', async () => {
    const writeFile = vi.fn(async () => ({ ok: true, value: undefined }));
    const isolate = fakeIsolate({
      main: async (_globals, request) => {
        const imported = await request.resolveImport!('node:fs');
        if (imported.kind !== 'module') throw new Error('Expected a file module');
        const files = imported.exports as { writeFileSync: (path: string, data: string) => Promise<void> };
        await files.writeFileSync('draft.txt', 'draft');
      },
    });
    const calls: PoOperationCall[] = [];
    const { exec } = createCodemodeTools({
      registry: createCodemodeRegistry(),
      isolate: () => isolate,
      fs: () => ({ writeFile }) as unknown as FileSystem,
      runOperation: async (call) => {
        calls.push(call);
        return { status: 'blocked', code: 'fs/protected', reason: 'Choose another filename.', notes: [] };
      },
    });
    const result = await exec.execute('fs', { code: 'main' }, undefined, undefined, execution);
    expect(calls.map((call) => [call.operation.name, call.args])).toEqual([['fs.writeFile', ['/repo/draft.txt', 5]]]);
    expect(writeFile).not.toHaveBeenCalled();
    expect(result.details).not.toHaveProperty('fileOperations');
    expect(textOf(result)).toContain('[blocked] fs.writeFile (fs/protected): Choose another filename. Nothing ran.');
  });

  it('checks operation policy again without re-asking static approval on a replay', async () => {
    const registry = createCodemodeRegistry();
    const perform = vi.fn();
    registry.register(
      'pkg',
      namespace({
        approval: { fill: { requirement: 'human', describe: () => ({ title: 'Fill', summary: 'Fill it.' }) } },
        bind: () => ({ fill: perform }),
      }),
    );
    const tools = createCodemodeTools({
      registry,
      isolate: () => fakeIsolate({}),
      runOperation: async () => ({ status: 'blocked', reason: 'Rules changed.', notes: [] }),
    });
    await expect(
      tools.runApproved(
        { approvalId: 'previous', operation: { kind: 'codemode', name: 'demo.fill' }, input: 'draft' },
        new AbortController().signal,
        'session-1',
      ),
    ).rejects.toThrow('Rules changed. Nothing ran.');
    expect(perform).not.toHaveBeenCalled();
  });

  it('reports a pending hook approval as waiting and asks to repeat the call', async () => {
    const ran: unknown[] = [];
    const { exec } = setup(
      async () => ({ status: 'pending', approvalId: 'g1', reason: 'Needs the person.', notes: [] }),
      ran,
    );
    const result = await exec.execute('call-1', { code: 'fill' }, undefined, undefined, execution);
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain("Waiting for the person's approval: demo.fill (approval g1)");
    expect(textOf(result)).toContain('repeat the exact same call once');
    expect(textOf(result)).toContain('Needs the person.');
    expect(ran).toEqual([]);
  });

  it('rejects an invalid synchronous member path at registration', () => {
    expect(() => createCodemodeRegistry().register('pkg', namespace({ sync: ['a b'] }))).toThrow(
      /invalid synchronous member path/u,
    );
  });
});

describe('exec failure preservation', () => {
  it('sends a typed failure to the invocation tracer, not the private result', async () => {
    const spans: Tracer.Span[] = [];
    const tracer = Tracer.make({
      span(options) {
        const span = Tracer.nativeTracer.span(options);
        spans.push(span);
        return span;
      },
    });
    const context = Context.make(Tracer.Tracer, tracer);
    const fail = vi.fn(() => {
      throw new TypeError('SECRET_SENTINEL');
    });
    const registry = createCodemodeRegistry();
    registry.register('pkg', namespace({ bind: () => ({ hello: fail }) }));
    const isolate = fakeIsolate({ SECRET_SCRIPT: (g) => g.demo.hello('SECRET_ARGS') });
    const tools = createCodemodeTools({ registry, isolate: () => isolate }, undefined, {
      runExit: Effect.runPromiseExitWith(context),
    });
    try {
      const result = await tools.exec.execute('trace-id', { code: 'SECRET_SCRIPT' }, undefined, undefined, execution);
      expect(fail).toHaveBeenCalledTimes(1);
      expect(textOf(result)).toContain('SECRET_SENTINEL');
      const span = spans.find((item) => item.name === 'codemode.exec')!;
      const attributes = Object.fromEntries(span.attributes);
      expect(attributes).toMatchObject({
        'failure.origin': 'internal',
        'failure.operation': 'demo.hello',
        'failure.code': 'member/internal_error',
        'tool.call.id': 'trace-id',
      });
      expect(span.status).toMatchObject({ _tag: 'Ended', exit: { _tag: 'Failure' } });
      expect(
        JSON.stringify({ attributes, status: span.status }, (_key, value) =>
          typeof value === 'bigint' ? String(value) : value,
        ),
      ).not.toContain('SECRET_');
    } finally {
      await tools.dispose();
    }
  });
  it.each([
    ['ERR_INVALID_ARG_TYPE', 'member/invalid_args', 'validation', 'demo.hello(name: string)'],
    ['permission_denied', 'member/permission_denied', 'permission', 'Permission denied'],
    ['files/stale_hash', 'files/stale_hash', 'validation', 'files.read'],
    ['files/stale_anchor', 'files/stale_anchor', 'validation', 'files.read'],
    ['files/ENOENT', 'files/ENOENT', 'not_found', 'files.ls'],
    ['files/EPERM', 'files/EPERM', 'permission', 'Permission denied'],
    ['ENOENT', 'member/not_found', 'not_found', 'read-only lookup'],
    ['capability_unavailable', 'member/capability_unavailable', 'unavailable', 'discover()'],
  ])('classifies %s without leaking inputs or replaying writes', async (raw, code, kind, hint) => {
    const registry = createCodemodeRegistry();
    const write = vi.fn(async (input: string) => {
      throw Object.assign(new Error(input), { name: 'SECRET_NAME', code: raw });
    });
    registry.register('pkg', namespace({ bind: () => ({ hello: write }) }));
    const isolate = fakeIsolate({ write: (g) => g.demo.hello('SECRET_INPUT') });
    const tools = createCodemodeTools({ registry, isolate: () => isolate });
    try {
      const result = await tools.exec.execute('e', { code: 'write' }, undefined, undefined, execution);
      expect(result.details).toMatchObject({
        failure: { operation: 'demo.hello', code, kind, reason: code.replace('files/', '') },
      });
      expect(textOf(result)).toContain(hint);
      expect(JSON.stringify(result)).not.toContain('SECRET_');
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      await tools.dispose();
    }
  });

  it('warns on safe normalization, but stops before dispatch on ambiguous input', async () => {
    const registry = createCodemodeRegistry();
    const hello = vi.fn(async (name: string) => name);
    const recordEvent = vi.fn();
    registry.register(
      'pkg',
      namespace({
        bind: () => ({ hello }),
        safeParseArgs: (_, args) =>
          args[0] === 'alias'
            ? { success: true, args: ['canonical'], warnings: ['normalized input.'] }
            : { success: false, hint: 'Pass a single name.' },
      }),
    );
    const isolate = fakeIsolate({ good: (g) => g.demo.hello('alias'), bad: (g) => g.demo.hello('SECRET_INPUT') });
    const tools = createCodemodeTools({ registry, isolate: () => isolate, recordEvent });
    try {
      const good = await tools.exec.execute('g', { code: 'good' }, undefined, undefined, execution);
      expect(textOf(good)).toContain('Warning: demo.hello normalized input.');
      expect(hello).toHaveBeenCalledWith('canonical');
      expect(recordEvent).toHaveBeenCalledWith('po_codemode.member_call', {
        operation: 'demo.hello',
        outcome: 'ok',
        warning_count: 1,
      });
      const bad = await tools.exec.execute('b', { code: 'bad' }, undefined, undefined, execution);
      expect(textOf(bad)).toContain('Pass a single name.');
      expect(JSON.stringify(bad)).not.toContain('SECRET_INPUT');
      expect(hello).toHaveBeenCalledTimes(1);
    } finally {
      await tools.dispose();
    }
  });

  it('only attributes the escaping member error and helps correct verified mistakes', async () => {
    const registry = createCodemodeRegistry();
    const message = 'demo.count is not a function';
    registry.register(
      'pkg',
      namespace({
        bind: () => ({
          count: 1,
          hello(name: unknown) {
            if (name === 'internal') throw Object.assign(new TypeError(message), { code: 'SECRET_SENTINEL' });
            if (typeof name !== 'string') throw Object.assign(new TypeError(message), { code: 'member/invalid_args' });
            return name;
          },
        }),
      }),
    );
    const isolate: PoIsolateService = {
      abiVersion: 1,
      liveObjects: true,
      async run(request) {
        const demo = request.globals.demo as { hello(name: unknown): string; count: number };
        try {
          if (request.source === 'correct') return { ok: true, value: demo.hello(String(demo.count)) };
          demo.hello(request.source === 'args' ? 1 : 'internal');
        } catch (error) {
          if (request.source !== 'caught') request.onUncaught?.('host', error);
          else request.onUncaught?.('script', new TypeError(message));
        }
        return { ok: false, error: { kind: 'error', name: 'TypeError', message } };
      },
    };
    const { exec } = createCodemodeTools({ registry, isolate: () => isolate });
    const run = (code: string, context = execution) => exec.execute(code, { code }, undefined, undefined, context);
    const internal = await run('internal');
    expect(internal.details).toMatchObject({
      failure: { origin: 'internal', operation: 'demo.hello', code: 'member/internal_error', kind: 'unknown' },
    });
    expect(textOf(internal)).not.toContain('Did you mean');
    const caught = await run('caught');
    expect(caught.details).toMatchObject({ failure: { origin: 'script', kind: 'validation', reason: 'TypeError' } });
    expect(textOf(caught)).toContain('without parentheses');
    expect(textOf(await run('caught', { ...execution, callerToolNames: ['exec'] }))).not.toContain('demo.hello');
    const invalid = await run('args');
    expect(invalid.details).toMatchObject({ failure: { kind: 'validation', code: 'member/invalid_args' } });
    expect(textOf(invalid)).toContain('demo.hello(name: string)');
    const invalidWithCallerTools = await run('args', { ...execution, callerToolNames: ['exec'] });
    expect(textOf(invalidWithCallerTools)).toContain('demo.hello(name: string)');
    expect(textOf(await run('correct'))).toContain('1');
  });

  it.each(['timeout', 'aborted'] as const)('requires verification after a write and %s', async (kind) => {
    const write = vi.fn();
    const registry = createCodemodeRegistry();
    registry.register('pkg', namespace({ bind: () => ({ hello: write }) }));
    const isolate: PoIsolateService = {
      abiVersion: 1,
      liveObjects: true,
      async run(request) {
        await (request.globals.demo as { hello(): Promise<void> }).hello();
        return { ok: false, error: { kind, name: 'Error', message: 'stopped' } };
      },
    };
    const { exec } = createCodemodeTools({ registry, isolate: () => isolate });
    const result = await exec.execute('id', { code: 'write' }, undefined, undefined, execution);
    expect(result.details).toMatchObject({ recovery: { started: true, status: kind } });
    expect(textOf(result)).toContain('Before retrying');
    expect(textOf(result)).not.toMatch(/nothing ran/i);
    expect(write).toHaveBeenCalledTimes(1);
  });
  it('shows known source lines to the agent without exporting the error body', async () => {
    const isolate: PoIsolateService = {
      abiVersion: 1,
      liveObjects: true,
      run: async () => ({
        ok: false,
        error: { kind: 'compile', name: 'SyntaxError', message: 'SECRET_SENTINEL', line: 7 },
      }),
    };
    const tools = createCodemodeTools({ registry: createCodemodeRegistry(), isolate: () => isolate });
    const result = await tools.exec.execute('failure', { code: 'fail' }, undefined, undefined, execution);
    expect(textOf(result)).toContain('SyntaxError: SECRET_SENTINEL (line 7)');
    expect(result.details).toMatchObject({ failure: { kind: 'validation', reason: 'SyntaxError' } });
    expect(JSON.stringify(result.details)).not.toContain('SECRET_SENTINEL');
  });

  it.each([
    ['discover is not defined', 'not script globals'],
    ["Cannot access 'lint' before initialization", 'rename the local'],
  ])('treats the ReferenceError "%s" as a script mistake with a hint', async (message, hint) => {
    const isolate: PoIsolateService = {
      abiVersion: 1,
      liveObjects: true,
      run: async (request) => {
        request.onUncaught?.('script', new Error(message));
        return { ok: false, error: { kind: 'error', name: 'ReferenceError', message } };
      },
    };
    const tools = createCodemodeTools({ registry: createCodemodeRegistry(), isolate: () => isolate });
    const result = await tools.exec.execute('failure', { code: 'fail' }, undefined, undefined, execution);
    expect(textOf(result)).toContain(hint);
    expect(result.details).toMatchObject({ failure: { kind: 'validation', reason: 'ReferenceError' } });
  });

  it.each([
    ['V8', 'ReferenceError', 'browsr is not defined', ' Did you mean `browser`?'],
    ['QuickJS', 'ReferenceError', "'browsr' is not defined", ' Did you mean `browser`?'],
    [
      'V8',
      'TypeError',
      'browser.clik is not a function',
      ' Did you mean `browser.click`, `browser.close`, `browser.form.type`?',
    ],
    [
      'V8',
      'TypeError',
      'browser.form.tpye is not a function',
      ' Did you mean `browser.form.type`, `browser.close`, `browser.click`?',
    ],
    ['QuickJS', 'TypeError', 'not a function', ''],
    ['V8', 'ReferenceError', 'zzzzzz is not defined', ''],
    ['V8', 'TypeError', 'other.clik is not a function', ''],
    ['V8', 'TypeError', "Cannot read properties of undefined (reading 'type')", ''],
  ])('suggests names for a %s %s "%s"', async (_engine, name, message, suggestion) => {
    const isolate: PoIsolateService = {
      abiVersion: 1,
      liveObjects: true,
      run: async (request) => {
        request.onUncaught?.('script', new Error(message));
        return { ok: false, error: { kind: 'error', name, message } };
      },
    };
    const registry = createCodemodeRegistry();
    registry.register(
      'pkg',
      namespace({
        name: 'browser',
        declarations:
          'declare const browser: {\n  click(ref: string): Promise<void>;\n  close(): Promise<void>;\n  form: {\n    type(text: string): Promise<void>;\n  };\n  title: string;\n};',
      }),
    );
    const tools = createCodemodeTools({ registry, isolate: () => isolate });
    const text = textOf(await tools.exec.execute('failure', { code: 'fail' }, undefined, undefined, execution));
    expect(text.startsWith(`${name}: ${message}${suggestion}`)).toBe(true);
    if (suggestion === '') expect(text).not.toContain('Did you mean');
  });

  it.each(['TypeError', 'AbortError'] as const)('preserves setup %s without assuming cancellation', async (name) => {
    const registry = createCodemodeRegistry();
    registry.register(
      'test',
      namespace({
        bind: () => {
          throw name === 'AbortError' ? new DOMException('setup failed', name) : new TypeError('setup failed');
        },
      }),
    );
    const run = vi.fn();
    const tools = createCodemodeTools({ registry, isolate: () => ({ abiVersion: 1, liveObjects: true, run }) });
    const result = await tools.exec.execute('failure', { code: 'fail' }, undefined, undefined, execution);
    expect(result.details).toMatchObject({ failure: { kind: 'unknown', reason: name } });
    expect(textOf(result)).toContain(`${name}: Code mode could not run the script: setup failed`);
    expect(run).not.toHaveBeenCalled();
  });

  it('preserves owned cancellation before isolate dispatch', async () => {
    const controller = new AbortController();
    controller.abort();
    const run = vi.fn();
    const tools = createCodemodeTools({
      registry: createCodemodeRegistry(),
      isolate: () => ({ abiVersion: 1, liveObjects: true, run }),
    });
    const result = await tools.exec.execute('failure', { code: 'fail' }, controller.signal, undefined, execution);
    expect(result.details).toMatchObject({
      failure: { kind: 'aborted', reason: 'ExecRefused' },
      recovery: { status: 'refused', started: false },
    });
    expect(run).not.toHaveBeenCalled();
  });

  it.each(['timeout', 'error'] as const)('does not conflate %s TimeoutError with an owned deadline', async (kind) => {
    const isolate: PoIsolateService = {
      abiVersion: 1,
      liveObjects: true,
      run: async () => ({ ok: false, error: { kind, name: 'TimeoutError', message: 'timed out' } }),
    };
    const tools = createCodemodeTools({ registry: createCodemodeRegistry(), isolate: () => isolate });
    const result = await tools.exec.execute('failure', { code: 'fail' }, undefined, undefined, execution);
    expect(result.details).toMatchObject({
      failure: { kind: kind === 'timeout' ? 'timeout' : 'unknown', reason: 'TimeoutError' },
    });
    if (kind === 'timeout') {
      expect(textOf(result)).toContain('Split the work');
      expect(textOf(result)).toContain('raise timeoutMs');
    } else expect(textOf(result)).not.toContain('timeoutMs');
  });

  it.each(['foreground', 'background'] as const)(
    'keeps the primary deadline failure when %s cleanup fails',
    async (mode) => {
      const registry = createCodemodeRegistry();
      const cleanup = vi.fn(() => {
        throw new Error(`cleanup broke ${'x'.repeat(20_000)}`);
      });
      registry.register(
        'test',
        namespace({
          bind: (run) => {
            run.onDispose(cleanup);
            return {};
          },
        }),
      );
      const isolate: PoIsolateService = {
        abiVersion: 1,
        liveObjects: true,
        run: async () => ({
          ok: false,
          error: { kind: 'timeout', name: 'TimeoutError', message: 'primary deadline', line: 3 },
        }),
      };
      const admit = vi.fn(async (_message: unknown) => undefined);
      const context = {
        ...execution,
        session: { admitMessage: admit },
        client: { notify: vi.fn() },
      } as unknown as PoHeadlessExecutionContext;
      const tools = createCodemodeTools({ registry, isolate: () => isolate });
      try {
        let result;
        if (mode === 'foreground')
          result = await tools.exec.execute('failure', { code: 'fail' }, undefined, undefined, context);
        else {
          await tools.exec.execute('failure', { code: 'fail', background: true }, undefined, undefined, context);
          await vi.waitFor(() => expect(admit).toHaveBeenCalledOnce());
          result = (
            admit.mock.calls[0]![0] as {
              details: { result: Awaited<ReturnType<typeof tools.exec.execute>> };
            }
          ).details.result;
        }
        expect(result.isError).toBe(true);
        expect(result.details).toMatchObject({ failure: { kind: 'timeout', reason: 'TimeoutError' } });
        expect(textOf(result)).toContain('TimeoutError: primary deadline (line 3)');
        expect(textOf(result)).toContain('cleanup broke');
        expect(textOf(result).length).toBeLessThan(11_000);
        expect(cleanup).toHaveBeenCalledOnce();
      } finally {
        await tools.dispose();
      }
    },
  );

  it('fails when cleanup is the only failure', async () => {
    const registry = createCodemodeRegistry();
    registry.register(
      'test',
      namespace({
        bind: (run) => {
          run.onDispose(() => {
            throw new TypeError('cleanup broke');
          });
          return {};
        },
      }),
    );
    const tools = createCodemodeTools({ registry, isolate: () => fakeIsolate({ done: () => 'done' }) });
    const result = await tools.exec.execute('cleanup', { code: 'done' }, undefined, undefined, execution);
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({ failure: { kind: 'unknown', reason: 'CleanupError' } });
    expect(textOf(result)).toContain('cleanup broke');
  });

  it('scopes bashActive for node: imports and bound namespaces to execution.callerToolNames', async () => {
    const registry = createCodemodeRegistry();
    let seenCallerToolNames: readonly string[] | undefined;
    registry.register(
      'probe',
      namespace({
        name: 'probe',
        bind: (run) => {
          seenCallerToolNames = run.callerToolNames;
          return {};
        },
      }),
    );
    const bashActive = vi.fn((callerToolNames?: readonly string[]) =>
      callerToolNames === undefined ? true : callerToolNames.includes('bash'),
    );
    const npm = { import: vi.fn(async () => ({ default: 'ok' })) };
    const isolate: PoIsolateService = {
      abiVersion: 1,
      liveObjects: true,
      async run(request) {
        try {
          await request.resolveImport!('node:crypto');
          return { ok: true, value: 'imported' };
        } catch (error) {
          return {
            ok: false,
            error: {
              kind: 'error',
              name: error instanceof Error ? error.name : 'Error',
              message: error instanceof Error ? error.message : String(error),
            },
          };
        }
      },
    };
    const tools = createCodemodeTools({
      registry,
      isolate: () => isolate,
      npm: () => npm,
      bashActive,
    });
    const childWithoutBash: PoHeadlessExecutionContext = {
      ...execution,
      caller: 'child',
      callerToolNames: ['read', 'exec'],
    };
    const blocked = await tools.exec.execute(
      'child-no-bash',
      { code: 'import' },
      undefined,
      undefined,
      childWithoutBash,
    );
    expect(blocked.isError).toBe(true);
    expect(textOf(blocked)).toContain('Node built-ins need the bash tool in this session.');
    expect(seenCallerToolNames).toEqual(['read', 'exec']);
    expect(npm.import).not.toHaveBeenCalled();

    const childWithBash: PoHeadlessExecutionContext = {
      ...execution,
      caller: 'child',
      callerToolNames: ['read', 'bash', 'exec'],
    };
    const allowed = await tools.exec.execute(
      'child-with-bash',
      { code: 'import' },
      undefined,
      undefined,
      childWithBash,
    );
    expect(allowed.isError).toBeUndefined();
    expect(npm.import).toHaveBeenCalledWith('node:crypto', expect.any(Object));
  });
});

it.each([
  ['timeout', 'timeout'],
  ['aborted', 'aborted'],
  ['compile', 'validation'],
  ['error', 'unknown'],
] as const)('preserves isolate category %s as %s', async (kind, expected) => {
  const isolate: PoIsolateService = {
    abiVersion: 1,
    liveObjects: true,
    run: async () => ({ ok: false, error: { kind, name: 'TypeError', message: 'SECRET_SENTINEL' } }),
  };
  const { exec } = createCodemodeTools({ registry: createCodemodeRegistry(), isolate: () => isolate });
  const result = await exec.execute('failure', { code: 'fail' }, undefined, undefined, execution);
  expect(result.isError).toBe(true);
  expect(result.details).toMatchObject({ failure: { kind: expected, reason: 'TypeError' } });
});

it('uses the admitted session locale for stop notices, with per-device delivery copy', async () => {
  let locale: string | undefined;
  const localization = {
    translate: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
      translateMessage(
        { 'zh-CN': { 'codemode.notice.notRunning': '此会话中没有正在运行的后台脚本 {id}。' } },
        locale,
        key,
        fallback,
        vars,
      ),
  };
  const tools = createCodemodeTools(
    { registry: createCodemodeRegistry(), isolate: () => fakeIsolate({}) },
    localization,
  );
  const notify = vi.fn();
  for (const selected of [undefined, 'zh-CN', 'en']) {
    locale = selected;
    await tools.stopCommand.execute('script-123', {
      ...execution,
      client: { notify },
    } as unknown as PoHeadlessExecutionContext);
    expect(notify).toHaveBeenLastCalledWith({
      body:
        selected === 'zh-CN'
          ? '此会话中没有正在运行的后台脚本 script-123。'
          : 'No running background script script-123 in this session.',
      level: 'warning',
      localization: {
        body: {
          key: 'codemode.notice.notRunning',
          fallback: 'No running background script {id} in this session.',
          vars: { id: 'script-123' },
        },
      },
    });
  }
  await tools.dispose();
});

describe('exec declaration', () => {
  it('prioritizes critical summaries before applying the description cap', () => {
    const registry = createCodemodeRegistry();
    for (let i = 0; i < 80; i++) registry.register('pkg', namespace({ name: `other${i}`, summary: 'x'.repeat(180) }));
    for (const [index, name] of ['brain', 'runner', 'shell', 'files'].entries())
      registry.register('pkg', namespace({ name, promptPriority: 4 - index, promptGuideline: 'Use ' + name }));
    const { exec } = createCodemodeTools({ registry, isolate: () => fakeIsolate({}), bashActive: () => true });
    const description = exec.description;
    expect(description.length).toBeLessThanOrEqual(8000);
    expect(description).toMatch(/- files:.*\n- shell:.*\n- runner:.*\n- brain:.*\n- other0:.*\n- other1:/u);
    expect(description).toContain('more; discover() lists all');
    expect(exec.promptSnippet).toBe('Run TypeScript with files, shell, runner, brain. Use discover for signatures.');
    expect(exec.promptGuidelines).toEqual(['Use files', 'Use shell', 'Use runner', 'Use brain']);
  });

  it('orders tied contributors stably, retaining both owners until withdrawal', async () => {
    const registry = createCodemodeRegistry();
    const { exec, discover } = createCodemodeTools({ registry, isolate: () => fakeIsolate({}) });
    const guidance = { promptPriority: 1, promptGuideline: 'One shared instruction.' };
    const first = registry.register('a', namespace({ ...guidance, name: 'zeta' }));
    registry.register('b', namespace({ ...guidance, name: 'alpha', eligible: (tools) => !tools }));
    expect(exec.promptSnippet).toContain('with zeta, alpha.');
    expect(exec.promptGuidelines).toEqual([guidance.promptGuideline]);
    expect(exec.promptGuidelineContributions).toEqual([
      { source: 'a', name: 'zeta', text: guidance.promptGuideline },
      { source: 'b', name: 'alpha', text: guidance.promptGuideline },
    ]);
    const child = { ...execution, callerToolNames: ['exec'] };
    expect(textOf(await discover.execute('c', {}, undefined, undefined, child))).not.toContain('alpha');
    first.dispose();
    expect(exec.promptGuidelineContributions).toEqual([{ source: 'b', name: 'alpha', text: guidance.promptGuideline }]);
  });

  it('refreshes guidance for host, owner and bash policy changes without changing remote declarations', () => {
    let active = true;
    let bash = true;
    let service: PoIsolateService | undefined = fakeIsolate({}, false);
    const registry = createCodemodeRegistry({ isActive: (owner) => owner !== 'help' || active });
    const options = { registry, isolate: () => service, bashActive: () => bash };
    const { exec } = createCodemodeTools(options);
    const remote = createCodemodeTools({ ...options, allowBackground: false }).exec;
    const initial = JSON.stringify(remote);
    registry.register('help', namespace({ name: 'brain', portable: true, promptPriority: 40 }));
    registry.register('host', namespace({ name: 'shell', portable: true, promptPriority: 20, eligible: () => bash }));
    registry.register('local', namespace({ name: 'runner' }));
    expect(exec.promptSnippet).toContain('with shell, brain.');
    expect(exec.description).not.toContain('- runner:');
    expect(exec.promptGuidelines?.join(' ')).not.toContain('runner');
    expect(JSON.stringify(remote)).toBe(initial);
    active = false;
    bash = false;
    expect(JSON.stringify(exec)).not.toMatch(/brain|shell|runner/u);
    expect(exec.promptGuidelines).toEqual([]);
    active = true;
    service = undefined;
    expect(JSON.stringify(exec)).not.toMatch(/brain|shell|runner/u);
  });

  it.each(['read', 'write'])('suggests files.read only when declared (files.%s)', async (member) => {
    const registry = createCodemodeRegistry();
    registry.register(
      'files',
      namespace({ name: 'files', declarations: `declare const files: { ${member}(): void; };` }),
    );
    const isolate = fakeIsolate({
      main: () => {
        throw new ReferenceError('read is not defined');
      },
    });
    const { exec } = createCodemodeTools({ registry, isolate: () => isolate });
    const result = await exec.execute('read', { code: 'main' }, undefined, undefined, execution);
    expect(textOf(result).includes('files.read')).toBe(member === 'read');
    expect(textOf(result)).toContain('direct tools are not script globals');
    const restricted = await exec.execute('child', { code: 'main' }, undefined, undefined, {
      ...execution,
      caller: 'child',
      callerToolNames: ['exec'],
    });
    expect(textOf(restricted)).not.toContain('files.read');
  });

  it('keeps the schema stable while guidance, discovery and execution follow active owners and replacements', async () => {
    let active = true;
    const registry = createCodemodeRegistry({ isActive: () => active });
    const isolate = fakeIsolate({ main: (globals) => globals.demo.hello('agent') });
    const { exec, discover } = createCodemodeTools({ registry, isolate: () => isolate });
    const declaration = JSON.stringify([exec.providerDescription, exec.parameters]);
    expect(exec.providerDescription).toContain('discover()');
    expect(exec.description).toContain('full server trust');
    expect(exec.description).toContain('discover()');
    const check = async (expected?: string) => {
      expect(JSON.stringify([exec.providerDescription, exec.parameters])).toBe(declaration);
      expect(exec.description.includes('- demo:')).toBe(expected !== undefined);
      const index = await discover.execute('list', {}, undefined, undefined, execution);
      expect(textOf(index).includes('demo')).toBe(expected !== undefined);
      const result = await exec.execute('run', { code: 'main' }, undefined, undefined, execution);
      if (expected) expect(textOf(result)).toContain(expected);
      else expect(result.isError).toBe(true);
    };
    const registration = registry.register('pkg', namespace());
    await check('hi agent');
    active = false;
    await check();
    active = true;
    registration.dispose();
    await check();
    registry.register('other', namespace({ bind: () => ({ hello: () => 'replacement' }) }));
    await check('replacement');
  });
});

describe('background handoff', () => {
  const admitted = () => {
    const admit = vi.fn(async (_message: { details: { notice?: string } }) => undefined);
    const context = {
      ...execution,
      caller: 'main',
      session: { admitMessage: admit },
      client: { notify: vi.fn() },
    } as unknown as PoHeadlessExecutionContext;
    return { admit, context };
  };

  it('keeps bounded file paths beyond the card limit and through foreground and background failures', async () => {
    const registry = createCodemodeRegistry();
    registry.register(
      'test',
      namespace({
        bind: (run) => ({
          burst: () => {
            const record = (tool: string, path: string, ok = true, content = '') =>
              run.record?.({ name: `files.${tool}`, tool, args: { path, content }, ok, ms: 1 });
            record('write', 'large', true, 'secret'.repeat(4000));
            record('write', './large');
            record('write', 'blocked', false);
            for (let i = 0; i < 501; i++) record('read', String(i));
            record('edit', 'src/../last');
          },
        }),
      }),
    );
    const { context, admit } = admitted();
    const tools = createCodemodeTools({
      registry,
      isolate: () =>
        fakeIsolate({
          burst: (g) => {
            g.demo.burst();
            throw new Error('later failure');
          },
        }),
    });
    try {
      const result = await tools.exec.execute('a', { code: 'burst' }, undefined, undefined, context);
      const fileOperations = {
        read: Array.from({ length: 500 }, (_, i) => `/repo/${i + 1}`),
        written: ['/repo/large'],
        edited: ['/repo/last'],
      };
      expect(result.isError).toBe(true);
      expect(result.details).toMatchObject({ fileOperations });
      const { calls } = result.details as { calls: { args: unknown }[] };
      expect(calls).toHaveLength(50);
      expect(calls[0]!.args).toEqual({ path: 'large' });
      expect(JSON.stringify(result.details)).not.toContain('secret');
      await tools.exec.execute('b', { code: 'burst', background: true }, undefined, undefined, context);
      await vi.waitFor(() => expect(admit).toHaveBeenCalled());
      expect(admit.mock.calls[0]![0]).toMatchObject({ details: { result: { details: { fileOperations } } } });
    } finally {
      await tools.dispose();
    }
  });

  it('keeps the calls a run made before it moved to the background', async () => {
    vi.useFakeTimers();
    const registry = createCodemodeRegistry();
    registry.register(
      'test',
      namespace({
        bind: (run) => ({ tick: () => run.record?.({ name: 'demo.tick', tool: 'demo', args: {}, ok: true, ms: 1 }) }),
      }),
    );
    const { context } = admitted();
    const tools = createCodemodeTools({
      registry,
      isolate: () =>
        fakeIsolate({
          long: async (g) => {
            g.demo.tick();
            await Promise.resolve(g.sleep(31_000));
            return 'done';
          },
        }),
    });
    try {
      const pending = tools.exec.execute('a', { code: 'long' }, undefined, undefined, context);
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await pending).details).toEqual({
        id: expect.any(String),
        bodyUnits: expect.any(Number),
        originalBodyUnits: expect.any(Number),
        spill: 'none',
        calls: [expect.objectContaining({ name: 'demo.tick', ok: true })],
      });
    } finally {
      await tools.dispose();
      vi.useRealTimers();
    }
  });

  it.each([
    ['completed', '// Check the build', () => 'ok'],
    ['failed', '// Check the build', () => Promise.reject(new TypeError('broke'))],
    ['stopped', '// Check the build', (_g: Loose, request: PoIsolateRequest) => waitForAbort(request)],
    ['timed out', '// Check the build', (_g: Loose, request: PoIsolateRequest) => waitForAbort(request)],
  ] as const)('tells the transcript a background script %s, in plain words', async (status, code, script) => {
    const { admit, context } = admitted();
    const tools = createCodemodeTools({
      registry: createCodemodeRegistry(),
      isolate: () => fakeIsolate({ [code]: script }),
    });
    try {
      const started = await tools.exec.execute(
        'a',
        { code, background: true, ...(status === 'timed out' ? { timeoutMs: 1_000 } : {}) },
        undefined,
        undefined,
        context,
      );
      if (status === 'stopped') {
        const { id } = started.details as { id: string };
        await tools.execCancel.execute('b', { id }, undefined, undefined, context);
      }
      await vi.waitFor(() => expect(admit).toHaveBeenCalled(), { timeout: 3_000 });
      expect(admit.mock.calls[0]?.[0].details.notice).toBe(`Background script ${status}: Check the build`);
    } finally {
      await tools.dispose();
    }
  });

  it('tracks 60 post-detach calls via onBackgroundProgress without triggering onBackgroundChange, and advances numeric rev', async () => {
    vi.useFakeTimers();
    const registry = createCodemodeRegistry();
    let release!: () => void;
    registry.register(
      'demo',
      namespace({
        name: 'demo',
        bind: (run) => ({
          ping: (n: number) => {
            run.record?.({ name: 'demo.ping', tool: 'demo', args: { n }, ok: true, ms: 1 });
          },
        }),
      }),
    );
    const { admit, context } = admitted();
    const onBackgroundChange = vi.fn();
    const onBackgroundProgress = vi.fn();
    const tools = createCodemodeTools({
      registry,
      onBackgroundChange,
      onBackgroundProgress,
      isolate: () =>
        fakeIsolate({
          burst: async (g) => {
            for (let i = 0; i < 60; i++) g.demo.ping(i);
            await new Promise<void>((resolve) => {
              release = resolve;
            });
            return 'ok';
          },
        }),
    });
    try {
      const started = await tools.exec.execute('a', { code: 'burst', background: true }, undefined, undefined, context);
      const { id } = started.details as { id: string };
      await vi.advanceTimersByTimeAsync(600);
      expect(onBackgroundProgress).toHaveBeenCalledTimes(1);
      // Only structural start fired onBackgroundChange, not the 60 progress records.
      expect(onBackgroundChange).toHaveBeenCalledTimes(1);
      expect(tools.backgroundScripts(execution.sessionId)).toMatchObject([
        { id, status: 'running', callsCount: 60, lastCall: 'demo.ping', inspectable: true },
      ]);
      const detail = tools.readScriptDetail(execution.sessionId, id);
      expect(detail).toMatchObject({
        unchanged: false,
        phase: 'live',
        totalCalls: 60,
        omittedCallsCount: 10,
        callsTruncated: true,
      });
      expect(detail && !detail.unchanged ? detail.calls : []).toHaveLength(50);
      const same = tools.readScriptDetail(execution.sessionId, id, detail?.rev);
      expect(same).toMatchObject({ unchanged: true, rev: detail?.rev });
      release();
      await vi.waitFor(() => expect(admit).toHaveBeenCalled());
      expect(tools.backgroundWork.listActiveWork()).toEqual([]);
      expect(tools.recentBackgroundScripts(execution.sessionId)).toMatchObject([
        { id, outcome: 'completed', callsCount: 60, lastCall: 'demo.ping', inspectable: true },
      ]);
      // Expiry timer purges recent snapshot after 10 minutes without incoming frames.
      onBackgroundProgress.mockClear();
      await vi.advanceTimersByTimeAsync(600_001);
      expect(tools.recentBackgroundScripts(execution.sessionId)).toEqual([]);
      expect(tools.readScriptDetail(execution.sessionId, id)).toBeUndefined();
      expect(onBackgroundProgress).toHaveBeenCalled();
    } finally {
      release?.();
      await tools.dispose();
      vi.useRealTimers();
    }
  });

  it('leaves no deadline, progress or snapshot expiry timer after disposal', async () => {
    vi.useFakeTimers();
    const { context } = admitted();
    const progress = vi.fn();
    const registry = createCodemodeRegistry();
    registry.register(
      'demo',
      namespace({
        bind: (run) => ({ ping: () => run.record?.({ name: 'demo.ping', tool: 'demo', args: {}, ok: true, ms: 1 }) }),
      }),
    );
    const isolate = fakeIsolate({
      done: () => 'finished',
      wait: (globals, request) => {
        globals.demo.ping();
        return waitForAbort(request);
      },
    });
    const tools = createCodemodeTools({
      registry,
      isolate: () => isolate,
      onBackgroundProgress: progress,
    });
    const launch = (code: string) =>
      tools.exec.execute(code, { code, background: true }, undefined, undefined, context);
    try {
      await launch('done');
      await vi.waitFor(() => expect(tools.recentBackgroundScripts(context.sessionId)).toHaveLength(1));
      await launch('wait');
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      await tools.dispose();
      expect(vi.getTimerCount()).toBe(0);
      expect(tools.backgroundScripts(context.sessionId)).toEqual([]);
      expect(tools.recentBackgroundScripts(context.sessionId)).toEqual([]);
      expect(progress).not.toHaveBeenCalled();
    } finally {
      await tools.dispose();
      vi.useRealTimers();
    }
  });

  it('holds concurrency slot through blocked saveLog and releases even on completion', async () => {
    const saveResolvers: Array<() => void> = [];
    const saveLog = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          saveResolvers.push(() => resolve('/tmp/saved.log'));
        }),
    );
    const { context } = admitted();
    const tools = createCodemodeTools({
      registry: createCodemodeRegistry(),
      scripts: {
        list: async () => [],
        save: async () => ({ specifier: 'session:exec-1', path: '/tmp/exec-1.ts' }),
        resolve: async () => {
          throw new Error('unused');
        },
        saveLog,
      },
      isolate: () =>
        fakeIsolate({
          log: (g) => {
            g.console.log('x'.repeat(20_000));
            return 'done';
          },
        }),
    });
    try {
      const runs = Array.from({ length: 8 }, (_, index) =>
        tools.exec.execute(`c-${index}`, { code: 'log' }, undefined, undefined, context),
      );
      await vi.waitFor(() => expect(saveLog).toHaveBeenCalledTimes(8));
      // All 8 slots are still held while saveLog is blocked, so a 9th run is refused.
      const ninth = await tools.exec.execute('c-9', { code: 'log' }, undefined, undefined, context);
      expect(ninth.isError).toBe(true);
      for (const release of saveResolvers.splice(0)) release();
      const finished = await Promise.all(runs);
      expect(finished).toHaveLength(8);
      // Slots released cleanly after saveLog + toResult; a subsequent run succeeds.
      saveLog.mockResolvedValueOnce('/tmp/after.log');
      const tenth = await tools.exec.execute('c-10', { code: 'log' }, undefined, undefined, context);
      expect(tenth.isError).toBeUndefined();
    } finally {
      for (const release of saveResolvers.splice(0)) release();
      await tools.dispose();
    }
  });

  it('evicts oldest reporting snapshot past 10 without removing job from backgroundWork or breaking delivery', async () => {
    const resolvers: Array<() => void> = [];
    const admit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const context = { ...execution, session: { admitMessage: admit } } as unknown as PoHeadlessExecutionContext;
    const tools = createCodemodeTools({
      registry: createCodemodeRegistry(),
      isolate: () => fakeIsolate({ fast: () => 'ok' }),
    });
    try {
      const ids: string[] = [];
      for (let i = 0; i < 11; i++) {
        const started = await tools.exec.execute(
          `r-${i}`,
          { code: 'fast', background: true },
          undefined,
          undefined,
          context,
        );
        ids.push((started.details as { id: string }).id);
        await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(i + 1));
      }
      // All 11 reporting jobs remain owned by backgroundWork; the oldest snapshot was evicted.
      expect(tools.backgroundWork.listActiveWork()).toHaveLength(11);
      const first = tools.backgroundScripts(execution.sessionId).find((s) => s.id === ids[0]);
      expect(first).toMatchObject({ status: 'reporting', inspectable: false });
      expect(tools.readScriptDetail(execution.sessionId, ids[0]!)).toBeUndefined();
      expect(tools.readScriptDetail(execution.sessionId, ids[10]!)).toBeDefined();
      for (const resolve of resolvers) resolve();
      await vi.waitFor(() => expect(tools.backgroundWork.listActiveWork()).toEqual([]));
    } finally {
      for (const resolve of resolvers) resolve();
      await tools.dispose();
    }
  });

  it('classifies plain TimeoutError as failed and image-bearing approval-pending with legacy completed status', async () => {
    const registry = createCodemodeRegistry();
    registry.register(
      'gated',
      namespace({
        name: 'gated',
        declarations: 'declare const gated: { act(): Promise<string> };',
        bind: () => ({ act: () => 'never' }),
      }),
    );
    const { admit, context } = admitted();
    const tools = createCodemodeTools({
      registry,
      runOperation: async () => ({ status: 'pending', approvalId: 'appr-1', reason: 'Approve action', notes: [] }),
      isolate: () =>
        fakeIsolate({
          plainTimeout: () => {
            const err = new Error('network slow');
            err.name = 'TimeoutError';
            return Promise.reject(err);
          },
          approvalWithImage: async (g) => {
            g.image(
              'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
              'image/png',
            );
            await Promise.resolve(g.gated.act());
          },
        }),
    });
    try {
      await tools.exec.execute('t1', { code: 'plainTimeout', background: true }, undefined, undefined, context);
      await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(1));
      expect(admit.mock.calls[0]?.[0].details).toMatchObject({ status: 'failed', outcome: 'failed' });

      await tools.exec.execute('t2', { code: 'approvalWithImage', background: true }, undefined, undefined, context);
      await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(2));
      expect(admit.mock.calls[1]?.[0].details).toMatchObject({
        status: 'completed',
        outcome: 'approval-pending',
        notice: 'Background script sent for approval: approvalWithImage',
      });
      const details = admit.mock.calls[1]?.[0].details as
        | { result?: { isError?: boolean; content?: Array<{ type: string }> } }
        | undefined;
      const result = details?.result;
      expect(result?.isError).toBeUndefined();
      expect(result?.content?.some((part) => part.type === 'image')).toBe(true);
    } finally {
      await tools.dispose();
    }
  });
});

function waitForAbort(request: PoIsolateRequest): Promise<never> {
  return new Promise((_resolve, reject) => {
    request.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
}

it('exposes only active files, records completed operations and restores direct tools on withdrawal', async () => {
  const registry = createCodemodeRegistry();
  const cleanup: (() => void)[] = [];
  let allowed = true;
  let refresh = () => {};
  const restore = vi.fn();
  const restrict = vi.fn(() => ({ dispose: restore }));
  const files = createFilesNamespace(
    registry,
    {
      context: execution,
      isSourceActive: () => true,
      allowsToolCapability: () => allowed,
      subscribeSelection: (fn: () => void) => {
        refresh = fn;
        return () => {};
      },
      registerResource: () => ({ dispose() {} }),
      registerToolRestriction: restrict,
    } as unknown as PoHeadlessHostService,
    cleanup,
  );
  const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'done' }] }));
  const tool = { name: 'read', description: 'read', parameters: Type.Object({ path: Type.String() }), execute };
  const handle = files.register('pkg', tool);
  expect(() => files.register('pkg', tool)).toThrow(/duplicate/);
  expect(registry.list()).toHaveLength(0);
  expect(restrict).not.toHaveBeenCalled();
  files.isolate(true);
  expect(restrict).toHaveBeenCalledWith({ excludedTools: ['read'], reason: 'superseded', localOnly: true });
  const isolate = fakeIsolate({ main: (g) => g.files.read({ path: 'sample' }) });
  const tools = createCodemodeTools({ registry, isolate: () => isolate });
  const result = await tools.exec.execute('file', { code: 'main' }, undefined, undefined, execution);
  expect(result.details).toMatchObject({
    fileOperations: { read: ['/repo/sample'] },
    calls: [{ name: 'files.read', ok: true }],
  });
  const bind = (callerToolNames: string[]) =>
    registry
      .list()[0]!
      .bind({ sessionId: 'session-1', signal: new AbortController().signal, onDispose() {}, callerToolNames }).read as (
      input: unknown,
    ) => Promise<unknown>;
  const read = bind(['read']);
  await expect(read({ path: 2 })).rejects.toMatchObject({
    code: 'member/invalid_args',
    ran: false,
    message: expect.stringMatching(/Invalid files\.read arguments at \/path:/),
  });
  await expect(bind([])({ path: 'a' })).rejects.toThrow(/unavailable/);
  allowed = false;
  await expect(read({ path: 'a' })).rejects.toThrow(/unavailable/);
  refresh();
  expect(restore).toHaveBeenCalledOnce();
  expect(registry.list()).toHaveLength(0);
  allowed = true;
  refresh();
  files.isolate(false);
  expect(registry.list()).toHaveLength(0);
  files.isolate(true);
  handle.dispose();
  expect(registry.list()).toHaveLength(0);
  expect(execute).toHaveBeenCalledOnce();
  await tools.dispose();
  cleanup.reverse().forEach((fn) => fn());
});

it('pairs lifecycle hooks only around admitted nested file mutations, even when execution fails', async () => {
  const registry = createCodemodeRegistry();
  const cleanup: (() => void)[] = [];
  const events: { toolName: string; toolCallId: string; type: string; isError?: boolean }[] = [];
  const files = createFilesNamespace(
    registry,
    {
      context: execution,
      isSourceActive: () => true,
      allowsToolCapability: () => true,
      subscribeSelection: () => () => {},
      registerResource: () => ({ dispose() {} }),
      registerToolRestriction: () => ({ dispose() {} }),
      async dispatchHook(_type: string, event: (typeof events)[number]) {
        events.push(event);
      },
    } as unknown as PoHeadlessHostService,
    cleanup,
  );
  const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }));
  for (const name of ['edit', 'write', 'read'])
    files.register('pkg', { name, description: name, parameters: Type.Object({ path: Type.String() }), execute });
  files.isolate(true);
  const bind = (callerToolNames: string[]) =>
    registry.list()[0]!.bind({
      sessionId: 'session-1',
      signal: new AbortController().signal,
      toolCallId: 'outer',
      onDispose() {},
      callerToolNames,
    }) as Record<'edit' | 'write' | 'read', (input: unknown) => Promise<unknown>>;
  const input = { path: 'sample' };
  await expect(bind([]).edit(input)).rejects.toThrow(/unavailable/);
  const calls = bind(['read', 'edit', 'write']);
  await expect(calls.edit({})).rejects.toThrow(/Invalid/);
  await calls.read(input);
  expect(events).toEqual([]);
  await expect(calls.edit(input)).resolves.toMatchObject({ content: [{ text: 'ok' }] });
  execute.mockRejectedValueOnce(new Error('failed write'));
  await expect(calls.write(input)).rejects.toThrow('failed write');
  expect(events).toMatchObject([
    { type: 'tool_execution_start', toolName: 'edit', parentToolCallId: 'outer', args: input },
    { type: 'tool_execution_end', toolName: 'edit', isError: false, toolCallId: events[0]!.toolCallId },
    { type: 'tool_execution_start', toolName: 'write', args: input },
    {
      type: 'tool_execution_end',
      toolName: 'write',
      parentToolCallId: 'outer',
      isError: true,
      toolCallId: events[2]!.toolCallId,
    },
  ]);
  expect(new Set(['outer', events[0]!.toolCallId, events[2]!.toolCallId]).size).toBe(3);
  cleanup.reverse().forEach((fn) => fn());
});

it('isolates concurrent restricted children, projects discovery and rechecks each file call', async () => {
  const registry = createCodemodeRegistry();
  const bind = vi.fn(() => ({}));
  registry.register('other', namespace({ portable: true, bind }));
  const files = createFilesNamespace(
    registry,
    {
      context: execution,
      isSourceActive: () => true,
      allowsToolCapability: () => true,
      subscribeSelection: () => () => {},
      registerResource: () => ({ dispose() {} }),
      registerToolRestriction: () => ({ dispose() {} }),
    } as unknown as PoHeadlessHostService,
    [],
  );
  const calls: string[] = [];
  for (const name of ['read', 'grep', 'find', 'ls', 'write', 'edit']) {
    files.register('pkg', {
      name,
      description: name,
      parameters: Type.Object({ path: Type.String() }),
      mainAgentOnly: name === 'edit',
      async execute(_id, _input, _signal, _update, context) {
        calls.push(`${name}:${context.cwd}`);
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });
  }
  files.isolate(true);
  expect(registry.list()[1]?.childTools).toEqual(['read', 'grep', 'find', 'ls', 'write']);
  let allowed = true;
  const scout = {
    ...execution,
    caller: 'child' as const,
    childCwd: '/scout',
    restrictedTools: ['read', 'grep', 'find', 'ls'],
    childAllows: () => allowed,
  };
  const writer = { ...scout, childCwd: '/writer', restrictedTools: ['write', 'edit'], childAllows: () => true };
  const scripts = { save: vi.fn(), saveLog: vi.fn(), list: vi.fn(), resolve: vi.fn() };
  const bounded = fakeIsolate(
    {
      scout: async (g, request) => {
        expect(Object.keys(g.files)).toEqual(scout.restrictedTools);
        expect(g.demo).toBeUndefined();
        expect(g.shell).toBeUndefined();
        expect(request.deadlineMs).toBe(30000);
        await expect(request.resolveImport!('node:fs')).rejects.toThrow(/Imports/);
        await expect(request.resolveImport!('session:exec-1')).rejects.toThrow(/Imports/);
        g.console.log('test');
        await expect(g.files.read({ path: 'file' })).resolves.toMatchObject({ content: [{ text: 'ok' }] });
        allowed = false;
        // The host revokes the native grant centrally before the files member runs.
        await expect(g.files.read({ path: 'file' })).rejects.toMatchObject({ code: 'gate/inactive_namespace' });
        return 'scout done';
      },
      writer: async (g) => {
        expect(Object.keys(g.files)).toEqual(['write']);
        await expect(g.files.write({ path: 'file' })).resolves.toMatchObject({ content: [{ text: 'ok' }] });
        return 'writer done';
      },
    },
    false,
  );
  const live = fakeIsolate({});
  const tools = createCodemodeTools({ registry, isolate: () => live, restrictedIsolate: () => bounded, scripts });
  const discover = async (args: { namespace?: string; query?: string }) =>
    textOf(await tools.discover.execute('d', args, undefined, undefined, scout));
  for (const args of [{}, { namespace: 'files' }, { query: 'read' }]) {
    const result = await discover(args);
    expect(result).toContain('read');
    expect(result).not.toMatch(/write|edit|demo:|shell/);
  }
  const [read, write] = await Promise.all(
    [scout, writer].map((child) =>
      tools.exec.execute('e', { code: child.childCwd.slice(1), timeoutMs: 90000 }, undefined, undefined, child),
    ),
  );
  expect(textOf(read!)).toContain('scout done');
  expect(textOf(write!)).toContain('writer done');
  expect(calls.sort()).toEqual(['read:/scout', 'write:/writer']);
  expect(await discover({})).not.toContain('files');
  expect(bind).not.toHaveBeenCalled();
  for (const method of Object.values(scripts)) expect(method).not.toHaveBeenCalled();
  const unavailable = createCodemodeTools({ registry, isolate: () => live });
  expect((await unavailable.exec.execute('e', { code: 'scout' }, undefined, undefined, scout)).isError).toBe(true);
  expect(live.last).toBeUndefined();
});

it('deduplicates identical run.note warnings within one exec run without altering return values', async () => {
  const registry = createCodemodeRegistry();
  registry.register(
    'pkg',
    namespace({
      declarations: 'declare const demo: { query(value: string): Promise<string> };',
      bind: (run) => ({
        query: async (value: string) => {
          run.note?.('Warning: demo.query normalized alias. Use demo.query(value).');
          return `ok:${value}`;
        },
      }),
    }),
  );
  const isolate = fakeIsolate({
    batch: (g) => Promise.all(['a', 'b', 'c'].map(async (key) => g.demo.query(key))),
  });
  const { exec } = createCodemodeTools({ registry, isolate: () => isolate });
  const result = await exec.execute('call-dedupe', { code: 'batch' }, undefined, undefined, execution);
  expect(result.isError).toBeUndefined();
  const text = textOf(result);
  expect(text).toContain('ok:a');
  expect(text).toContain('ok:c');
  const occurrences = text.split('[note] Warning: demo.query normalized alias. Use demo.query(value).').length - 1;
  expect(occurrences).toBe(1);
});

it('anchors imported node:path resolve and relative to execution.cwd and forwards structuredClone options', async () => {
  const isolate = fakeIsolate({
    pathAndClone: async (globals, request) => {
      const imported = await request.resolveImport!('node:path');
      if (imported.kind !== 'module') throw new Error('Expected node:path module');
      const p = imported.exports as {
        resolve: (...segments: string[]) => string;
        relative: (from: string, to: string) => string;
        default: { resolve: (...segments: string[]) => string };
      };
      const buf = new ArrayBuffer(4);
      const cloneFn = globals.structuredClone as unknown as typeof structuredClone;
      const transferred = cloneFn(buf, { transfer: [buf] });
      return {
        cwdResolved: p.resolve(),
        subResolved: p.resolve('src', 'index.ts'),
        defaultResolved: p.default.resolve('docs'),
        rel: p.relative('/repo', 'src/a.ts'),
        originalByteLength: buf.byteLength,
        transferredByteLength: transferred.byteLength,
      };
    },
  });
  const { exec } = createCodemodeTools({
    registry: createCodemodeRegistry(),
    isolate: () => isolate,
  });
  const result = await exec.execute('call-path-clone', { code: 'pathAndClone' }, undefined, undefined, execution);
  expect(result.isError).toBeUndefined();
  const text = textOf(result);
  expect(text).toContain('"/repo"');
  expect(text).toContain('"/repo/src/index.ts"');
  expect(text).toContain('"/repo/docs"');
  expect(text).toContain('"src/a.ts"');
  expect(text).toContain('"originalByteLength": 0');
  expect(text).toContain('"transferredByteLength": 4');
});

describe('codemodeTools environment binding fencing', () => {
  it('captures trusted binding at admission for foreground runs, lets pure computation finish after a switch, and binds fresh runs to B', async () => {
    let active = { profileId: 'env-a', generation: 1 };
    const seenBindings: Array<{ profileId: string; generation: number } | undefined> = [];
    const registry = createCodemodeRegistry();
    registry.register('probe', {
      name: 'probe',
      summary: 'Probe binding fencing.',
      declarations: 'declare const probe: { check(): Promise<string> };',
      bind(run) {
        seenBindings.push(run.environmentBinding);
        return {
          check: async () => {
            if (
              !run.environmentBinding ||
              run.environmentBinding.profileId !== active.profileId ||
              run.environmentBinding.generation !== active.generation
            ) {
              throw new Error('Environment changed. Start this action again.');
            }
            return `${active.profileId}:${active.generation}`;
          },
        };
      },
    });
    let releasePause!: () => void;
    const paused = new Promise<void>((resolve) => {
      releasePause = resolve;
    });
    let firstRun = true;
    const isolate: PoIsolateService = {
      abiVersion: 1,
      liveObjects: true,
      async run(request) {
        const probe = request.globals.probe as { check(): Promise<string> };
        if (firstRun) {
          firstRun = false;
          const first = await probe.check();
          await paused;
          let secondError: string | undefined;
          try {
            await probe.check();
          } catch (error) {
            secondError = error instanceof Error ? error.message : String(error);
          }
          // Pure computation still completes after the stale environment call fails.
          const pure = 20 + 22;
          return { ok: true, value: { first, secondError, pure } };
        }
        return { ok: true, value: await probe.check() };
      },
    };
    const tools = createCodemodeTools({
      registry,
      isolate: () => isolate,
      environmentBinding: async () => active,
    });
    const pendingFirst = tools.exec.execute('call-a', { code: 'first' }, undefined, undefined, execution);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active = { profileId: 'env-b', generation: 2 };
    releasePause();
    const firstResult = await pendingFirst;
    expect(firstResult.isError).toBeUndefined();
    expect(textOf(firstResult)).toContain('"first": "env-a:1"');
    expect(textOf(firstResult)).toContain('Environment changed. Start this action again.');
    expect(textOf(firstResult)).toContain('"pure": 42');

    const secondResult = await tools.exec.execute('call-b', { code: 'second' }, undefined, undefined, execution);
    expect(secondResult.isError).toBeUndefined();
    expect(textOf(secondResult)).toContain('env-b:2');
    expect(seenBindings).toEqual([
      { profileId: 'env-a', generation: 1 },
      { profileId: 'env-b', generation: 2 },
    ]);
  });

  it('captures binding for background runs and refuses stale approved replay on A to B and A to B to A', async () => {
    let active = { profileId: 'env-a', generation: 1 };
    const seenBindings: Array<{ profileId: string; generation: number } | undefined> = [];
    const executed = vi.fn(async () => 'ran');
    const registry = createCodemodeRegistry();
    registry.register('deploy', {
      name: 'deploy',
      summary: 'Deploy gated call.',
      declarations: 'declare const deploy: { push(target: string): Promise<string> };',
      approval: {
        push: {
          requirement: 'human',
          describe: (target) => ({ title: 'Push', summary: String(target) }),
        },
      },
      bind(run) {
        seenBindings.push(run.environmentBinding);
        return { push: executed };
      },
    });
    const approvalService: PoApprovalService = {
      submit: vi.fn(async () => ({ id: 'appr-1' })),
      registerExecutor: vi.fn(() => () => undefined),
    };
    const tools = createCodemodeTools({
      registry,
      isolate: () => ({
        abiVersion: 1,
        liveObjects: true,
        async run(request) {
          const deploy = request.globals.deploy as { push(target: string): Promise<string> };
          try {
            await deploy.push('prod');
            return { ok: true, value: 'unexpected' };
          } catch (error) {
            return {
              ok: false,
              error: { kind: 'error', name: (error as Error).name, message: (error as Error).message },
            };
          }
        },
      }),
      approval: () => approvalService,
      environmentBinding: async () => active,
    });

    const res = await tools.exec.execute(
      'call-approve',
      { code: 'deploy.push("prod")' },
      undefined,
      undefined,
      execution,
    );
    expect(res.details).toMatchObject({ approvals: [{ approvalId: 'appr-1', name: 'deploy.push' }] });
    expect(executed).not.toHaveBeenCalled();

    // Switch A -> B -> A (same profileId, higher generation).
    active = { profileId: 'env-b', generation: 2 };
    active = { profileId: 'env-a', generation: 3 };
    await expect(
      tools.runApproved(
        {
          approvalId: 'appr-1',
          operation: { kind: 'codemode', name: 'deploy.push' },
          input: ['prod'],
          argumentFormat: 'positional',
        },
        new AbortController().signal,
        'session-1',
      ),
    ).rejects.toThrow('Environment changed. Start this action again.');
    expect(executed).not.toHaveBeenCalled();
    expect(seenBindings[0]).toEqual({ profileId: 'env-a', generation: 1 });
  });

  it('revalidates binding right before invoking an approved member if environment switches during an async hook', async () => {
    let active = { profileId: 'env-a', generation: 1 };
    const executed = vi.fn(async () => 'ran');
    const registry = createCodemodeRegistry();
    registry.register('deploy', {
      name: 'deploy',
      summary: 'Deploy gated call.',
      declarations: 'declare const deploy: { push(target: string): Promise<string> };',
      approval: {
        push: {
          requirement: 'human',
          describe: (target) => ({ title: 'Push', summary: String(target) }),
        },
      },
      bind() {
        return { push: executed };
      },
    });
    const approvalService: PoApprovalService = {
      submit: vi.fn(async () => ({ id: 'appr-hook' })),
      registerExecutor: vi.fn(() => () => undefined),
    };
    const tools = createCodemodeTools({
      registry,
      isolate: () => ({
        abiVersion: 1,
        liveObjects: true,
        async run(request) {
          const deploy = request.globals.deploy as { push(target: string): Promise<string> };
          try {
            await deploy.push('prod');
            return { ok: true, value: 'unexpected' };
          } catch (error) {
            return {
              ok: false,
              error: { kind: 'error', name: (error as Error).name, message: (error as Error).message },
            };
          }
        },
      }),
      approval: () => approvalService,
      environmentBinding: async () => active,
      runOperation: async (call, perform) => {
        if (call.approvedCall) {
          // Simulate environment switching while the async operation hook is in flight.
          active = { profileId: 'env-b', generation: 2 };
          return { status: 'executed', value: await perform(call.args), notes: [] };
        }
        return { status: 'executed', value: await perform(call.args), notes: [] };
      },
    });

    await tools.exec.execute('call-hook-appr', { code: 'deploy.push("prod")' }, undefined, undefined, execution);
    await expect(
      tools.runApproved(
        {
          approvalId: 'appr-hook',
          operation: { kind: 'codemode', name: 'deploy.push' },
          input: ['prod'],
          argumentFormat: 'positional',
        },
        new AbortController().signal,
        'session-1',
      ),
    ).rejects.toThrow('Environment changed. Start this action again.');
    expect(executed).not.toHaveBeenCalled();
  });

  it('captures binding at admission for background exec runs', async () => {
    let active = { profileId: 'env-a', generation: 1 };
    const seenBindings: Array<{ profileId: string; generation: number } | undefined> = [];
    const registry = createCodemodeRegistry();
    registry.register('bg', {
      name: 'bg',
      summary: 'Background binding check.',
      declarations: 'declare const bg: { ping(): Promise<string> };',
      bind(run) {
        seenBindings.push(run.environmentBinding);
        return { ping: async () => 'pong' };
      },
    });
    const tools = createCodemodeTools({
      registry,
      isolate: () => ({
        abiVersion: 1,
        liveObjects: true,
        async run(request) {
          const bg = request.globals.bg as { ping(): Promise<string> };
          return { ok: true, value: await bg.ping() };
        },
      }),
      environmentBinding: async () => active,
    });
    const bgExecution = {
      ...execution,
      caller: 'main' as const,
      session: { admitMessage: vi.fn(async () => ({ admitted: true as const })) },
    } as unknown as PoHeadlessExecutionContext;
    const launched = await tools.exec.execute(
      'call-bg',
      { code: 'bg.ping()', background: true },
      undefined,
      undefined,
      bgExecution,
    );
    expect(launched.isError).toBeUndefined();
    // Switch after admission; the background job retains its admission binding.
    active = { profileId: 'env-b', generation: 2 };
    await tools.dispose();
    expect(seenBindings).toEqual([{ profileId: 'env-a', generation: 1 }]);
  });

  it('fails closed when an environment-bound approval binding is missing after remount', async () => {
    let active = { profileId: 'env-a', generation: 1 };
    const executed = vi.fn(async () => 'ran');
    const registry = createCodemodeRegistry();
    registry.register('deploy', {
      name: 'deploy',
      summary: 'Deploy gated call.',
      declarations: 'declare const deploy: { push(target: string): Promise<string> };',
      approval: {
        push: {
          requirement: 'human',
          describe: (target) => ({ title: 'Push', summary: String(target) }),
        },
      },
      bind() {
        return { push: executed };
      },
    });
    const remounted = createCodemodeTools({
      registry,
      isolate: () => ({
        abiVersion: 1,
        liveObjects: true,
        async run() {
          return { ok: true, value: undefined };
        },
      }),
      environmentBinding: async () => active,
    });
    await expect(
      remounted.runApproved(
        {
          approvalId: 'appr-from-before-remount',
          operation: { kind: 'codemode', name: 'deploy.push' },
          input: ['prod'],
          argumentFormat: 'positional',
        },
        new AbortController().signal,
        'session-1',
      ),
    ).rejects.toThrow('Environment changed. Start this action again.');
    const saved = {
      approvalId: 'saved',
      operation: { kind: 'codemode', name: 'deploy.push' },
      input: ['prod'],
      argumentFormat: 'positional',
      environmentBinding: { ...active },
    } as const;
    active = { profileId: 'env-a', generation: 3 };
    await expect(remounted.runApproved(saved, new AbortController().signal, 'session-1')).rejects.toThrow(
      'Environment changed',
    );
    expect(executed).not.toHaveBeenCalled();
  });

  it('replays an environment independent member after the environment changes', async () => {
    let active = { profileId: 'env-a', generation: 1 };
    const executed = vi.fn(async () => 'ran');
    const registry = createCodemodeRegistry();
    registry.register('deploy', {
      name: 'deploy',
      summary: 'Deploy gated call.',
      declarations:
        'declare const deploy: { push(target: string): Promise<string>; ship(target: string): Promise<string> };',
      approval: {
        push: {
          requirement: 'human',
          environmentIndependent: true,
          describe: (target) => ({ title: 'Push', summary: String(target) }),
        },
        ship: {
          requirement: 'human',
          describe: (target) => ({ title: 'Ship', summary: String(target) }),
        },
      },
      bind() {
        return { push: executed, ship: executed };
      },
    });
    const tools = createCodemodeTools({
      registry,
      isolate: () => ({
        abiVersion: 1,
        liveObjects: true,
        async run() {
          return { ok: true, value: undefined };
        },
      }),
      environmentBinding: async () => active,
    });
    const saved = (name: string) =>
      ({
        approvalId: 'saved-' + name,
        operation: { kind: 'codemode', name: 'deploy.' + name },
        input: ['prod'],
        argumentFormat: 'positional',
        environmentBinding: { profileId: 'env-a', generation: 1 },
      }) as const;
    active = { profileId: 'env-a', generation: 3 };
    // A member that does not opt out still fails closed.
    await expect(tools.runApproved(saved('ship'), new AbortController().signal, 'session-1')).rejects.toThrow(
      'Environment changed. Start this action again.',
    );
    expect(executed).not.toHaveBeenCalled();
    await expect(tools.runApproved(saved('push'), new AbortController().signal, 'session-1')).resolves.toBe('ran');
    // An unbound saved call and a failing binding read are ignored for the opted-out member too.
    const { environmentBinding: _ignored, ...unbound } = saved('push');
    await expect(tools.runApproved(unbound, new AbortController().signal, 'session-1')).resolves.toBe('ran');
    expect(executed).toHaveBeenCalledTimes(2);
  });

  it('validates approvals created in remoteTools via shared approvalBindings and fails closed across unshared instances', async () => {
    let active = { profileId: 'env-a', generation: 1 };
    const executed = vi.fn(async () => 'ran');
    const registry = createCodemodeRegistry();
    registry.register('deploy', {
      name: 'deploy',
      summary: 'Deploy gated call.',
      declarations: 'declare const deploy: { push(target: string): Promise<string> };',
      approval: {
        push: {
          requirement: 'human',
          describe: (target) => ({ title: 'Push', summary: String(target) }),
        },
      },
      bind() {
        return { push: executed };
      },
    });
    let nextId = 0;
    const approvalService: PoApprovalService = {
      submit: vi.fn(async () => ({ id: `appr-remote-${++nextId}` })),
      registerExecutor: vi.fn(() => () => undefined),
    };
    const isolate: PoIsolateService = {
      abiVersion: 1,
      liveObjects: true,
      async run(request) {
        const deploy = request.globals.deploy as { push(target: string): Promise<string> };
        try {
          await deploy.push('prod');
          return { ok: true, value: 'unexpected' };
        } catch (error) {
          return {
            ok: false,
            error: { kind: 'error', name: (error as Error).name, message: (error as Error).message },
          };
        }
      },
    };
    const sharedBindings = new Map<string, { profileId: string; generation: number }>();
    const tools = createCodemodeTools({
      registry,
      isolate: () => isolate,
      approval: () => approvalService,
      environmentBinding: async () => active,
      approvalBindings: sharedBindings,
    });
    const remoteTools = createCodemodeTools({
      registry,
      isolate: () => isolate,
      approval: () => approvalService,
      environmentBinding: async () => active,
      approvalBindings: sharedBindings,
    });
    const unsharedRemote = createCodemodeTools({
      registry,
      isolate: () => isolate,
      approval: () => approvalService,
      environmentBinding: async () => active,
    });

    await remoteTools.exec.execute('call-r1', { code: 'deploy.push("prod")' }, undefined, undefined, execution);
    await remoteTools.exec.execute('call-r2', { code: 'deploy.push("prod")' }, undefined, undefined, execution);
    await unsharedRemote.exec.execute('call-r3', { code: 'deploy.push("prod")' }, undefined, undefined, execution);

    // Matching binding replays via local tools using the shared map.
    await expect(
      tools.runApproved(
        {
          approvalId: 'appr-remote-1',
          operation: { kind: 'codemode', name: 'deploy.push' },
          input: ['prod'],
          argumentFormat: 'positional',
        },
        new AbortController().signal,
        'session-1',
      ),
    ).resolves.toBe('ran');
    expect(executed).toHaveBeenCalledTimes(1);

    // Unshared remote approval has no entry in local tools -> fails closed.
    await expect(
      tools.runApproved(
        {
          approvalId: 'appr-remote-3',
          operation: { kind: 'codemode', name: 'deploy.push' },
          input: ['prod'],
          argumentFormat: 'positional',
        },
        new AbortController().signal,
        'session-1',
      ),
    ).rejects.toThrow('Environment changed. Start this action again.');

    // Switching environment invalidates pending remote approval in shared map.
    active = { profileId: 'env-b', generation: 2 };
    await expect(
      tools.runApproved(
        {
          approvalId: 'appr-remote-2',
          operation: { kind: 'codemode', name: 'deploy.push' },
          input: ['prod'],
          argumentFormat: 'positional',
        },
        new AbortController().signal,
        'session-1',
      ),
    ).rejects.toThrow('Environment changed. Start this action again.');
    expect(executed).toHaveBeenCalledTimes(1);
  });

  it('supports legacy providers without binding or snapshot', async () => {
    const executed = vi.fn(async () => 'legacy-ok');
    const registry = createCodemodeRegistry();
    registry.register('deploy', {
      name: 'deploy',
      summary: 'Deploy gated call.',
      declarations: 'declare const deploy: { push(target: string): Promise<string> };',
      approval: {
        push: {
          requirement: 'human',
          describe: (target) => ({ title: 'Push', summary: String(target) }),
        },
      },
      bind() {
        return { push: executed };
      },
    });
    const approvalService: PoApprovalService = {
      submit: vi.fn(async () => ({ id: 'appr-legacy' })),
      registerExecutor: vi.fn(() => () => undefined),
    };
    const tools = createCodemodeTools({
      registry,
      isolate: () => ({
        abiVersion: 1,
        liveObjects: true,
        async run(request) {
          const deploy = request.globals.deploy as { push(target: string): Promise<string> };
          try {
            await deploy.push('prod');
            return { ok: true, value: 'unexpected' };
          } catch (error) {
            return {
              ok: false,
              error: { kind: 'error', name: (error as Error).name, message: (error as Error).message },
            };
          }
        },
      }),
      approval: () => approvalService,
      environmentBinding: async () => undefined,
    });
    await tools.exec.execute('call-legacy', { code: 'deploy.push("prod")' }, undefined, undefined, execution);
    await expect(
      tools.runApproved(
        {
          approvalId: 'appr-legacy',
          operation: { kind: 'codemode', name: 'deploy.push' },
          input: ['prod'],
          argumentFormat: 'positional',
        },
        new AbortController().signal,
        'session-1',
      ),
    ).resolves.toBe('legacy-ok');
  });

  it('bounds approvalBindings memory for denied approvals and fails closed on evicted entries', async () => {
    const active = { profileId: 'env-a', generation: 1 };
    const executed = vi.fn(async () => 'ran');
    const registry = createCodemodeRegistry();
    registry.register('deploy', {
      name: 'deploy',
      summary: 'Deploy gated call.',
      declarations: 'declare const deploy: { push(target: string): Promise<string> };',
      approval: {
        push: {
          requirement: 'human',
          describe: (target) => ({ title: 'Push', summary: String(target) }),
        },
      },
      bind() {
        return { push: executed };
      },
    });
    let nextId = 0;
    const approvalService: PoApprovalService = {
      submit: vi.fn(async () => ({ id: `appr-bound-${++nextId}` })),
      registerExecutor: vi.fn(() => () => undefined),
    };
    const bindings = new Map<string, { profileId: string; generation: number }>();
    const tools = createCodemodeTools({
      registry,
      isolate: () => ({
        abiVersion: 1,
        liveObjects: true,
        async run(request) {
          const deploy = request.globals.deploy as { push(target: string): Promise<string> };
          try {
            await deploy.push('prod');
            return { ok: true, value: 'unexpected' };
          } catch (error) {
            return {
              ok: false,
              error: { kind: 'error', name: (error as Error).name, message: (error as Error).message },
            };
          }
        },
      }),
      approval: () => approvalService,
      environmentBinding: async () => active,
      approvalBindings: bindings,
    });
    for (let i = 0; i < 1030; i += 1) {
      await tools.exec.execute(`call-bound-${i}`, { code: 'deploy.push("prod")' }, undefined, undefined, execution);
    }
    expect(bindings.size).toBe(1024);
    expect(bindings.has('appr-bound-1')).toBe(false);
    expect(bindings.has('appr-bound-1030')).toBe(true);
    await expect(
      tools.runApproved(
        {
          approvalId: 'appr-bound-1',
          operation: { kind: 'codemode', name: 'deploy.push' },
          input: ['prod'],
          argumentFormat: 'positional',
        },
        new AbortController().signal,
        'session-1',
      ),
    ).rejects.toThrow('Environment changed. Start this action again.');
    expect(executed).not.toHaveBeenCalled();
  });

  it('refuses new admissions when environment provider is withdrawn', async () => {
    let withdrawn = false;
    const tools = createCodemodeTools({
      registry: createCodemodeRegistry(),
      isolate: () => ({
        abiVersion: 1,
        liveObjects: true,
        async run() {
          return { ok: true, value: 'should-not-run' };
        },
      }),
      environmentBinding: async () => {
        if (withdrawn) throw new Error('Environment changed. Start this action again.');
        return { profileId: 'env-a', generation: 1 };
      },
    });
    const first = await tools.exec.execute('call-ok', { code: '1' }, undefined, undefined, execution);
    expect(first.isError).toBeUndefined();
    withdrawn = true;
    const second = await tools.exec.execute('call-withdrawn', { code: '2' }, undefined, undefined, execution);
    expect(second.isError).toBe(true);
    expect(textOf(second)).toContain('Environment changed. Start this action again.');
  });
});

describe('exec combined 16k body budget, protected control lines, and spill policy', () => {
  it('trims a 200 KiB return value to <= 16,384 chars with head-tail marker and spills full 200 KiB to details.logPath', async () => {
    const saved: string[] = [];
    const saveLog = vi.fn(async (text: string) => {
      saved.push(text);
      return '/tmp/session/exec-200k.log';
    });
    const bigLines = Array.from(
      { length: 2_000 },
      (_, i) => `line-${String(i).padStart(4, '0')}-${'a'.repeat(90)}`,
    ).join('\n');
    expect(bigLines.length).toBeGreaterThan(200_000);
    const { exec } = createCodemodeTools({
      registry: createCodemodeRegistry(),
      scripts: {
        list: async () => [],
        save: async () => ({ specifier: 'session:exec-1', path: '/tmp/session/exec-1.ts' }),
        resolve: async () => {
          throw new Error('unused');
        },
        saveLog,
      },
      isolate: () => fakeIsolate({ big: () => bigLines }),
    });
    const result = await exec.execute('big', { code: 'big' }, undefined, undefined, execution);
    expect(result.isError).toBeUndefined();
    const first = result.content[0];
    expect(first?.type).toBe('text');
    const bodyText = (first as { type: 'text'; text: string }).text;
    expect(bodyText.length).toBeLessThanOrEqual(16_384);
    expect(bodyText).toContain('line-0000-');
    expect(bodyText).toContain('line-1999-');
    expect(bodyText).toMatch(/\[\.\.\. \d+ lines? \(\d+ bytes\) omitted \.\.\.\]/u);
    expect(saveLog).toHaveBeenCalledOnce();
    expect(saved[0]).toBe(bigLines);
    expect(result.details).toMatchObject({
      bodyUnits: bodyText.length,
      originalBodyUnits: bigLines.length,
      logPath: '/tmp/session/exec-200k.log',
      spill: 'saved',
    });
    expect(textOf(result)).toContain('Full result: /tmp/session/exec-200k.log');
  });

  it('passes only raw body text to saveLog, excluding approval, rejection, recovery, and footer lines', async () => {
    const saved: string[] = [];
    const saveLog = vi.fn(async (text: string) => {
      saved.push(text);
      return '/tmp/session/exec-body-only.log';
    });
    const registry = createCodemodeRegistry();
    registry.register(
      'test',
      namespace({
        name: 'deploy',
        declarations: 'declare const deploy: { push(target: string): Promise<string> };',
        bind: () => ({
          push: async () => 'pushed',
        }),
      }),
    );
    const { exec } = createCodemodeTools({
      registry,
      runOperation: async () => ({
        status: 'pending' as const,
        approvalId: 'appr-body-only',
        reason: 'Production deploy requires explicit approval.',
        notes: [],
      }),
      scripts: {
        list: async () => [],
        save: async () => ({ specifier: 'session:exec-2', path: '/tmp/session/exec-2.ts' }),
        resolve: async () => {
          throw new Error('unused');
        },
        saveLog,
      },
      isolate: () =>
        fakeIsolate({
          push: async (g) => {
            g.console.log(`START\n${'z'.repeat(25_000)}\nEND`);
            await Promise.resolve(g.deploy.push('prod'));
          },
        }),
    });
    const result = await exec.execute('push', { code: 'push' }, undefined, undefined, execution);
    expect(saveLog).toHaveBeenCalledOnce();
    const persisted = saved[0]!;
    expect(persisted).toBe(`START\n${'z'.repeat(25_000)}\nEND`);
    expect(persisted).not.toContain("Waiting for the person's approval");
    expect(persisted).not.toContain('appr-body-only');
    expect(persisted).not.toContain('Wait for the approval outcome');
    expect(persisted).not.toContain('Saved as');
    expect(persisted).not.toContain('Full result:');
    expect(result.details).toMatchObject({
      spill: 'saved',
      logPath: '/tmp/session/exec-body-only.log',
      approvals: [{ approvalId: 'appr-body-only', name: 'deploy.push' }],
    });
  });

  it('preserves approval ID, reason, and recovery hint outside the 16k body budget with 200 KiB console output', async () => {
    const registry = createCodemodeRegistry();
    registry.register(
      'test',
      namespace({
        name: 'deploy',
        declarations: 'declare const deploy: { push(target: string): Promise<string> };',
        bind: () => ({
          push: async () => 'pushed',
        }),
      }),
    );
    const { exec } = createCodemodeTools({
      registry,
      runOperation: async () => ({
        status: 'pending' as const,
        approvalId: 'appr-200k-99',
        reason: 'Needs sign-off before pushing to prod.',
        notes: [],
      }),
      isolate: () =>
        fakeIsolate({
          noisy: async (g) => {
            g.console.log(`HEAD-MARKER\n${'m'.repeat(205_000)}\nTAIL-MARKER`);
            await Promise.resolve(g.deploy.push('prod'));
          },
        }),
    });
    const result = await exec.execute('noisy', { code: 'noisy' }, undefined, undefined, execution);
    const first = result.content[0] as { type: 'text'; text: string };
    expect(first.text.length).toBeLessThanOrEqual(16_384);
    const fullText = textOf(result);
    expect(fullText).toContain("Waiting for the person's approval: deploy.push (approval appr-200k-99)");
    expect(fullText).toContain('Needs sign-off before pushing to prod.');
    expect(fullText).toContain('Wait for the approval outcome. Check earlier effects before continuing.');
    expect(result.details).toMatchObject({
      approvals: [{ approvalId: 'appr-200k-99', name: 'deploy.push' }],
      recovery: { status: 'pending_approval', started: true },
      bodyUnits: first.text.length,
    });
  });

  it('writes no disk file and sets details.spill to unavailable on subagent or read-only fork runs', async () => {
    const saveLog = vi.fn(async () => '/tmp/session/should-not-write.log');
    const { exec } = createCodemodeTools({
      registry: createCodemodeRegistry(),
      scripts: {
        list: async () => [],
        save: async () => ({ specifier: 'session:exec-3', path: '/tmp/session/exec-3.ts' }),
        resolve: async () => {
          throw new Error('unused');
        },
        saveLog,
      },
      isolate: () => fakeIsolate({ big: () => 'k'.repeat(30_000) }),
      restrictedIsolate: () => fakeIsolate({ big: () => 'k'.repeat(30_000) }, false),
    });
    const subagent = await exec.execute('sub', { code: 'big' }, undefined, undefined, {
      ...execution,
      caller: 'child' as const,
      restrictedTools: ['read'],
      childAllows: () => true,
    });
    expect(saveLog).not.toHaveBeenCalled();
    expect(subagent.details).toMatchObject({ spill: 'unavailable' });
    expect(subagent.details).not.toHaveProperty('logPath');
    expect(textOf(subagent)).toContain('Full output not saved (subagent / read-only fork / host without log storage).');

    const fork = await exec.execute('fork', { code: 'big' }, undefined, undefined, {
      ...execution,
      caller: 'child',
      restrictedTools: ['read'],
      forkReadonly: true,
    } as unknown as PoHeadlessExecutionContext);
    expect(saveLog).not.toHaveBeenCalled();
    expect(fork.details).toMatchObject({ spill: 'unavailable' });
    expect(fork.details).not.toHaveProperty('logPath');
    expect(textOf(fork)).toContain('Full output not saved (subagent / read-only fork / host without log storage).');
  });

  it('leaves small results unchanged with details.spill === "none" and no saveLog call', async () => {
    const saveLog = vi.fn(async () => '/tmp/session/unused.log');
    const { exec } = createCodemodeTools({
      registry: createCodemodeRegistry(),
      scripts: {
        list: async () => [],
        save: async () => ({ specifier: 'session:exec-4', path: '/tmp/session/exec-4.ts' }),
        resolve: async () => {
          throw new Error('unused');
        },
        saveLog,
      },
      isolate: () => fakeIsolate({ small: () => 'short ok result' }),
    });
    const result = await exec.execute('small', { code: 'small' }, undefined, undefined, execution);
    expect(result.isError).toBeUndefined();
    expect(saveLog).not.toHaveBeenCalled();
    expect((result.content[0] as { type: 'text'; text: string }).text).toBe('short ok result');
    expect(result.details).toMatchObject({
      bodyUnits: 'short ok result'.length,
      originalBodyUnits: 'short ok result'.length,
      spill: 'none',
    });
    expect(result.details).not.toHaveProperty('logPath');
  });
});
