import type { PresetsConfig } from '@agimon-ai/po-config/presets';
import type { TransitionExecutionStrategy } from '@agimon-ai/po-mode/transition';

const OPTION_PREFIX = /^\[[ x]\] /;
const CORE_ONLY = 'core only';
const MARK_ON = '[x]';
const MARK_OFF = '[ ]';
const RELAUNCH = 'Relaunch with:';
const PRESET_OPTION = '--preset';
interface SelectItem {
  value: string;
  label: string;
  description?: string;
}

export const PRESET_COMMAND = 'preset';

/** Picker rows show the resolved layers while retaining bare preset values. */
export function presetItems(config: PresetsConfig, names: string[]): SelectItem[] {
  return names.map((name) => ({
    value: name,
    label: name,
    description: config.preset[name]?.description ?? CORE_ONLY,
  }));
}

export function presetOptionLabel(name: string, layers: string[], current: string): string {
  return `${name === current ? MARK_ON : MARK_OFF} ${name}: ${layers.join(', ') || CORE_ONLY}`;
}

export function optionName(option: string): string {
  return option.replace(OPTION_PREFIX, '').split(':')[0] ?? option;
}

/**
 * What a switch actually applied.
 *
 * A synced session composes its extension set on every load, so a reload picks
 * up the new layers outright. A launcher session cannot: Pi freezes the CLI
 * `--extension` list at construction, so a layer that contributes extensions
 * needs a relaunch there and only the hooks change in place.
 */
export function applySummary(
  picked: string,
  layers: string[],
  stale: boolean,
  composed = false,
  strategy?: TransitionExecutionStrategy,
  supervised = false,
): string {
  const head = `Switched to ${picked}: ${layers.join(', ') || CORE_ONLY}`;
  if (strategy === 'process-relaunch') {
    if (supervised) {
      return `Preset ${picked} is pending; the supervisor is restarting the agent with it.`;
    }
    return [
      `Preset ${picked} is pending; the current process remains active.`,
      `  ./pi.sh ${PRESET_OPTION} ${picked}`,
    ].join('\n');
  }
  if (strategy === 'pi-reload') return [head, 'Pi reloaded.'].join('\n');
  if (!stale || composed) return [head, 'Hooks reloaded.'].join('\n');
  return [
    head,
    'Hooks reloaded. Extensions are fixed at launch, so for those:',
    `  ./pi.sh ${PRESET_OPTION} ${picked}`,
  ].join('\n');
}

export function presetSummary(picked: string, layers: string[], current: string, composed = false): string {
  const contents = `Preset ${picked}: ${layers.join(', ') || CORE_ONLY}`;
  if (picked !== current && !composed) {
    return [contents, `${RELAUNCH}\n  ./pi.sh ${PRESET_OPTION} ${picked}`].join('\n');
  }
  if (picked !== current) return contents;
  return [contents, 'Already using this preset.'].join('\n');
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
