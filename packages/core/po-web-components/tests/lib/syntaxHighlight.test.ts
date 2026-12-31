import { LanguageSupport } from '@codemirror/language';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadGrammar } from '../../src/lib/editorLanguage';
import { detectGrammar, highlightToLines, type SyntaxSpan, syntaxStyleOf } from '../../src/lib/syntaxHighlight';

/** The text of a highlighted line, so a case can assert the split without the styles. */
function textOf(spans: readonly SyntaxSpan[]): string {
  return spans.map((span) => span.text).join('');
}

function tokensOf(spans: readonly SyntaxSpan[]): string[] {
  return spans.filter((span) => span.token !== undefined).map((span) => `${String(span.token)}:${span.text}`);
}

describe('detectGrammar', () => {
  it('prefers the path, because a name is evidence and a body is a guess', () => {
    expect(detectGrammar({ path: 'src/a.ts', text: '{"a":1}' })).toBe('typescript');
    expect(detectGrammar({ path: 'Dockerfile' })).toBe('dockerfile');
  });

  it('sniffs a shebang when the path settles nothing', () => {
    expect(detectGrammar({ text: '#!/usr/bin/env bash\necho hi\n' })).toBe('shell');
    expect(detectGrammar({ text: '#!/usr/bin/python3\nprint(1)\n' })).toBe('python');
    expect(detectGrammar({ text: '#!/usr/bin/env node\nconsole.log(1)\n' })).toBe('javascript');
    // A shebang naming something with no grammar here is still a script.
    expect(detectGrammar({ text: '#!/usr/bin/env perl\nprint 1;\n' })).toBe('shell');
  });

  it('sniffs a JSON document by its shape', () => {
    expect(detectGrammar({ text: '{\n  "a": 1\n}\n' })).toBe('json');
    expect(detectGrammar({ text: '[1, 2, 3]' })).toBe('json');
  });

  it('leaves anything it cannot name plain rather than guessing wrong', () => {
    expect(detectGrammar({})).toBeUndefined();
    expect(detectGrammar({ text: '' })).toBeUndefined();
    expect(detectGrammar({ path: 'notes.unknownext', text: 'plain prose' })).toBeUndefined();
    expect(detectGrammar({ text: 'Tests 11 passed (11)' })).toBeUndefined();
  });
});

