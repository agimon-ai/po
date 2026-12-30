import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoHeadlessExecutionContext, PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { FileError } from '@agimon-ai/po-core/platform';
import { Type } from 'typebox';
import { expect, it, vi } from 'vitest';

import { createCodemodeRegistry } from '../../../src/services/codemodeRegistry';
import { createFilesNamespace } from '../../../src/services/filesNamespace';

it.each(['start', 'end'])('rejects files.read %s before running the tool', async (key) => {
  const { namespace, run, execute } = fixture(['read']);
  const read = namespace.bind(run).read as (input: Record<string, unknown>) => Promise<unknown>;
  await expect(read({ path: 'x', [key]: 10 })).rejects.toMatchObject({
    code: 'member/invalid_args',
    ran: false,
    message: expect.stringMatching(/offset.*limit/),
  });
  expect(execute).not.toHaveBeenCalled();
});
it('reports lookup hints and denials without exposing raw errors or retrying', async () => {
  const { namespace, run, execute } = fixture(['read']);
  const read = namespace.bind(run).read as (input: { path: string }) => Promise<unknown>;
  const denied = new FileError({ code: 'permission_denied', message: 'sensitive' });
  const miss = Object.assign(new FileError({ code: 'not_found', message: 'missing' }), {
    lookupHint: ' Did you mean: "xx"?',
  });
  execute.mockRejectedValueOnce(miss).mockRejectedValueOnce(denied);
  await expect(read({ path: 'x' })).rejects.toBe(miss);
  await expect(read({ path: 'x' })).rejects.toBe(denied);
  expect(run.note.mock.calls).toEqual([
    ['files.read: path not found. Did you mean: "xx"?'],
    ['files.read: access denied.'],
  ]);
  expect(execute).toHaveBeenCalledTimes(2);
});

const SCHEMAS = {
  read: Type.Object({
    path: Type.String(),
    offset: Type.Optional(Type.Number()),
    limit: Type.Optional(Type.Number()),
  }),
  ls: Type.Object({
    path: Type.Optional(Type.String()),
    limit: Type.Optional(Type.Number()),
  }),
  find: Type.Object({
    pattern: Type.String(),
    path: Type.Optional(Type.String()),
    limit: Type.Optional(Type.Number()),
  }),
  grep: Type.Object({
    pattern: Type.String(),
    path: Type.Optional(Type.String()),
    glob: Type.Optional(Type.String()),
    ignoreCase: Type.Optional(Type.Boolean()),
    literal: Type.Optional(Type.Boolean()),
    context: Type.Optional(Type.Number()),
    limit: Type.Optional(Type.Number()),
  }),
  write: Type.Object({
    path: Type.String(),
    content: Type.String(),
  }),
  edit: Type.Object({
    path: Type.String(),
    hash: Type.String(),
    edits: Type.Array(
      Type.Object({
        from: Type.String(),
        to: Type.String(),
        content: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      }),
    ),
  }),
} as const;

function fixture(names: (keyof typeof SCHEMAS)[], onCommitted?: Parameters<typeof createFilesNamespace>[4]) {
  const registry = createCodemodeRegistry();
  const sessionId = 'session';
  const dispatchHook = vi.fn(async (event: string) => {
    if (event === 'tool_execution_end') throw new Error('host closed');
  });
  const files = createFilesNamespace(
    registry,
    {
      context: { sessionId },
      isSourceActive: () => true,
      allowsToolCapability: () => true,
      subscribeSelection: () => () => {},
      registerResource: () => ({ dispose() {} }),
      registerToolRestriction: () => ({ dispose() {} }),
      dispatchHook: onCommitted ? undefined : dispatchHook,
    } as unknown as PoHeadlessHostService,
    [],
    undefined,
    onCommitted,
  );
  const result = { content: [{ type: 'text' as const, text: 'committed' }] };
  const execute = vi.fn(
    async (
      _toolCallId: string,
      _parameters: unknown,
      _signal?: AbortSignal,
      _onUpdate?: unknown,
      _context?: PoHeadlessExecutionContext,
    ) => result,
  );
  for (const name of names) files.register('pkg', { name, description: name, parameters: SCHEMAS[name], execute });
  files.isolate(true);
  const run = { sessionId, signal: new AbortController().signal, onDispose() {}, note: vi.fn() };
  return { namespace: registry.list()[0]!, run, execute, dispatchHook, result };
}

