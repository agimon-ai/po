import type { ResolvedRule, RuleOptions, RuleSetting, Severity } from '../../types/vibeLint';

export function ruleSettingParts(setting: RuleSetting): { severity: Severity; options?: RuleOptions } {
  return typeof setting === 'string' ? { severity: setting } : { severity: setting[0], options: setting[1] };
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, sortJsonValue(child)]),
  );
}

/** Stable semantic identity independent of YAML/object key order. */
export function ruleOptionsFingerprint(options?: RuleOptions): string {
  return JSON.stringify(sortJsonValue(options ?? {}));
}

/** Return a detached option object with recursively sorted keys. */
export function normalizeRuleOptions(options: RuleOptions): RuleOptions {
  return JSON.parse(ruleOptionsFingerprint(options)) as RuleOptions;
}

export function resolvedRuleIdentity(
  ruleId: string,
  rule: Pick<ResolvedRule, 'severity' | 'pluginName' | 'options'>,
): string {
  return JSON.stringify([ruleId, rule.pluginName, rule.severity, ruleOptionsFingerprint(rule.options)]);
}
