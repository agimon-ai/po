import { PatternResolver } from '../../src/services/patternResolver';
import type { PatternDefinition, VibeLintPlugin } from '../../src/types/vibeLint';

function makePattern(description: string, includes: string[]): PatternDefinition {
  return { description, includes };
}

function makePlugin(name: string, patterns?: Record<string, PatternDefinition>): VibeLintPlugin {
  return { name, rules: {}, patterns };
}

describe('PatternResolver', () => {
  const resolver = new PatternResolver();

  it('returns matching patterns from a single plugin', () => {
    const pattern = makePattern('Repository pattern', ['src/repositories/**']);
    const plugin = makePlugin('core', { repository: pattern });

    const result = resolver.resolve('src/repositories/user.ts', [plugin]);

    expect(result).toHaveLength(1);
    expect(result[0]).toEqual(pattern);
  });

  it('returns patterns from multiple plugins', () => {
    const patternA = makePattern('Service pattern', ['src/services/**']);
    const patternB = makePattern('Shared service', ['src/services/**']);
    const pluginA = makePlugin('alpha', { service: patternA });
    const pluginB = makePlugin('beta', { shared: patternB });

    const result = resolver.resolve('src/services/auth.ts', [pluginA, pluginB]);

    expect(result).toHaveLength(2);
    expect(result).toContainEqual(patternA);
    expect(result).toContainEqual(patternB);
  });

  it('returns empty array when no patterns match', () => {
    const pattern = makePattern('Controller pattern', ['src/controllers/**']);
    const plugin = makePlugin('core', { controller: pattern });

    const result = resolver.resolve('src/services/auth.ts', [plugin]);

    expect(result).toHaveLength(0);
  });

  it('skips plugins without patterns property', () => {
    const pluginWithout = makePlugin('bare');
    const pattern = makePattern('Model pattern', ['src/models/**']);
    const pluginWith = makePlugin('core', { model: pattern });

    const result = resolver.resolve('src/models/user.ts', [pluginWithout, pluginWith]);

    expect(result).toHaveLength(1);
    expect(result[0]).toEqual(pattern);
  });

  it('matches against multiple include globs', () => {
    const pattern = makePattern('Dual pattern', ['src/handlers/**', 'src/controllers/**']);
    const plugin = makePlugin('core', { dual: pattern });

    const resultA = resolver.resolve('src/handlers/create.ts', [plugin]);
    const resultB = resolver.resolve('src/controllers/list.ts', [plugin]);

    expect(resultA).toHaveLength(1);
    expect(resultA[0]).toEqual(pattern);
    expect(resultB).toHaveLength(1);
    expect(resultB[0]).toEqual(pattern);
  });
});
