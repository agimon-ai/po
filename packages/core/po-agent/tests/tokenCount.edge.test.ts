import { readFile } from 'node:fs/promises';

import { describe, expect, it, vi } from 'vitest';

import { loadTokenCounter, TOKEN_ESTIMATOR } from '../src/services/tokenCount/index.edge';
import { estimateTokens } from '../src/services/tokenEstimate';

vi.mock('gpt-tokenizer', () => {
  throw new Error('The edge counter must never import the tokenizer.');
});

describe('edge token counter', () => {
  it('returns vocabulary-free estimates with the runtime label', async () => {
    expect(TOKEN_ESTIMATOR).toBe('estimate');
    const counter = await loadTokenCounter();
    expect(counter).toBe(estimateTokens);
    for (const text of ['', 'hello world', '这是中文日志', 'a1b2c3d4']) {
      expect(counter(text)).toBe(estimateTokens(text));
    }
  });

  it('does not reference the tokenizer in its edge implementation', async () => {
    const source = await readFile(new URL('../src/services/tokenCount/index.edge.ts', import.meta.url), 'utf8');
    expect(source).not.toContain('gpt-tokenizer');
  });
});