it('checks full and read-only files discovery', () => {
  const reads: (keyof typeof SCHEMAS)[] = ['read', 'ls', 'find', 'grep'];
  assertCodemodeContract({
    ...fixture([...reads, 'write', 'edit']),
    examples: `const editResult = await files.edit({ path: 'x', hash: 'h', edits: [{ from: '1#abc', to: '1#abc' }] });
    const patch: string | undefined = editResult.details?.patch;`,
  });
  assertCodemodeContract({
    ...fixture(reads),
    examples: `const readResult = await files.read({ path: 'x', offset: 10, limit: 11 });
    const excerpt: string | undefined = readResult.content[0]?.text?.slice(0, 500);
    // @ts-expect-error the result is not a string
    readResult.slice(0, 500);
    const bytes: number | undefined = readResult.details?.truncation?.totalBytes;
    // @ts-expect-error not registered
    files.write({ path: 'x', content: '' });`,
  });
});

it('recovers files.find({ path }) with default pattern, files.ls(), trailing undefined, and extra read keys with deduplicated warnings', async () => {
  const { namespace, run, execute, result } = fixture(['find', 'ls', 'read']);
  const api = namespace.bind(run) as Record<string, (...args: unknown[]) => Promise<unknown>>;

  const [r1, r2] = await Promise.all([api.find({ path: 'src', limit: 25 }), api.find({ path: 'docs', limit: 10 })]);
  expect(r1).toEqual(result);
  expect(r2).toEqual(result);
  expect(execute).toHaveBeenNthCalledWith(
    1,
    expect.any(String),
    { pattern: '**/*', path: 'src', limit: 25 },
    run.signal,
    undefined,
    expect.anything(),
  );
  expect(execute).toHaveBeenNthCalledWith(
    2,
    expect.any(String),
    { pattern: '**/*', path: 'docs', limit: 10 },
    run.signal,
    undefined,
    expect.anything(),
  );

  await expect(api.ls()).resolves.toEqual(result);
  expect(execute).toHaveBeenNthCalledWith(3, expect.any(String), {}, run.signal, undefined, expect.anything());

  await expect(api.read({ path: 'x', maxDepth: 2 }, undefined)).resolves.toEqual(result);
  expect(execute).toHaveBeenNthCalledWith(
    4,
    expect.any(String),
    { path: 'x' },
    run.signal,
    undefined,
    expect.anything(),
  );

  const notes = vi.mocked(run.note).mock.calls.map(([msg]) => String(msg));
  // Two files.find({ path }) calls produce only one deduplicated warning.
  expect(notes.filter((n) => n.includes('files.find requires "pattern"'))).toHaveLength(1);
  expect(notes.some((n) => n.includes('files.find({ pattern: string; path?: string; limit?: number })'))).toBe(true);
  expect(notes.some((n) => n.includes('files.ls called without an options object'))).toBe(true);
  expect(notes.some((n) => n.includes('ignored unrecognized field (maxDepth)'))).toBe(true);
  expect(notes.some((n) => n.includes('trailing undefined'))).toBe(true);
});

it('preflights one edit but never guesses missing anchors or silently deletes for a typo', () => {
  const parse = fixture(['edit', 'read']).namespace.safeParseArgs!;
  const edit = { from: '1#abc', to: '1#abc', content: 'x' };
  const call = (edits: unknown) => parse('edit', [{ path: 'a', hash: 'h', edits }]);
  expect(call(edit)).toMatchObject({ success: true, args: [{ edits: [edit] }], warnings: [expect.any(String)] });
  expect(call({ ...edit, replacement: 'x' })).toMatchObject({ success: false });
  expect(call({ from: '1#abc' })).toMatchObject({ success: false });
  expect(parse('read', ['a'])).toMatchObject({ success: true, args: [{ path: 'a' }] });
  expect(parse('read', [{ path: 'a', start: 1 }])).toMatchObject({
    success: false,
    hint: expect.stringContaining('offset'),
  });
});

it('emits zero warnings on valid files calls', async () => {
  const { namespace, run } = fixture(['find', 'ls', 'read']);
  const api = namespace.bind(run) as Record<string, (...args: unknown[]) => Promise<unknown>>;
  await api.find({ pattern: '*.ts', path: 'src' });
  await api.ls({ path: 'src' });
  await api.read({ path: 'src/index.ts', offset: 1, limit: 20 });
  expect(run.note).not.toHaveBeenCalled();
});

