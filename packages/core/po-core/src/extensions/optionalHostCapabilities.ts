import { HOST_CAPABILITY_CONTRACT_NAMES } from '../schemas/hostCapabilityNames';
import type { PoApiScope } from '../schemas/packageApi';
import { isPoServiceTag, type AnyPoServiceTag } from '../schemas/serviceTag';
import type { PoEffectServerLevel, PoEffectServerPlugin, PoEffectServerPluginDefinition } from './effectServerPlugin';

/** Collects optional host capability declarations cumulatively across enclosing levels. */
export function collectOptionalHostCapabilities(
  definition: PoEffectServerPluginDefinition,
  levels: readonly PoApiScope[],
): Partial<Record<PoApiScope, readonly AnyPoServiceTag[]>> {
  const result: Partial<Record<PoApiScope, readonly AnyPoServiceTag[]>> = {};
  const enclosing = new Set<AnyPoServiceTag>();
  for (const level of levels) {
    const levelDef: PoEffectServerLevel | undefined = definition[level];
    for (const tag of levelDef?.roots.flatMap((root) => root.optionalHostCapabilities ?? []) ?? []) enclosing.add(tag);
    if (levelDef !== undefined && enclosing.size > 0) result[level] = [...enclosing];
  }
  return result;
}

/** Validates root and plugin-level optional host capability declarations before admission. */
export function validateOptionalHostCapabilities(
  plugin: PoEffectServerPlugin,
  levels: readonly PoApiScope[],
  admissionError: (name: unknown, reason: string) => Error,
): void {
  const declared = new Set<string>();
  for (const level of levels) {
    for (const root of plugin[level]?.roots ?? []) {
      if (root.optionalHostCapabilities === undefined) continue;
      if (
        !Array.isArray(root.optionalHostCapabilities) ||
        !root.optionalHostCapabilities.every(
          (tag) => isPoServiceTag(tag) && HOST_CAPABILITY_CONTRACT_NAMES.has(tag.po.id),
        )
      )
        throw admissionError(plugin.name, `a ${level} root has invalid optionalHostCapabilities`);
      for (const tag of root.optionalHostCapabilities) declared.add(tag.po.id);
    }
    for (const tag of plugin.optionalHostCapabilities?.[level] ?? []) {
      if (!HOST_CAPABILITY_CONTRACT_NAMES.has(tag.po.id))
        throw admissionError(plugin.name, `'optionalHostCapabilities' holds a contract that is not a host capability`);
      if (!declared.has(tag.po.id))
        throw admissionError(
          plugin.name,
          `optionalHostCapabilities.${level} declares undeclared capability '${tag.po.id}'`,
        );
    }
  }
}
