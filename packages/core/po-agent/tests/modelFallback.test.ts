import { describe, expect, it, vi } from 'vitest';

import {
  resolveAvailableModelCandidate,
  resolveAvailableModelCandidates,
  buildModelCandidates,
  isRetryableModelFailure,
  classifyModelFailure,
  selectAvailableModel,
} from '../src/services/modelFallback';

describe('buildModelCandidates', () => {
  it('orders the primary first, trims, skips empty names and removes duplicates', () => {
    expect(buildModelCandidates(' a/one ', ['', 'b/two', 'a/one', ' b/two'])).toEqual(['a/one', 'b/two']);
    expect(buildModelCandidates(undefined, undefined)).toEqual([]);
  });

  it('normalizes each name and reports only fallbacks', () => {
    const onFallback = vi.fn();
    const normalize = (model: string) => (model === 'unknown' ? undefined : `p/${model}`);
    expect(buildModelCandidates('one', ['unknown', 'two', 'one'], { normalize, onFallback })).toEqual([
      'p/one',
      'p/two',
    ]);
    expect(onFallback.mock.calls).toEqual([['p/two']]);
  });
});

describe('selectAvailableModel', () => {
  it('keeps the primary when no catalog is supplied', () => {
    expect(selectAvailableModel('a/one', ['b/two'], undefined)).toBe('a/one');
  });

  it('returns the first candidate present in the catalog, matching its base identity', () => {
    const baseModel = (model: string) => model.replace(/:high$/, '');
    expect(selectAvailableModel('a/one', ['b/two:high', 'c/three'], ['b/two', 'c/three'], { baseModel })).toBe(
      'b/two:high',
    );
    expect(selectAvailableModel('a/one', ['b/two'], [])).toBeUndefined();
  });
});

describe('isRetryableModelFailure', () => {
  it('retries provider failures but not tool failures or empty errors', () => {
    expect(isRetryableModelFailure('429 Too Many Requests')).toBe(true);
    expect(isRetryableModelFailure('Authentication failed')).toBe(true);
    expect(isRetryableModelFailure('mcp.server/write failed (exit 1): fetch failed')).toBe(false);
    expect(isRetryableModelFailure('bash failed with exit code 2')).toBe(false);
    expect(isRetryableModelFailure('invalid JSON in reply')).toBe(false);
    expect(isRetryableModelFailure(undefined)).toBe(false);
  });
});

describe('authenticated model resolution', () => {
  const flash = { provider: 'google', id: 'flash' };
  const literal = { ...flash, id: 'flash-medium' };
  const other = { ...flash, provider: 'other' };
  it('tries a literal ID before opt-in hyphen thinking and never retries an ambiguous literal', () => {
    const candidate = { model: 'flash-medium', allowHyphenThinking: true };
    expect(resolveAvailableModelCandidate(candidate, [flash, literal])).toEqual({
      canonicalId: 'google/flash-medium',
      modelInfo: literal,
    });
    expect(resolveAvailableModelCandidate(candidate, [flash])).toEqual({
      canonicalId: 'google/flash',
      thinking: 'medium',
      modelInfo: flash,
    });
    expect(resolveAvailableModelCandidate({ model: candidate.model }, [flash])).toBeUndefined();
    expect(
      resolveAvailableModelCandidate(candidate, [flash, literal, { ...literal, provider: 'other' }]),
    ).toBeUndefined();
  });
  it('parses recognized colon suffixes only after literal matching', () => {
    expect(resolveAvailableModelCandidate({ model: 'flash:medium' }, [flash])?.thinking).toBe('medium');
    for (const id of ['flash:medium', 'flash:free']) {
      expect(resolveAvailableModelCandidate({ model: id }, [flash, { ...flash, id }])?.canonicalId).toBe(
        `google/${id}`,
      );
    }
    expect(resolveAvailableModelCandidate({ model: 'flash:free' }, [flash])).toBeUndefined();
  });
  it('uses a tool only to disambiguate providers, never as an auth or provider override', () => {
    const hinted = { model: 'flash', tool: 'other' };
    expect(resolveAvailableModelCandidate(hinted, [flash, other])?.modelInfo).toBe(other);
    expect(resolveAvailableModelCandidate(hinted, [flash])?.modelInfo).toBe(flash);
    expect(resolveAvailableModelCandidate({ ...hinted, tool: 'script' }, [flash, other])).toBeUndefined();
    expect(resolveAvailableModelCandidate({ ...hinted, model: 'google/flash' }, [other])).toBeUndefined();
    expect(resolveAvailableModelCandidate({ model: 'google/flash' }, [])).toBeUndefined();
  });
  it('normalizes dates and separators and keeps first metadata per canonical identity', () => {
    const claude = { provider: 'anthropic', id: 'claude-haiku-4-5' };
    const first = { model: 'Claude_Haiku_4.5-20251001', thinking: 'high', timeout: 180000 };
    expect(
      resolveAvailableModelCandidates([first, { model: 'anthropic/claude-haiku-4-5:low', timeout: 1000 }], [claude]),
    ).toEqual([{ canonicalId: 'anthropic/claude-haiku-4-5', thinking: 'high', modelInfo: claude, candidate: first }]);
  });
});

describe('classifyModelFailure', () => {
  it.each([
    ['429 Too Many Requests', 'rate_limit'],
    ['Rate limit reached for requests', 'rate_limit'],
    ['429 insufficient_quota: You exceeded your current quota', 'billing'],
    ['Your credit balance is too low to access the Anthropic API', 'billing'],
    ['402 Payment Required', 'billing'],
    ['billing hard limit reached', 'billing'],
    ['quota exceeded', 'billing'],
    ['Authentication failed', 'auth'],
    ['401 Unauthorized', 'auth'],
    ['invalid api key provided', 'auth'],
    ['403 Forbidden', 'auth'],
    ['model gpt-x not found', 'unavailable'],
    ['unknown model: foo', 'unavailable'],
    ['provider anthropic unavailable', 'unavailable'],
    ['503 Service Unavailable', 'transient'],
    ['Overloaded', 'transient'],
    ['model temporarily unavailable', 'transient'],
    ['fetch failed', 'transient'],
    ['request timed out', 'transient'],
    ['stream ended without finish_reason', 'transient'],
  ] as const)('classifies %j as %s', (text, kind) => {
    expect(classifyModelFailure(text)).toBe(kind);
  });

  it('returns undefined for tool failures, input errors and empty text', () => {
    expect(classifyModelFailure('mcp.server/write failed (exit 1): fetch failed')).toBeUndefined();
    expect(classifyModelFailure('bash failed with exit code 2')).toBeUndefined();
    expect(classifyModelFailure('invalid JSON in reply')).toBeUndefined();
    expect(classifyModelFailure('SUMMARY_INPUT_TOO_LARGE')).toBeUndefined();
    expect(classifyModelFailure('')).toBeUndefined();
    expect(classifyModelFailure(undefined)).toBeUndefined();
  });

  it('keeps isRetryableModelFailure equal to a known kind', () => {
    for (const text of ['429', 'credit balance', 'Authentication failed', 'unknown model', 'fetch failed', 'nope']) {
      expect(isRetryableModelFailure(text)).toBe(classifyModelFailure(text) !== undefined);
    }
  });
});
