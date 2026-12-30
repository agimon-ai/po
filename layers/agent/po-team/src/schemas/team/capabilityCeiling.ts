/**
 * Capability-ceiling values, intersection, and the child-process codec.
 *
 * Live extension contributions enter through Team's `po/subagent-policy`
 * scope service. Only the resolved ceiling crosses a process boundary, through
 * the versioned environment value encoded here.
 */

import { Result } from 'effect';
import { Base64Url } from 'effect/encoding';

import type { SubagentPolicy } from '../../schemas/subagentPolicy';
import { SUBAGENT_CAPABILITY_CEILING_ENV } from '../../types/environment';

export const SUBAGENT_CAPABILITY_CEILING_VERSION = 2 as const;
export { SUBAGENT_CAPABILITY_CEILING_ENV };

const MAX_TEXT_BYTES = 256;
const MAX_TOOL_NAME_BYTES = 128;
const MAX_ALLOWED_TOOLS = 256;
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.:-]+$/u;
const LAST_C0_CONTROL_CODE = 0x1f;
const DELETE_CODE = 0x7f;

/**
 * Ceiling text crosses a process boundary and is rendered in the TUI, so control
 * characters are rejected. Scanning code points avoids a control-character
 * regex, which lints as a hazard even when the escapes are explicit.
 */
function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code !== undefined && (code <= LAST_C0_CONTROL_CODE || code === DELETE_CODE)) return true;
  }
  return false;
}

/** Effects in canonical order, matching po-core's `PoCodemodeEffect`. */
export const SUBAGENT_EFFECTS = ['read', 'session', 'write'] as const;
export type SubagentEffect = (typeof SUBAGENT_EFFECTS)[number];

export type SubagentCapabilityCeiling = {
  allowedTools?: readonly string[];
  requiredTools?: readonly string[];
  allowMcpTools?: boolean;
  denyExtensions?: boolean;
  effects?: readonly SubagentEffect[];
};

export interface ResolvedSubagentCapabilityCeiling {
  version: typeof SUBAGENT_CAPABILITY_CEILING_VERSION;
  allowedTools?: string[];
  requiredTools?: string[];
  allowMcpTools?: boolean;
  denyExtensions: boolean;
  effects?: SubagentEffect[];
  sources: string[];
}

export interface SubagentCapabilityAudit {
  ceiling: ResolvedSubagentCapabilityCeiling;
  requestedTools?: string[];
  effectiveTools: string[];
  removedTools: string[];
  internalTools: string[];
  extensionsDenied: boolean;
  removedExtensionCount: number;
  requestedMcpToolCount: number;
  effectiveMcpTools: string[];
}

interface TypedPolicyRegistration {
  generation: string;
  ceiling: ResolvedSubagentCapabilityCeiling;
}

export class SubagentCapabilityPolicyStore {
  private readonly policies = new Map<string, TypedPolicyRegistration>();

  register(policy: SubagentPolicy, generation: string): void {
    const ceiling = normalizeCeiling({
      ...(policy.allowedTools ? { allowedTools: policy.allowedTools } : {}),
      ...(policy.requiredTools ? { requiredTools: policy.requiredTools } : {}),
      ...(policy.allowMcpTools === true ? { allowMcpTools: true } : {}),
      denyExtensions: policy.denyExtensions === true,
      ...(policy.effects ? { effects: policy.effects } : {}),
    });
    ceiling.sources = [policy.owner];
    this.policies.set(policy.owner, { generation, ceiling });
  }

  update(policy: SubagentPolicy, generation: string): void {
    if (this.policies.get(policy.owner)?.generation !== generation) return;
    this.register(policy, generation);
  }

  remove(owner: string, generation: string): void {
    if (this.policies.get(owner)?.generation === generation) this.policies.delete(owner);
  }

  clear(): void {
    this.policies.clear();
  }

  resolve(inherited?: ResolvedSubagentCapabilityCeiling): ResolvedSubagentCapabilityCeiling | undefined {
    return intersectSubagentCapabilityCeilings(inherited, ...[...this.policies.values()].map(({ ceiling }) => ceiling));
  }
}

