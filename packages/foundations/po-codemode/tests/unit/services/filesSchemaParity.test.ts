import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoHeadlessHostService, PoHeadlessTool, PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

import { createCodemodeRegistry } from '../../../src/services/codemodeRegistry';
import { createFilesNamespace } from '../../../src/services/filesNamespace';

function makeTool(name: string, parameters: PoHeadlessTool['parameters']): PoHeadlessTool {
  return {
    name,
    label: name,
    description: `Test ${name} tool`,
    parameters,
    execute: vi.fn(async () => ({
      content: [{ type: 'text', text: `ok:${name}` }],
      details: {},
    })) as unknown as PoHeadlessTool['execute'],
  };
}

/** Matches serverFileTools.ts (Node) parameter schemas. */
function createNodeLikeTools(): PoHeadlessTool[] {
  return [
    makeTool(
      'find',
      Type.Object({
        pattern: Type.String(),
        path: Type.Optional(Type.String()),
        limit: Type.Optional(Type.Number()),
      }),
    ),
    makeTool(
      'ls',
      Type.Object({
        path: Type.Optional(Type.String()),
        limit: Type.Optional(Type.Number()),
      }),
    ),
    makeTool(
      'read',
      Type.Object({
        path: Type.String(),
        offset: Type.Optional(Type.Number()),
        limit: Type.Optional(Type.Number()),
      }),
    ),
    makeTool(
      'write',
      Type.Object({
        path: Type.String(),
        content: Type.String(),
      }),
    ),
    makeTool(
      'grep',
      Type.Object({
        pattern: Type.String(),
        path: Type.Optional(Type.String()),
        glob: Type.Optional(Type.String()),
        ignoreCase: Type.Optional(Type.Boolean()),
        literal: Type.Optional(Type.Boolean()),
        context: Type.Optional(Type.Number()),
        limit: Type.Optional(Type.Number()),
      }),
    ),
    makeTool(
      'edit',
      Type.Object({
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
    ),
  ];
}

/** Matches edgeFileTools.ts (Cloudflare edge) parameter schemas. */
function createEdgeLikeTools(): PoHeadlessTool[] {
  return [
    makeTool(
      'find',
      Type.Object({
        pattern: Type.String(),
        path: Type.Optional(Type.String()),
        limit: Type.Optional(Type.Number()),
      }),
    ),
    makeTool(
      'ls',
      Type.Object({
        path: Type.Optional(Type.String()),
        limit: Type.Optional(Type.Number()),
      }),
    ),
    makeTool(
      'write',
      Type.Object({
        path: Type.String(),
        content: Type.String(),
      }),
    ),
  ];
}

function buildFilesFixture(tools: PoHeadlessTool[], note = vi.fn()) {
  const registry = createCodemodeRegistry();
  const sessionId = 'sess-1';
  const files = createFilesNamespace(
    registry,
    {
      context: { sessionId },
      isSourceActive: () => true,
      allowsToolCapability: () => true,
      subscribeSelection: () => () => {},
      registerResource: () => ({ dispose() {} }),
      registerToolRestriction: () => ({ dispose() {} }),
      dispatchHook: vi.fn(async () => undefined),
    } as unknown as PoHeadlessHostService,
    [],
  );
  for (const tool of tools) {
    files.register('pkg', tool);
  }
  files.isolate(true);
  const namespace = registry.list()[0]!;
  const run = { sessionId, signal: new AbortController().signal, onDispose() {}, note };
  return { namespace, run, note };
}

describe('filesSchemaParity: TS 7 contract guards and Node/Edge TypeBox schema parity', () => {
  it('passes TS 7 contract guard for full Node-like toolset and enforces canonical required pattern on find', () => {
    const { namespace, run } = buildFilesFixture(createNodeLikeTools());

    assertCodemodeContract({
      namespace,
      run,
      examples: `
        async function verify() {
          await files.find({ pattern: '*.ts', path: 'src', limit: 10 });
          await files.ls({ path: 'src', limit: 20 });
          await files.read({ path: 'src/a.ts', offset: 1, limit: 50 });
          await files.write({ path: 'src/a.ts', content: 'hello' });
          await files.grep({ pattern: 'foo', path: 'src', glob: '*.ts', ignoreCase: true, literal: false, context: 1, limit: 5 });
          await files.edit({ path: 'src/a.ts', hash: 'h1', edits: [{ from: '1#aaa', to: '2#bbb', content: 'x' }] });
        }
      `,
      fixtures: [
        {
          member: 'find',
          result: { content: [{ type: 'text', text: 'a.ts' }], details: { resultLimitReached: 100 } },
        },
        {
          member: 'read',
          result: { content: [{ type: 'text', text: '1#aaa|hi' }], details: {} },
        },
      ],
    });

    // Negative check: omitting required pattern on files.find must fail TS 7 compile-time check
    expect(() =>
      assertCodemodeContract({
        namespace,
        run,
        examples: `async function bad() { await files.find({ path: 'src' }); }`,
      }),
    ).toThrow(/TS2345|pattern/u);
  });

  it('passes TS 7 contract guard for Edge-like toolset and hides unavailable members', () => {
    const { namespace, run } = buildFilesFixture(createEdgeLikeTools());

    assertCodemodeContract({
      namespace,
      run,
      examples: `
        async function verifyEdge() {
          await files.find({ pattern: '**/*.ts', path: 'src' });
          await files.ls({ path: 'src' });
          await files.write({ path: 'out.txt', content: 'data' });
        }
      `,
    });

    expect(namespace.declarations).not.toContain('edit(');
    expect(namespace.declarations).not.toContain('grep(');
    const bound = namespace.bind(run) as Record<string, unknown>;
    expect('edit' in bound).toBe(false);
    expect('grep' in bound).toBe(false);
  });

  it('catches declaration drift, return-shape drift, and binding drift with negative fixtures', () => {
    const { namespace, run } = buildFilesFixture(createEdgeLikeTools());

    // Missing binding drift
    expect(() =>
      assertCodemodeContract({
        namespace: {
          ...namespace,
          bind: () => ({ find: async () => ({}) }),
        },
        run,
      }),
    ).toThrow(/missing bindings|missing|mismatch|bind/iu);

    // Return-shape drift
    expect(() =>
      assertCodemodeContract({
        namespace,
        run,
        fixtures: [
          {
            member: 'find',
            result: { content: 'not-an-array' },
          },
        ],
      }),
    ).toThrow(/TS2322/u);
  });

  it('recovers files.find({ path }) at runtime on both Node and Edge schemas with a warning', async () => {
    for (const tools of [createNodeLikeTools(), createEdgeLikeTools()]) {
      const note = vi.fn();
      const { namespace, run } = buildFilesFixture(tools, note);
      const bound = namespace.bind(run) as { find: (arg: Record<string, unknown>) => Promise<PoHeadlessToolResult> };
      const res = await bound.find({ path: 'src' });
      expect(res.content[0]).toEqual({ type: 'text', text: 'ok:find' });
      expect(tools[0]!.execute).toHaveBeenCalledWith(
        expect.any(String),
        { pattern: '**/*', path: 'src' },
        expect.anything(),
        undefined,
        expect.anything(),
      );
      expect(note).toHaveBeenCalledTimes(1);
      expect(note.mock.calls[0]?.[0]).toContain('files.find');
      expect(note.mock.calls[0]?.[0]).toContain('pattern');
    }
  });
});
