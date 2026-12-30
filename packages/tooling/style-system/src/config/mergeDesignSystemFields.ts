/**
 * Pure merge logic for style-system configuration. No I/O.
 *
 * Precedence, last wins:
 *   root `defaults` -> preset chain (parents before child) -> project config
 *
 * Every field replaces wholesale. Nothing deep merges and nothing concatenates:
 * - `viewport` replaces so a project writing `{ width: 1440 }` cannot silently
 *   inherit a mismatched `height` from its preset. Per-render overrides belong on
 *   the tool input, which already supports `width`/`height`.
 * - `cssFiles` replaces because CSS order is load bearing and at least one app
 *   (storybook-app) must swap the preset's list rather than add to it.
 * Use `cssFiles: []` to clear an inherited list.
 */

import type { DesignSystemConfig, DesignSystemFields, PresetConfig } from './types';

/**
 * Explicit key list rather than Object.entries, so `extends` can never leak into a
 * resolved config and an unknown key surviving parsing can never reach a consumer.
 */
const MERGEABLE_KEYS = [
  'type',
  'bundler',
  'brand',
  'role',
  'nativeStoryHost',
  'subsystem',
  'unistylesConfig',
  'colorScheme',
  'viewport',
  'tailwindConfig',
  'themeProvider',
  'rootComponent',
  'cssFiles',
  'componentLibrary',
  'themePath',
  'sharedComponentTags',
] as const satisfies readonly (keyof DesignSystemFields)[];

function toArray(value: string | string[] | undefined): string[] {
  if (value === undefined) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

/**
 * Depth-first pre-order flatten of a preset's `extends` chain.
 *
 * Parents are pushed before the child so the child wins. `seen` de-duplicates
 * diamonds, keeping a preset at its earliest position. `stack` detects cycles,
 * including self-reference.
 */
export function flattenPresetChain(
  name: string,
  presets: Record<string, PresetConfig>,
  out: DesignSystemFields[],
  seen: Set<string>,
  appliedPresets: string[],
  stack: readonly string[] = [],
): void {
  if (stack.includes(name)) {
    throw new Error(`Circular style-system preset "extends": ${[...stack, name].join(' -> ')}`);
  }

  const preset = presets[name];
  if (!preset) {
    const available = Object.keys(presets).sort().join(', ');
    throw new Error(
      `Unknown style-system preset "${name}". Available presets: ${available.length > 0 ? available : '(none defined)'}`,
    );
  }

  if (seen.has(name)) {
    return;
  }
  seen.add(name);

  const { extends: parents, ...fields } = preset;
  for (const parent of toArray(parents)) {
    flattenPresetChain(parent, presets, out, seen, appliedPresets, [...stack, name]);
  }

  appliedPresets.push(name);
  out.push(fields);
}

/** Flat fold. Later layers replace earlier ones, whole value, per key. */
export function mergeDesignSystemFields(layers: readonly DesignSystemFields[]): DesignSystemFields {
  const merged: Record<string, unknown> = {};

  for (const layer of layers) {
    for (const key of MERGEABLE_KEYS) {
      const value = layer[key];
      if (value !== undefined && value !== null) {
        merged[key] = value;
      }
    }
  }

  return merged as DesignSystemFields;
}

/** The single point where the raw all-optional shape becomes the resolved shape. */
export function finalizeDesignSystemConfig(fields: DesignSystemFields, sourceLabel: string): DesignSystemConfig {
  if (!fields.type) {
    throw new Error(
      `[${sourceLabel}] style-system "type" is required after merge. ` +
        'Set it in the project config, in an extended preset, or in "defaults" of style-system.config.yaml.',
    );
  }
  return fields as DesignSystemConfig;
}
