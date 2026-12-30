import type {
  ArgumentWarningInput,
  ArgumentWarningReporter,
  FieldAliasResult,
  FieldAliasRule,
  NormalizedTrailingArgs,
  StripUnknownKeysResult,
} from './type';

const MAX_WARNING_CHARS = 360;
const DEFAULT_MAX_WARNINGS_PER_RUN = 64;

function sanitizeSegment(text: string): string {
  return text
    .replace(/[\r\n]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function boundMessage(text: string): string {
  if (text.length <= MAX_WARNING_CHARS) return text;
  return `${text.slice(0, MAX_WARNING_CHARS - 3)}...`;
}

/**
 * Formats a concise, bounded argument-recovery warning naming the member, the adjustment applied,
 * and the canonical signature without exposing raw argument values or secrets.
 */
export function formatArgumentWarning(input: ArgumentWarningInput): string {
  const member = sanitizeSegment(input.member);
  const detail = sanitizeSegment(input.detail).replace(/\.+$/u, '');
  const signature = sanitizeSegment(input.signature).replace(/\.+$/u, '');
  return boundMessage(`Warning: ${member} ${detail}. Use ${signature}.`);
}

/**
 * Wraps `run.note` with per-run deduplication and an upper bound so loops and `Promise.all`
 * batches emit each distinct warning at most once.
 */
export function createArgumentWarningReporter(
  note?: (message: string) => void,
  maxWarnings = DEFAULT_MAX_WARNINGS_PER_RUN,
): ArgumentWarningReporter {
  const seen = new Set<string>();
  const emit = (message: string): void => {
    if (!note) return;
    const bounded = boundMessage(sanitizeSegment(message));
    if (bounded.length === 0 || seen.has(bounded) || seen.size >= maxWarnings) return;
    seen.add(bounded);
    note(bounded);
  };
  return {
    warn: (input) => emit(formatArgumentWarning(input)),
    emit,
  };
}

/** Trims redundant trailing `undefined` positional arguments beyond `maxArity`. */
export function trimTrailingUndefinedArgs(args: readonly unknown[], maxArity: number): NormalizedTrailingArgs {
  let end = args.length;
  while (end > maxArity && args[end - 1] === undefined) end -= 1;
  if (end === args.length) return { args, trimmed: 0 };
  return { args: args.slice(0, end), trimmed: args.length - end };
}

/**
 * Applies unambiguous field alias rules to a plain argument object.
 * - Maps alias -> canonical when canonical is absent or `undefined`.
 * - Keeps canonical and warns when both canonical and alias are present with identical values.
 * - Rejects before dispatch when canonical and alias disagree or when the alias value is invalid.
 */
export function applyFieldAliases(
  record: Readonly<Record<string, unknown>>,
  rules: readonly FieldAliasRule[],
  member: string,
  signature: string,
): FieldAliasResult {
  const next: Record<string, unknown> = { ...record };
  const warnings: ArgumentWarningInput[] = [];

  for (const rule of rules) {
    if (!Object.prototype.hasOwnProperty.call(next, rule.alias)) continue;
    const rawAlias = next[rule.alias];
    delete next[rule.alias];
    if (rawAlias === undefined) continue;

    let normalizedAlias: unknown = rawAlias;
    if (rule.normalizeValue) {
      const normalized = rule.normalizeValue(rawAlias);
      if (!normalized.ok) return { ok: false, reason: normalized.reason };
      normalizedAlias = normalized.value;
    }

    const hasCanonical =
      Object.prototype.hasOwnProperty.call(next, rule.canonical) && next[rule.canonical] !== undefined;
    if (hasCanonical) {
      const equals = rule.valuesEqual ?? Object.is;
      if (!equals(next[rule.canonical], normalizedAlias)) {
        return {
          ok: false,
          reason: `${member}: conflicting "${rule.canonical}" and "${rule.alias}" arguments.`,
        };
      }
      warnings.push({
        member,
        detail: `received both "${rule.canonical}" and "${rule.alias}" with the same value (kept "${rule.canonical}")`,
        signature,
      });
      continue;
    }

    next[rule.canonical] = normalizedAlias;
    warnings.push({
      member,
      detail: `uses "${rule.canonical}", not "${rule.alias}" (applied ${rule.canonical})`,
      signature,
    });
  }

  return { ok: true, record: next, warnings };
}

/**
 * Strips unrecognized extra keys from a read-only argument object while rejecting explicitly
 * ambiguous keys (such as `start`/`end` on `files.read`) before dispatch.
 */
export function stripUnknownReadKeys(
  record: Readonly<Record<string, unknown>>,
  allowedKeys: ReadonlySet<string>,
  rejectedKeys?: ReadonlyMap<string, string>,
): StripUnknownKeysResult {
  if (rejectedKeys) {
    for (const [key, reason] of rejectedKeys) {
      if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined) {
        return { ok: false, reason };
      }
    }
  }

  const next: Record<string, unknown> = {};
  const ignoredKeys: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (allowedKeys.has(key)) {
      next[key] = value;
    } else {
      ignoredKeys.push(key);
    }
  }

  return { ok: true, record: next, ignoredKeys };
}