function validateText(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    hasControlCharacter(value) ||
    new TextEncoder().encode(value.trim()).byteLength > MAX_TEXT_BYTES
  ) {
    throw new Error(
      `Invalid capability ceiling ${field}; expected a non-empty string without control characters (max ${MAX_TEXT_BYTES} UTF-8 bytes).`,
    );
  }
  return value.trim();
}

function normalizeCeiling(ceiling: SubagentCapabilityCeiling): ResolvedSubagentCapabilityCeiling {
  if (!ceiling || typeof ceiling !== 'object' || Array.isArray(ceiling)) {
    throw new Error('Invalid capability ceiling; expected an object.');
  }
  const hasAllowedTools = Object.hasOwn(ceiling, 'allowedTools');
  const hasRequiredTools = Object.hasOwn(ceiling, 'requiredTools');
  const hasAllowMcpTools = Object.hasOwn(ceiling, 'allowMcpTools');
  const hasDenyExtensions = Object.hasOwn(ceiling, 'denyExtensions');
  const hasEffects = Object.hasOwn(ceiling, 'effects');
  if (!hasAllowedTools && !hasRequiredTools && !hasAllowMcpTools && !hasDenyExtensions && !hasEffects) {
    throw new Error(
      'Invalid capability ceiling; expected allowedTools, requiredTools, allowMcpTools, denyExtensions, or effects.',
    );
  }
  if (
    hasEffects &&
    (!Array.isArray(ceiling.effects) ||
      ceiling.effects.some((effect) => !(SUBAGENT_EFFECTS as readonly unknown[]).includes(effect)))
  ) {
    throw new Error(`Invalid capability ceiling effects; expected an array of ${SUBAGENT_EFFECTS.join(', ')}.`);
  }
  const effects = hasEffects ? SUBAGENT_EFFECTS.filter((effect) => ceiling.effects!.includes(effect)) : undefined;
  if (hasAllowMcpTools && typeof ceiling.allowMcpTools !== 'boolean') {
    throw new Error('Invalid capability ceiling allowMcpTools; expected a boolean.');
  }
  if (hasDenyExtensions && typeof ceiling.denyExtensions !== 'boolean') {
    throw new Error('Invalid capability ceiling denyExtensions; expected a boolean.');
  }
  const normalizeTools = (value: readonly string[] | undefined, field: 'allowedTools' | 'requiredTools') => {
    if (!Array.isArray(value)) throw new Error(`Invalid capability ceiling ${field}; expected an array.`);
    if (value.length > MAX_ALLOWED_TOOLS) {
      throw new Error(`Invalid capability ceiling ${field}; expected at most ${MAX_ALLOWED_TOOLS} names.`);
    }
    return [
      ...new Set(
        value.map((tool) => {
          const name = validateText(tool, `${field} entry`);
          if (!TOOL_NAME_PATTERN.test(name)) {
            throw new Error(`Invalid capability ceiling ${field} entry '${name}'.`);
          }
          if (new TextEncoder().encode(name).byteLength > MAX_TOOL_NAME_BYTES) {
            throw new Error(
              `Invalid capability ceiling ${field} entry '${name}'; max ${MAX_TOOL_NAME_BYTES} UTF-8 bytes.`,
            );
          }
          return name;
        }),
      ),
    ].sort((left, right) => left.localeCompare(right));
  };
  const allowedTools = hasAllowedTools ? normalizeTools(ceiling.allowedTools, 'allowedTools') : undefined;
  const requiredTools = hasRequiredTools ? normalizeTools(ceiling.requiredTools, 'requiredTools') : undefined;
  return {
    version: SUBAGENT_CAPABILITY_CEILING_VERSION,
    ...(allowedTools ? { allowedTools } : {}),
    ...(requiredTools?.length ? { requiredTools } : {}),
    ...(ceiling.allowMcpTools === true ? { allowMcpTools: true } : {}),
    denyExtensions: ceiling.denyExtensions === true,
    ...(effects ? { effects } : {}),
    sources: [],
  };
}

