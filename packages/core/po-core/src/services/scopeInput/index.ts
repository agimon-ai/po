import { requireCurrentScope } from '@agimon-ai/po-contract/serverContract';

export { requireCurrentScope };

export function requireCurrentRevisionKey(key: string): string {
  if (/^(?:[^/]+\/)?global(?::|$)/u.test(key)) requireCurrentScope('global');
  return key;
}

/** Plugin keys renamed away, with what replaces each. */
const RETIRED_MODE_KEYS: Readonly<Record<string, string>> = {
  minorModes: 'modes', // retired-name
  requiredMinorMode: 'requiredMode', // retired-name
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

/**
 * Refuses plugin definitions that still spell the mode vocabulary from before the rename.
 * Walks plain objects and arrays, so nested scopes, dock faces and file links are covered;
 * functions and class instances are left alone.
 */
export function requireCurrentModeVocabulary(value: unknown, owner: string): void {
  const seen = new Set<object>();
  const visit = (item: unknown): void => {
    if (Array.isArray(item)) {
      if (seen.has(item)) return;
      seen.add(item);
      for (const entry of item) visit(entry);
      return;
    }
    if (!isPlainRecord(item) || seen.has(item)) return;
    seen.add(item);
    for (const [key, entry] of Object.entries(item)) {
      if (Object.hasOwn(RETIRED_MODE_KEYS, key)) {
        throw new Error(`${owner}: ${key} was renamed to ${RETIRED_MODE_KEYS[key]}`);
      }
      visit(entry);
    }
  };
  visit(value);
}
