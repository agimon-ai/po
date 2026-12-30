import type { PresetsConfig } from '@agimon-ai/po-config/presets';

/** The npm name this package registers its voice tool and contributions under. */
export const PRESET_SOURCE = '@agimon-ai/po-preset';

/** The selection as both the command and the voice tool need to see it. */
export interface PresetView {
  config: PresetsConfig;
  preset: string;
  domains: readonly string[];
  profile?: string;
}
