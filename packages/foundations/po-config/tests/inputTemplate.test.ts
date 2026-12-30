import { describe, expect, it, vi } from 'vitest';

import { hasInputTemplate, parseInputTemplate, renderInputTemplate } from '../src/services/inputTemplate';
import type { InputTemplateOptions } from '../src/services/inputTemplate/type';

function options(overrides: Partial<InputTemplateOptions> = {}): InputTemplateOptions {
  return {
    signal: new AbortController().signal,
    readEnv: (name) => (name === 'EMPTY' ? '' : name === 'USER' ? 'Ada' : undefined),
    resolveSecret: vi.fn(async () => 'p@ss{{ env.USER }}${secret.A}'),
    onResolved: vi.fn(),
    ...overrides,
  };
}

describe('restricted Liquid input templates', () => {
  it('renders both delimiters, aliases, empty env and Unicode without recursive expansion', async () => {
    const host = options();
    const value = await renderInputTemplate(
      parseInputTemplate('你好 {{ env.USER }}${env.EMPTY}:{{ secrets.PASS }}-{{ secret.PASS }}'),
      host,
    );
    expect(value).toBe('你好 Ada:p@ss{{ env.USER }}${secret.A}-p@ss{{ env.USER }}${secret.A}');
    expect(host.resolveSecret).toHaveBeenCalledTimes(1);
    expect(host.onResolved).toHaveBeenCalledTimes(1);
  });

  it('preserves whitespace-tolerant legacy browser references', async () => {
    expect(await renderInputTemplate(parseInputTemplate('${ env.USER }/${env.EMPTY }'), options())).toBe('Ada/');
  });

  it.each([
    '{{ secrets.PASS | upcase }}',
    '{{ env["USER"] }}',
    '{{ env.constructor }}',
    '{{ secrets.__proto__ }}',
    '{{ secrets.prototype }}',
    '{{ unknown.VALUE }}',
    '{% include "file" %}',
    '{{ secrets.PASS',
    '${secret.A',
    '{{ secrets.A.B }}',
    '{{ secrets.A }}{% assign x = 1 %}',
    '{{ secrets.A }}${env.BAD | x}',
    '${secret.A}'.repeat(17),
    'é'.repeat(32769) + '{{ env.USER }}',
  ])('rejects unsupported syntax before resolution: %s', (text) => {
    const host = options();
    expect(() => parseInputTemplate(text)).toThrow('Unsupported input template');
    expect(host.resolveSecret).not.toHaveBeenCalled();
  });

  it('detects every template opening and ignores ordinary braces', () => {
    for (const text of ['{{ env.USER }}', '{{ broken', '{% raw %}', '${env.USER}'])
      expect(hasInputTemplate(text)).toBe(true);
    expect(hasInputTemplate('hello {world}')).toBe(false);
  });

  it.each([undefined, '', 12])('refuses missing, empty or nonstring secrets without leaking errors', async (value) => {
    const host = options({ resolveSecret: async () => value as string });
    await expect(renderInputTemplate(parseInputTemplate('{{ secrets.PASS }}'), host)).rejects.toThrow(
      'Input template resolution failed',
    );
  });

  it('hides resolver errors and refuses undeclared env', async () => {
    await expect(
      renderInputTemplate(
        parseInputTemplate('{{ secrets.PASS }}'),
        options({
          resolveSecret: async () => {
            throw new Error('CANARY');
          },
        }),
      ),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof Error && error.message === 'Input template resolution failed' && !('cause' in error),
    );
    await expect(renderInputTemplate(parseInputTemplate('{{ env.MISSING }}'), options())).rejects.toThrow(
      'Input template resolution failed',
    );
  });

  it('validates caller-constructed parts before resolving and caps expanded bytes', async () => {
    const host = options();
    await expect(
      renderInputTemplate(
        [
          { kind: 'secret', name: 'PASS' },
          { kind: 'env', name: 'constructor' },
        ],
        host,
      ),
    ).rejects.toThrow();
    expect(host.resolveSecret).not.toHaveBeenCalled();
    await expect(
      renderInputTemplate(
        parseInputTemplate('{{ secrets.PASS }}'),
        options({ resolveSecret: async () => 'é'.repeat(32769) }),
      ),
    ).rejects.toThrow();
  });

  it('cancels a resolver that ignores its signal and never emits a late value', async () => {
    const controller = new AbortController();
    let finish!: (value: string) => void;
    const host = options({
      signal: controller.signal,
      resolveSecret: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    const rendering = renderInputTemplate(parseInputTemplate('{{ secrets.PASS }}'), host);
    await Promise.resolve();
    controller.abort(new Error('PRIVATE'));
    await expect(rendering).rejects.toThrow('Input template resolution failed');
    finish('late-canary');
    expect(host.onResolved).not.toHaveBeenCalled();
  });
});
