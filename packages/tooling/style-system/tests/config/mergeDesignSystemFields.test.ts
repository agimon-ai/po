/**
 * Merge Tests
 *
 * TESTING PATTERNS:
 * - Pure unit tests, no filesystem or module mocking required
 * - Cover precedence, replacement semantics, and chain resolution errors
 */

import { describe, expect, it } from 'vitest';
import {
  finalizeDesignSystemConfig,
  flattenPresetChain,
  mergeDesignSystemFields,
} from '../../src/config/mergeDesignSystemFields';
import type { DesignSystemFields, PresetConfig } from '../../src/config/types';

function collect(name: string, presets: Record<string, PresetConfig>) {
  const layers: DesignSystemFields[] = [];
  const applied: string[] = [];
  flattenPresetChain(name, presets, layers, new Set(), applied);
  return { layers, applied };
}

describe('mergeDesignSystemFields', () => {
  it('applies later layers over earlier ones', () => {
    const merged = mergeDesignSystemFields([{ type: 'tailwind', colorScheme: 'automatic' }, { colorScheme: 'light' }]);

    expect(merged).toEqual({ type: 'tailwind', colorScheme: 'light' });
  });

  it('ignores undefined values so a later layer cannot unset an earlier one implicitly', () => {
    const merged = mergeDesignSystemFields([{ themePath: 'a.css' }, { themePath: undefined }]);

    expect(merged.themePath).toBe('a.css');
  });

  it('never leaks unknown keys into the merged result', () => {
    const merged = mergeDesignSystemFields([{ type: 'tailwind' }, { extends: 'web-app' } as DesignSystemFields]);

    expect(merged).toEqual({ type: 'tailwind' });
  });

  it('replaces viewport wholesale rather than merging its dimensions', () => {
    const merged = mergeDesignSystemFields([
      { viewport: { width: 393, height: 852 } },
      { viewport: { width: 1280, height: 800 } },
    ]);

    expect(merged.viewport).toEqual({ width: 1280, height: 800 });
  });

  it('replaces cssFiles rather than appending, so an app can swap its preset list', () => {
    const merged = mergeDesignSystemFields([
      { cssFiles: ['src/assets/main.css'] },
      { cssFiles: ['src/styles/tailwind.css'] },
    ]);

    expect(merged.cssFiles).toEqual(['src/styles/tailwind.css']);
  });

  it('treats an empty cssFiles array as a deliberate clear', () => {
    const merged = mergeDesignSystemFields([{ cssFiles: ['src/assets/main.css'] }, { cssFiles: [] }]);

    expect(merged.cssFiles).toEqual([]);
  });

  it('preserves cssFiles order, which is load bearing for the CSS cascade', () => {
    const ordered = ['@fontsource/roboto-mono/400.css', 'src/assets/main.css'];
    const merged = mergeDesignSystemFields([{ cssFiles: ['src/assets/main.css'] }, { cssFiles: ordered }]);

    expect(merged.cssFiles).toEqual(ordered);
  });
});

describe('flattenPresetChain', () => {
  it('pushes parents before children so the child wins', () => {
    const { layers, applied } = collect('mcp-app', {
      'web-app': { componentLibrary: 'web-ui', rootComponent: 'from-parent' },
      'mcp-app': { extends: 'web-app', rootComponent: 'from-child' },
    });

    expect(applied).toEqual(['web-app', 'mcp-app']);
    expect(mergeDesignSystemFields(layers).rootComponent).toBe('from-child');
    expect(mergeDesignSystemFields(layers).componentLibrary).toBe('web-ui');
  });

  it('supports a list of parents, with later parents winning', () => {
    const { applied } = collect('child', {
      base: { type: 'tailwind' },
      left: { extends: 'base', colorScheme: 'light' },
      right: { extends: 'base', colorScheme: 'dark' },
      child: { extends: ['left', 'right'] },
    });

    // `base` is shared by both parents but contributes once, at its earliest position.
    expect(applied).toEqual(['base', 'left', 'right', 'child']);
  });

  it('de-duplicates a diamond so a shared ancestor is applied once', () => {
    const { layers } = collect('child', {
      base: { type: 'tailwind' },
      left: { extends: 'base' },
      right: { extends: 'base' },
      child: { extends: ['left', 'right'] },
    });

    expect(layers.filter((layer) => layer.type === 'tailwind')).toHaveLength(1);
  });

  it('rejects a self-referencing preset', () => {
    expect(() => collect('loop', { loop: { extends: 'loop' } })).toThrow(
      'Circular style-system preset "extends": loop -> loop',
    );
  });

  it('rejects an indirect cycle', () => {
    expect(() => collect('a', { a: { extends: 'b' }, b: { extends: 'a' } })).toThrow(
      'Circular style-system preset "extends": a -> b -> a',
    );
  });

  it('names the available presets when one is missing', () => {
    expect(() => collect('nope', { 'web-app': {}, 'native-app': {} })).toThrow(
      'Unknown style-system preset "nope". Available presets: native-app, web-app',
    );
  });

  it('reports clearly when no presets are defined at all', () => {
    expect(() => collect('web-app', {})).toThrow('Available presets: (none defined)');
  });
});

describe('finalizeDesignSystemConfig', () => {
  it('returns the config once type is present', () => {
    expect(finalizeDesignSystemConfig({ type: 'tailwind' }, 'my-app')).toEqual({ type: 'tailwind' });
  });

  it('throws a directive error when type is missing after merge', () => {
    expect(() => finalizeDesignSystemConfig({}, 'my-app')).toThrow(
      '[my-app] style-system "type" is required after merge.',
    );
  });
});