export function parseSubagentCapabilityCeiling(
  value: unknown,
  field = 'capability ceiling',
): ResolvedSubagentCapabilityCeiling {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid ${field}; expected an object.`);
  }
  const record = value as Record<string, unknown>;
  if (record.version !== SUBAGENT_CAPABILITY_CEILING_VERSION) throw new Error(`Invalid ${field} version.`);
  const normalized = normalizeCeiling(record as SubagentCapabilityCeiling);
  const sources = record.sources;
  if (!Array.isArray(sources) || sources.some((source) => typeof source !== 'string')) {
    throw new Error(`Invalid ${field} sources; expected an array of strings.`);
  }
  normalized.sources = [...new Set(sources.map((source) => validateText(source, `${field} source`)))].sort();
  return normalized;
}

export function intersectSubagentCapabilityCeilings(
  ...ceilings: Array<ResolvedSubagentCapabilityCeiling | undefined>
): ResolvedSubagentCapabilityCeiling | undefined {
  const active = ceilings.filter((ceiling): ceiling is ResolvedSubagentCapabilityCeiling => ceiling !== undefined);
  if (active.length === 0) return undefined;
  const definedLists = active
    .filter((ceiling) => ceiling.allowedTools !== undefined)
    .map((ceiling) => new Set(ceiling.allowedTools));
  let allowedTools: string[] | undefined;
  if (definedLists.length > 0) {
    allowedTools = [...definedLists[0]!].filter((tool) => definedLists.every((list) => list.has(tool))).sort();
  }
  // An effect list narrows; an absent list leaves effects unrestricted.
  const effectLists = active.flatMap((ceiling) => (ceiling.effects === undefined ? [] : [ceiling.effects]));
  const effects =
    effectLists.length > 0
      ? SUBAGENT_EFFECTS.filter((effect) => effectLists.every((list) => list.includes(effect)))
      : undefined;
  const requiredTools = [...new Set(active.flatMap((ceiling) => ceiling.requiredTools ?? []))]
    .filter((tool) => !allowedTools || allowedTools.includes(tool))
    .sort((left, right) => left.localeCompare(right));
  return {
    version: SUBAGENT_CAPABILITY_CEILING_VERSION,
    ...(allowedTools ? { allowedTools } : {}),
    ...(requiredTools.length ? { requiredTools } : {}),
    ...(active.every((ceiling) => ceiling.allowMcpTools === true) ? { allowMcpTools: true } : {}),
    denyExtensions: active.some((ceiling) => ceiling.denyExtensions),
    ...(effects ? { effects } : {}),
    sources: [...new Set(active.flatMap((ceiling) => ceiling.sources))].sort(),
  };
}

export function encodeSubagentCapabilityCeiling(
  ceiling: ResolvedSubagentCapabilityCeiling | undefined,
): string | undefined {
  if (!ceiling) return undefined;
  return Base64Url.encode(JSON.stringify(ceiling));
}

export function decodeSubagentCapabilityCeiling(
  value: string | undefined,
): ResolvedSubagentCapabilityCeiling | undefined {
  if (value === undefined || value === '') return undefined;
  let parsed: unknown;
  try {
    const decoded = Base64Url.decode(value);
    if (Result.isFailure(decoded)) throw new Error('Invalid base64url encoding.');
    const bytes = decoded.success;
    const canonical = value.endsWith('=') ? Base64Url.encodePadded(bytes) : Base64Url.encode(bytes);
    if (value !== canonical) throw new Error('Invalid base64url encoding.');
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch (error) {
    throw new Error(`Invalid inherited capability ceiling: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    (parsed as { version?: unknown }).version !== SUBAGENT_CAPABILITY_CEILING_VERSION
  ) {
    throw new Error('Invalid inherited capability ceiling version.');
  }
  return parseSubagentCapabilityCeiling(parsed, 'inherited capability ceiling');
}
