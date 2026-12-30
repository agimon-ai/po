import type { Path } from 'effect';
import { minimatch } from 'minimatch';

import type { IRuleResolver, ResolvedConfig, ResolvedOverride, ResolvedRule } from '../../types/vibeLint';
import { isWithinConfigRoot } from '../boundaryResolver';
import { normalizeRuleOptions, ruleSettingParts } from '../ruleIdentity';

export function matchesOverride(
  path: Path.Path,
  filePath: string,
  configRoot: string,
  override: ResolvedOverride,
): boolean {
  const absolute = path.resolve(configRoot, filePath);
  const directory = override.directory ?? configRoot;
  const relative = path.relative(directory, absolute);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return false;
  return override.files.some((glob) => minimatch(relative.split(path.sep).join('/'), glob));
}

export class RuleResolver implements IRuleResolver {
  constructor(private readonly path: Path.Path) {}

  resolve(filePath: string, config: ResolvedConfig): Map<string, ResolvedRule> {
    const result = new Map<string, ResolvedRule>();

    // Outside the effective root, callers paired the file with the wrong config.
    if (!isWithinConfigRoot(this.path, this.path.resolve(config.configRoot, filePath), config.configRoot))
      return result;

    for (const [ruleId, severity] of config.rules) {
      const definition = this.findRuleDefinition(ruleId, config.plugins);
      if (definition) {
        const options = config.ruleOptions?.get(ruleId);
        result.set(ruleId, {
          severity,
          definition: definition.def,
          pluginName: definition.pluginName,
          ...(options !== undefined ? { options: normalizeRuleOptions(options) } : {}),
        });
      }
    }

    for (const override of config.overrides) {
      if (!matchesOverride(this.path, filePath, config.configRoot, override)) continue;

      for (const [ruleId, setting] of Object.entries(override.rules)) {
        const definition = this.findRuleDefinition(ruleId, config.plugins);
        if (definition) {
          const current = result.get(ruleId);
          const { severity, options } = ruleSettingParts(setting);
          const resolvedOptions = options === undefined ? current?.options : normalizeRuleOptions(options);
          result.set(ruleId, {
            severity,
            definition: definition.def,
            pluginName: definition.pluginName,
            ...(resolvedOptions !== undefined ? { options: resolvedOptions } : {}),
          });
        }
      }
    }

    for (const [ruleId, rule] of result) {
      if (rule.severity === 'off') {
        result.delete(ruleId);
      }
    }

    return result;
  }

  private findRuleDefinition(
    ruleId: string,
    plugins: ResolvedConfig['plugins'],
  ): { def: ResolvedRule['definition']; pluginName: string } | null {
    for (const plugin of plugins) {
      if (plugin.rules[ruleId]) {
        return { def: plugin.rules[ruleId], pluginName: plugin.name };
      }
    }
    return null;
  }
}