it('rejects unknown fields and extra positional arguments on mutating tools before hooks or execution', async () => {
  const { namespace, run, execute, dispatchHook } = fixture(['write', 'edit']);
  const api = namespace.bind(run) as Record<string, (...args: unknown[]) => Promise<unknown>>;

  await expect(api.write({ path: 'x', content: 'hi', mode: 0o600 })).rejects.toMatchObject({
    code: 'member/invalid_args',
    ran: false,
    message: expect.stringContaining('unsupported field (mode)'),
  });
  await expect(api.write({ path: 'x', content: 'hi' }, undefined)).rejects.toMatchObject({
    code: 'member/invalid_args',
    ran: false,
  });
  await expect(
    api.edit({ path: 'x', hash: 'h', edits: [{ from: '1#a', to: '1#a' }], dryRun: true }),
  ).rejects.toMatchObject({
    code: 'member/invalid_args',
    ran: false,
    message: expect.stringContaining('unsupported field (dryRun)'),
  });

  expect(dispatchHook).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
  expect(run.note).not.toHaveBeenCalled();
});

it.each(['write', 'edit'] as const)('keeps a committed %s result when completion dispatch rejects', async (name) => {
  const { namespace, run, execute, result } = fixture([name]);
  const mutate = namespace.bind(run)[name] as (input: Record<string, unknown>) => Promise<unknown>;
  const validInput =
    name === 'write'
      ? { path: 'x', content: 'hello' }
      : { path: 'x', hash: 'h', edits: [{ from: '1#abc', to: '1#abc' }] };
  await expect(mutate(validInput)).resolves.toEqual(result);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(run.note).toHaveBeenCalledWith(
    `Could not deliver the files.${name} completion event. Check file history before retrying.`,
  );
});

it('awaits fallback reporting only for changed files', async () => {
  const reported = vi.fn();
  const { namespace, run, result } = fixture(['write'], async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    reported();
  });
  const write = namespace.bind(run).write as (args: { path: string; content: string }) => Promise<unknown>;
  await write({ path: 'x', content: 'x' });
  expect(reported).toHaveBeenCalledTimes(1);
  result.content[0]!.text = 'No changes needed in x.';
  await write({ path: 'x', content: 'x' });
  expect(reported).toHaveBeenCalledTimes(1);
});

it('stamps invocation.surface = codemode on main and child paths, leaving direct calls unstamped', async () => {
  const { namespace, run, execute } = fixture(['read']);
  const mainRead = namespace.bind(run).read as (args: { path: string }) => Promise<unknown>;
  await mainRead({ path: 'x' });
  const mainContext = execute.mock.calls[0]?.[4] as PoHeadlessExecutionContext | undefined;
  expect(mainContext?.invocation).toEqual({ surface: 'codemode' });

  const childRead = namespace.bind({
    ...run,
    caller: 'child',
    child: { cwd: '/child', environment: { FOO: 'bar' } },
  }).read as (args: { path: string }) => Promise<unknown>;
  await childRead({ path: 'x' });
  const childContext = execute.mock.calls[1]?.[4] as PoHeadlessExecutionContext | undefined;
  expect(childContext?.invocation).toEqual({ surface: 'codemode' });
  expect(childContext?.caller).toBe('child');
  expect(childContext?.cwd).toBe('/child');

  // Direct tool execution without codemodeToolContext leaves invocation absent.
  const directContext = { sessionId: 'session' } as PoHeadlessExecutionContext;
  await execute('direct-1', { path: 'x' }, run.signal, undefined, directContext);
  const recordedDirectContext = execute.mock.calls[2]?.[4] as PoHeadlessExecutionContext | undefined;
  expect(recordedDirectContext?.invocation).toBeUndefined();
});

it.each([
  ['validation', 'stale_hash', 'files.read'],
  ['validation', 'stale_anchor', 'files.read'],
  ['validation', 'invalid_anchor', 'line#tag'],
  ['not_found', 'ENOENT', 'files.ls'],
  ['permission', 'EACCES', 'Permission denied'],
  ['unknown', 'SECRET_REASON', 'Check the path'],
])('preserves safe %s metadata for %s without replay', async (kind, reason, hint) => {
  const { namespace, run, execute, result } = fixture(['edit']);
  Object.assign(result, {
    isError: true,
    details: { failure: { kind, reason, token: 'SECRET' } },
    content: [{ type: 'text', text: 'SECRET' }],
  });
  const record = vi.fn();
  const edit = namespace.bind({ ...run, record }).edit as (input: unknown) => Promise<unknown>;
  const error = await edit({ path: 'x', hash: 'h', edits: [{ from: '1#abc', to: '1#abc' }] }).catch((e: unknown) => e);
  const safeReason = kind === 'unknown' ? 'file_error' : reason;
  expect(error).toMatchObject({
    code: 'files/' + safeReason,
    failure: { kind, reason: safeReason },
    message: expect.stringContaining(hint),
  });
  expect(JSON.stringify([error, String(error), record.mock.calls])).not.toContain('SECRET');
  expect(execute).toHaveBeenCalledTimes(1);
});
