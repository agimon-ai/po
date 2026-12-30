import { describe, expect, it } from 'vitest';

import { configScopeOf, mergePoConfigs, parsePoConfig } from '../src/services/configPolicy';

describe('models and providers config', () => {
  it('reads models.default, models.thinking and models.pinned', () => {
    const host = parsePoConfig(
      'models:\n  default: anthropic/claude-sonnet-4-5\n  thinking: medium\n  pinned: "anthropic/claude-sonnet-4-5, openai-codex/gpt-5.1"\n',
      'g.yaml',
    );
    expect(host.models).toEqual({
      default: 'anthropic/claude-sonnet-4-5',
      thinking: 'medium',
      pinned: ['anthropic/claude-sonnet-4-5', 'openai-codex/gpt-5.1'],
    });
    expect(() => parsePoConfig('models:\n  default: sonnet\n', 'g.yaml')).toThrow(/models\.default/);
    expect(() => parsePoConfig('models:\n  pinned: [sonnet]\n', 'g.yaml')).toThrow(/models\.pinned/);
    expect(() => parsePoConfig('models:\n  thinking: loud\n', 'g.yaml')).toThrow(/models\.thinking/);
    expect(() => parsePoConfig('models:\n  enabled: []\n', 'g.yaml')).toThrow();
  });

  it('reads models.tiers with per-entry thinking and rejects malformed tiers', () => {
    const host = parsePoConfig(
      'models:\n  tiers:\n    fast:\n      models: [a/fast, "b/fast:low"]\n      thinking: minimal\n    strong:\n      models: [c/strong]\n',
      'g.yaml',
    );
    expect(host.models?.tiers).toEqual({
      fast: { models: ['a/fast', 'b/fast:low'], thinking: 'minimal' },
      strong: { models: ['c/strong'] },
    });
    expect(() => parsePoConfig('models:\n  tiers:\n    huge:\n      models: [a/b]\n', 'g.yaml')).toThrow();
    expect(() => parsePoConfig('models:\n  tiers:\n    fast:\n      models: [sonnet]\n', 'g.yaml')).toThrow(
      /models\.tiers\.fast\.models/,
    );
    expect(() =>
      parsePoConfig(
        `models:\n  tiers:\n    fast:\n      models: [${Array.from({ length: 9 }, (_, i) => `a/m${i}`).join(', ')}]\n`,
        'g.yaml',
      ),
    ).toThrow(/at most 8/);
    expect(configScopeOf(['models', 'tiers'])).toBe('both');
  });

  it('reads models.defaultTier beside models.default and rejects an unknown tier', () => {
    const host = parsePoConfig(
      'models:\n  default: a/fallback\n  defaultTier: strong\n  tiers:\n    strong:\n      models: [c/strong]\n',
      'g.yaml',
    );
    expect(host.models).toMatchObject({ default: 'a/fallback', defaultTier: 'strong' });
    expect(parsePoConfig('models:\n  default: a/fallback\n', 'g.yaml').models).not.toHaveProperty('defaultTier');
    expect(() => parsePoConfig('models:\n  defaultTier: huge\n', 'g.yaml')).toThrow(/models\.defaultTier/);
    expect(configScopeOf(['models', 'defaultTier'])).toBe('both');
  });

  it('reads providers.packages', () => {
    expect(parsePoConfig('providers:\n  packages: ["npm:@scope/bridge"]\n', 'g.yaml').providers).toEqual({
      packages: ['npm:@scope/bridge'],
    });
  });

  it('keeps providers host-only', () => {
    const host = parsePoConfig('models:\n  default: a/b\nproviders:\n  packages: [npm:x]\n', 'g.yaml');
    expect(mergePoConfigs(host, parsePoConfig('', 'r.yaml'))).toMatchObject({
      models: { default: 'a/b' },
      providers: { packages: ['npm:x'] },
    });
    expect(() => mergePoConfigs(host, parsePoConfig('providers:\n  packages: [npm:y]\n', 'r.yaml'))).toThrow(
      /host-only/,
    );
    expect(configScopeOf(['providers', 'packages'])).toBe('host');
  });

  it('lets a workspace override models per key and per tier', () => {
    const host = parsePoConfig(
      'models:\n  default: a/b\n  thinking: low\n  pinned: [a/b]\n  tiers:\n    fast:\n      models: [a/fast]\n    strong:\n      models: [a/strong]\n',
      'g.yaml',
    );
    const workspace = parsePoConfig(
      'models:\n  default: c/d\n  defaultTier: strong\n  tiers:\n    strong:\n      models: [c/strong]\n',
      'r.yaml',
    );
    expect(mergePoConfigs(host, workspace).models).toEqual({
      default: 'c/d',
      defaultTier: 'strong',
      thinking: 'low',
      pinned: ['a/b'],
      tiers: { fast: { models: ['a/fast'] }, strong: { models: ['c/strong'] } },
    });
    expect(mergePoConfigs(parsePoConfig('', 'g.yaml'), workspace).models).toMatchObject({ default: 'c/d' });
    expect(configScopeOf(['models', 'pinned'])).toBe('both');
  });
});
