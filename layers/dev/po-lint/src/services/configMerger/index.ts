import type {
  IConfigMerger,
  LocatedConfig,
  PatternDefinition,
  PluginConfigPreset,
  ResolvedConfig,
  ReviewRuleSetting,
  RuleOptions,
  RuleSetting,
  Severity,
  VibeLintPlugin,
} from '../../types/vibeLint';
import { normalizeRuleOptions, ruleSettingParts } from '../ruleIdentity';

export class ConfigMerger implements IConfigMerger {
  merge(configs: LocatedConfig[], plugins: VibeLintPlugin[], configRoot: string): ResolvedConfig {
    const rules = new Map<string, Severity>();
    const ruleOptions = new Map<string, RuleOptions>();
    const allOverrides: ResolvedConfig['overrides'] = [];
    const allBoundaries: ResolvedConfig['boundaries'] = [];
    // Boundaries match first-wins, so preset-supplied ones are appended after
    // every declared boundary: a preset states the default architecture and a
    // config that declares its own boundary overrides it.
    const presetBoundaries: ResolvedConfig['boundaries'] = [];
    const allIgnore: string[] = [];
    const allPatterns: Record<string, PatternDefinition> = {};
    const allReviews: Record<string, ReviewRuleSetting> = {};

    for (const { config, directory } of configs) {
      if (config.extends) {
        for (const extendRef of config.extends) {
          const preset = this.resolveExtend(extendRef, plugins);
          this.mergeRuleSettings(rules, ruleOptions, preset.rules);
          if (preset.boundaries) presetBoundaries.push(...preset.boundaries);
          // Overrides apply in order and the last match wins, so a preset
          // contributes before the config that extends it.
          if (preset.overrides) allOverrides.push(...preset.overrides.map((override) => ({ ...override, directory })));
        }
      }

      if (config.rules) {
        this.mergeRuleSettings(rules, ruleOptions, config.rules);
      }

      if (config.overrides) {
        allOverrides.push(...config.overrides.map((override) => ({ ...override, directory })));
      }

      if (config.boundaries) {
        allBoundaries.push(...config.boundaries);
      }

      if (config.ignore) {
        allIgnore.push(...config.ignore);
      }

      if (config.patterns) {
        Object.assign(allPatterns, config.patterns);
      }

      if (config.reviews) {
        Object.assign(allReviews, config.reviews);
      }
    }

    return {
      configRoot,
      rules,
      ruleOptions,
      overrides: allOverrides,
      boundaries: [...allBoundaries, ...presetBoundaries],
      ignore: allIgnore,
      plugins,
      patterns: Object.keys(allPatterns).length > 0 ? allPatterns : undefined,
      ...(Object.keys(allReviews).length > 0 ? { reviews: allReviews } : {}),
    };
  }

  private mergeRuleSettings(
    rules: Map<string, Severity>,
    optionsByRule: Map<string, RuleOptions>,
    settings: Record<string, RuleSetting>,
  ): void {
    for (const [ruleId, setting] of Object.entries(settings)) {
      const { severity, options } = ruleSettingParts(setting);
      rules.set(ruleId, severity);
      // Scalar settings intentionally preserve inherited options; tuple settings replace them wholesale.
      if (options !== undefined) optionsByRule.set(ruleId, normalizeRuleOptions(options));
    }
  }

  private resolveExtend(extendRef: string, plugins: VibeLintPlugin[]): PluginConfigPreset {
    const [pluginName, configName = 'recommended'] = extendRef.includes('/')
      ? extendRef.split('/', 2)
      : [extendRef, 'recommended'];

    const plugin = plugins.find((p) => p.name === pluginName);
    if (!plugin) {
      throw new Error(`Cannot resolve extends "${extendRef}": plugin "${pluginName}" not found`);
    }

    const preset = plugin.configs?.[configName];
    if (!preset) {
      throw new Error(
        `Cannot resolve extends "${extendRef}": config "${configName}" not found in plugin "${pluginName}"`,
      );
    }

    return preset;
  }
}
