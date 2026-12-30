export const PO_SESSION_RECOVERY_KINDS = ['profile', 'preset', 'domain', 'mode', 'model'] as const;
export type PoSessionRecoveryKind = (typeof PO_SESSION_RECOVERY_KINDS)[number];

export interface PoSessionRecoveryChange {
  readonly kind: PoSessionRecoveryKind;
  readonly missing: string;
  readonly replacement: string | null;
}

export type PoSessionRecoveryRequest =
  | { readonly action: 'check' }
  | { readonly action: 'apply'; readonly changes: readonly PoSessionRecoveryChange[] };

export interface PoSessionRecoveryBlocker {
  readonly kind: PoSessionRecoveryKind;
  readonly missing: string;
  readonly choices: readonly string[];
  readonly allowNone: boolean;
}

export interface PoSessionRecoveryCheckResult {
  readonly blockers: readonly PoSessionRecoveryBlocker[];
}

export interface PoHubSessionReviveOptions {
  readonly automatic?: boolean;
  readonly recovery?: PoSessionRecoveryRequest;
}

const RECOVERY_KIND_SET: ReadonlySet<string> = new Set(PO_SESSION_RECOVERY_KINDS);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Object.keys(record);
  return keys.every((key) => allowed.includes(key));
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isPoSessionRecoveryKind(value: unknown): value is PoSessionRecoveryKind {
  return typeof value === 'string' && RECOVERY_KIND_SET.has(value);
}

export function parsePoSessionRecoveryChanges(value: unknown): readonly PoSessionRecoveryChange[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const parsed: PoSessionRecoveryChange[] = [];
  for (const item of value) {
    if (!isPlainRecord(item) || !hasOnlyKeys(item, ['kind', 'missing', 'replacement'])) return undefined;
    if (!('kind' in item) || !('missing' in item) || !('replacement' in item)) return undefined;
    if (!isPoSessionRecoveryKind(item.kind)) return undefined;
    if (!isNonBlankString(item.missing)) return undefined;
    if (item.replacement !== null && !isNonBlankString(item.replacement)) return undefined;
    parsed.push({ kind: item.kind, missing: item.missing, replacement: item.replacement });
  }
  return parsed;
}

export function parsePoSessionRecoveryRequest(value: unknown): PoSessionRecoveryRequest | undefined {
  if (!isPlainRecord(value)) return undefined;
  if (value.action === 'check') {
    return hasOnlyKeys(value, ['action']) ? { action: 'check' } : undefined;
  }
  if (value.action === 'apply') {
    if (!hasOnlyKeys(value, ['action', 'changes']) || !('changes' in value)) return undefined;
    const changes = parsePoSessionRecoveryChanges(value.changes);
    return changes === undefined ? undefined : { action: 'apply', changes };
  }
  return undefined;
}

export function parsePoSessionReviveOptions(value: unknown): PoHubSessionReviveOptions | undefined {
  if (!isPlainRecord(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length === 0) return {};
  if (keys.length === 1 && keys[0] === 'automatic' && value.automatic === true) {
    return { automatic: true };
  }
  if (keys.length === 1 && keys[0] === 'recovery') {
    const recovery = parsePoSessionRecoveryRequest(value.recovery);
    return recovery === undefined ? undefined : { recovery };
  }
  return undefined;
}

export function parsePoSessionRecoveryCheckResult(value: unknown): PoSessionRecoveryCheckResult | undefined {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, ['blockers']) || !Array.isArray(value.blockers)) return undefined;
  const blockers: PoSessionRecoveryBlocker[] = [];
  for (const item of value.blockers) {
    if (!isPlainRecord(item) || !hasOnlyKeys(item, ['kind', 'missing', 'choices', 'allowNone'])) return undefined;
    if (!isPoSessionRecoveryKind(item.kind)) return undefined;
    if (typeof item.missing !== 'string' || item.missing.length === 0) return undefined;
    if (!Array.isArray(item.choices) || item.choices.some((choice) => typeof choice !== 'string')) return undefined;
    if (typeof item.allowNone !== 'boolean') return undefined;
    blockers.push({
      kind: item.kind,
      missing: item.missing,
      choices: [...item.choices],
      allowNone: item.allowNone,
    });
  }
  return { blockers };
}
