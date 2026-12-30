import { describe, expect, it } from 'vitest';

import { loadTokenCounter, TOKEN_ESTIMATOR } from '../src/services/tokenCount';

describe('Node token counter', () => {
  it('caches the real tokenizer and retains its label', async () => {
    expect(TOKEN_ESTIMATOR).toBe('gpt-tokenizer');
    expect(loadTokenCounter()).toBe(loadTokenCounter());
    const counter = await loadTokenCounter();
    expect(counter('')).toBe(0);
    expect(counter('hello world')).toBe(2);
  });
});