describe('highlightToLines', () => {
  afterEach(() => vi.restoreAllMocks());

  it('shares concurrent parses and reuses completed results by exact grammar and text', async () => {
    const source = 'const sharedCacheValue = `first\nsecond`;';
    const [first, second] = await Promise.all([
      highlightToLines(source, 'typescript'),
      highlightToLines(source, 'typescript'),
    ]);
    expect(first).toBeDefined();
    expect(second).toBe(first);
    expect(await highlightToLines(source, 'typescript')).toBe(first);
    expect(await highlightToLines(source, 'javascript')).not.toBe(first);
    expect(await highlightToLines(`${source}\n`, 'typescript')).not.toBe(first);
    expect(tokensOf(first?.[1] ?? []).join(' ')).toContain('string:second`');
  });

  it('skips parsing when all consumers cancel before grammar loading completes', async () => {
    const extension = await loadGrammar('typescript');
    expect(extension).toBeInstanceOf(LanguageSupport);
    if (!(extension instanceof LanguageSupport)) throw new Error('Expected TypeScript parser');
    const parse = vi.spyOn(extension.language.parser, 'parse');
    const source = 'const abandonedHighlight = 10;';
    const first = new AbortController();
    const second = new AbortController();
    const work = [
      highlightToLines(source, 'typescript', first.signal),
      highlightToLines(source, 'typescript', second.signal),
    ];
    first.abort();
    second.abort();
    expect(await Promise.all(work)).toEqual([undefined, undefined]);
    // Rejoining the same key starts fresh, rather than inheriting cancellation.
    expect(await highlightToLines(source, 'typescript')).toBeDefined();
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it('cancels one consumer without cancelling another reader of the same text', async () => {
    const source = 'const retainedHighlight = 20;';
    const controller = new AbortController();
    const cancelled = highlightToLines(source, 'typescript', controller.signal);
    const retained = highlightToLines(source, 'typescript');
    controller.abort();
    await expect(cancelled).resolves.toBeUndefined();
    const result = await retained;
    expect(result).toBeDefined();
    expect(await highlightToLines(source, 'typescript')).toBe(result);
    await expect(highlightToLines(source, 'typescript', controller.signal)).resolves.toBeUndefined();
  });

  it('does not retain failed work and permits retry', async () => {
    const extension = await loadGrammar('typescript');
    if (!(extension instanceof LanguageSupport)) throw new Error('Expected TypeScript parser');
    const parse = vi.spyOn(extension.language.parser, 'parse');
    parse.mockImplementationOnce(() => {
      throw new Error('parse failed');
    });
    await expect(highlightToLines('const retryHighlight = 30;', 'typescript')).rejects.toThrow('parse failed');
    expect(await highlightToLines('const retryHighlight = 30;', 'typescript')).toBeDefined();
    expect(parse).toHaveBeenCalledTimes(2);
  });

  it('evicts old results by retained bytes even with few entries', async () => {
    const source = `/* byte-cache-first ${'a'.repeat(190_000)} */`;
    const first = await highlightToLines(source, 'typescript');
    for (let index = 0; index < 6; index += 1) {
      await highlightToLines(`/* byte-cache-${index} ${'b'.repeat(190_000)} */`, 'typescript');
    }
    expect(first).toBeDefined();
    expect(await highlightToLines(source, 'typescript')).not.toBe(first);
  }, 30000);

  it('evicts least recently used tiny entries and refreshes hits', async () => {
    const source = '/* recently used cache sentinel */';
    const sentinel = await highlightToLines(source, 'typescript');
    const oldest = await highlightToLines('/* oldest cache sentinel */', 'typescript');
    for (let index = 0; index < 127; index += 1) {
      await highlightToLines(`/* tiny cache entry ${index} */`, 'typescript');
      expect(await highlightToLines(source, 'typescript')).toBe(sentinel);
    }
    expect(await highlightToLines('/* oldest cache sentinel */', 'typescript')).not.toBe(oldest);
  });

  it('splits a parsed file into lines of spans that rebuild the source', async () => {
    const source = 'const x = 1;\n// note\nexport { x };\n';
    const lines = await highlightToLines(source, 'typescript');
    expect(lines).toBeDefined();
    expect((lines ?? []).map(textOf).join('\n')).toBe(source);
  });

  it('names tokens from the editor palette', async () => {
    const lines = (await highlightToLines('const x = 1;\n// note\n', 'typescript')) ?? [];
    expect(tokensOf(lines[0] ?? [])).toContain('keyword:const');
    expect(tokensOf(lines[0] ?? [])).toContain('literal:1');
    expect(tokensOf(lines[1] ?? [])).toContain('comment:// note');
  });

  it('highlights a legacy stream grammar the same way', async () => {
    const lines = (await highlightToLines('# comment\necho "hi"\n', 'shell')) ?? [];
    expect(tokensOf(lines[0] ?? [])).toContain('comment:# comment');
    expect(tokensOf(lines[1] ?? []).join(' ')).toContain('string:"hi"');
  });

  it('returns nothing for empty text, so the caller keeps its plain render', async () => {
    await expect(highlightToLines('', 'json')).resolves.toBeUndefined();
  });

  it('returns nothing past the size cap rather than blocking the frame', async () => {
    await expect(highlightToLines('a'.repeat(200_001), 'json')).resolves.toBeUndefined();
  });
});

describe('syntaxStyleOf', () => {
  it('answers with the editor palette, and with nothing for an unstyled span', () => {
    expect(syntaxStyleOf('keyword')).toEqual({ color: 'var(--po-magenta)' });
    expect(syntaxStyleOf(undefined)).toBeUndefined();
  });
});
