import { describe, expect, it } from 'vitest';

import { profileSelectionArgs } from '../../src/builders/server/sessionArguments';

describe('profileSelectionArgs', () => {
  it('fills unpinned axes from the profile', () => {
    expect(profileSelectionArgs([], {}, { preset: 'research', domains: ['docs', 'web'] })).toEqual({
      args: ['--preset', 'research', '--domains', 'docs,web'],
      applied: ['preset', 'domains'],
    });
  });

  it('keeps an empty profile domain list as a real choice', () => {
    expect(profileSelectionArgs([], {}, { domains: [] })).toEqual({
      args: ['--no-domains'],
      applied: ['domains'],
    });
  });

  it('lets request flags pin each axis separately', () => {
    expect(profileSelectionArgs(['--preset=dev'], {}, { preset: 'research', domains: ['docs'] })).toEqual({
      args: ['--domains', 'docs'],
      applied: ['domains'],
    });
    expect(profileSelectionArgs(['--no-domains'], {}, { preset: 'research', domains: ['docs'] })).toEqual({
      args: ['--preset', 'research'],
      applied: ['preset'],
    });
  });

  it('lets inherited environment pin an axis, even an empty one', () => {
    expect(
      profileSelectionArgs([], { PO_PRESET: 'dev', PO_DOMAINS: '' }, { preset: 'research', domains: ['docs'] }),
    ).toEqual({ args: [], applied: [] });
  });

  it('adds nothing without a profile or without declared settings', () => {
    expect(profileSelectionArgs([], {}, undefined)).toEqual({ args: [], applied: [] });
    expect(profileSelectionArgs([], {}, {})).toEqual({ args: [], applied: [] });
  });

  it('applies the profile model and thinking level to a launch that names neither', () => {
    expect(profileSelectionArgs([], {}, { model: 'openai/gpt-test', thinking: 'high' })).toEqual({
      args: ['--model', 'openai/gpt-test', '--thinking', 'high'],
      applied: ['model', 'thinking'],
    });
    expect(profileSelectionArgs(['--effort', 'low'], {}, { model: 'openai/gpt-test', thinking: 'high' })).toEqual({
      args: ['--model', 'openai/gpt-test'],
      applied: ['model'],
    });
  });

  it('leaves an explicit model with its own thinking level', () => {
    for (const named of [['--model=anthropic/other'], ['--provider', 'anthropic']])
      expect(profileSelectionArgs(named, {}, { model: 'openai/gpt-test', thinking: 'high' })).toEqual({
        args: [],
        applied: [],
      });
  });
});
