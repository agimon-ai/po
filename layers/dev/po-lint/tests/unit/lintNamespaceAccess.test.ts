import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { describe, expect, it } from 'vitest';

import { createLintNamespace } from '../../src/services/lintNamespace';

describe('namespace access declaration', () => {
  it('warns on single paths but refuses conflicting file selectors', () => {
    const parse = createLintNamespace('s', {} as never, new AbortController().signal).safeParseArgs!;
    expect(parse('check', ['a.ts'])).toMatchObject({
      success: true,
      args: [{ files: ['a.ts'] }],
      warnings: [expect.any(String)],
    });
    expect(parse('check', [{ file: 'a.ts', files: ['b.ts'] }])).toMatchObject({ success: false });
    expect(parse('check', [{ files: ['a.ts'], mode: 'wrong' }])).toMatchObject({
      success: false,
      hint: expect.stringContaining('preflight'),
    });
  });

  it('declares its caller contract', () => {
    const namespace = createLintNamespace('s', {} as never, new AbortController().signal);
    assertCodemodeContract({
      namespace,
      exceptions: [
        {
          member: 'check',
          fieldPath: '$.appliedRules[].options.*',
          reason: 'Rule plugins define their own option values.',
        },
        {
          member: 'reviewPending',
          fieldPath: '$[].appliedRules[].options.*',
          reason: 'Pending reviews include plugin-defined rule options.',
        },
      ],
      run: { sessionId: 's', signal: new AbortController().signal, onDispose: () => undefined },
    });
    expect(namespace.portable).toBe(true);
    expect(namespace.access).toMatchObject({
      caller: 'main',
      childScope: 'honors-run-child',
      effect: 'read',
      members: {
        check: { caller: 'any', effect: 'read' },
        patterns: { caller: 'any', effect: 'read' },
        reviewPending: { effect: 'session' },
        reload: { caller: 'main', effect: 'write' },
      },
    });
  });

  it('resolves subagent-relative files against the child checkout', async () => {
    const seen: string[][] = [];
    const runtime = {
      check: async (input: { files: string[] }) => {
        seen.push(input.files);
        return [];
      },
      patterns: async (input: { files: string[] }) => {
        seen.push(input.files);
        return [];
      },
    };
    const namespace = createLintNamespace('s', runtime as never, new AbortController().signal);
    const members = namespace.bind({
      sessionId: 's',
      caller: 'child',
      child: { cwd: '/work/child' },
      signal: new AbortController().signal,
      onDispose: () => undefined,
    } as never) as Record<string, (input: unknown) => Promise<unknown>>;
    await members.check?.({ files: ['src/a.ts', '/abs/b.ts'] });
    await members.patterns?.({ files: ['src/c.ts'] });
    expect(seen).toEqual([['/work/child/src/a.ts', '/abs/b.ts'], ['/work/child/src/c.ts']]);
  });

  it('defaults a subagent check to preflight with a note, and keeps an explicit mode', async () => {
    const modes: (string | undefined)[] = [];
    const notes: string[] = [];
    const runtime = {
      check: async (input: { mode?: string }) => {
        modes.push(input.mode);
        return [];
      },
    };
    const namespace = createLintNamespace('s', runtime as never, new AbortController().signal);
    const bind = (caller: 'main' | 'child') =>
      namespace.bind({
        sessionId: 's',
        caller,
        signal: new AbortController().signal,
        onDispose: () => undefined,
        note: (message: string) => notes.push(message),
      } as never) as Record<string, (input: unknown) => Promise<unknown>>;
    await bind('child').check?.({ files: ['a.ts'] });
    await bind('child').check?.({ files: ['a.ts'], mode: 'full' });
    await bind('main').check?.({ files: ['a.ts'] });
    expect(modes).toEqual(['preflight', 'full', undefined]);
    expect(notes).toEqual([expect.stringMatching(/mode 'preflight'.*mode: 'full'/)]);
  });

  it('normalizes trivial input slips with notes and codes real ones as invalid_args', async () => {
    const seen: unknown[] = [];
    const notes: string[] = [];
    const runtime = {
      check: async (input: unknown) => {
        seen.push(input);
        return [];
      },
      patterns: async (input: unknown) => {
        seen.push(input);
        return [];
      },
    };
    const namespace = createLintNamespace('s', runtime as never, new AbortController().signal);
    const members = namespace.bind({
      sessionId: 's',
      caller: 'main',
      signal: new AbortController().signal,
      onDispose: () => undefined,
      note: (message: string) => notes.push(message),
    } as never) as Record<string, (input: unknown) => Promise<unknown>>;
    await members.check?.({ file: 'a.ts', mode: 'rules', verbose: true });
    await members.check?.({ files: 'b.ts' });
    await members.patterns?.({ files: ['c.ts'], mode: 'rules' });
    expect(seen).toEqual([{ files: ['a.ts'], mode: 'rules' }, { files: ['b.ts'] }, { files: ['c.ts'] }]);
    expect(notes).toEqual([
      "lint.check read 'file' as 'files'.",
      'lint.check ignored unknown keys: verbose.',
      "lint.check wrapped the single 'files' string in an array.",
      'lint.patterns ignored unknown keys: mode.',
    ]);
    for (const input of [{}, { files: [] }, { files: ['a.ts'], mode: 'quick' }, 42]) {
      await expect(members.check?.(input)).rejects.toMatchObject({ code: 'member/invalid_args', ran: false });
    }
    expect(seen).toHaveLength(3);
  });
});
