import { VAULT_KEY_MAX_LENGTH, VAULT_NAMESPACE_PATTERN, VAULT_VALUE_MAX_BYTES } from '../../constants/vault';
import { VaultError } from '../../dataTypes/VaultError';
import type { VaultValue } from '../vault/type';

/** Wraps any non-vault failure, typically sqlite, as `unavailable`, dropping its message. */
export function asVaultError(error: unknown): VaultError {
  return error instanceof VaultError ? error : new VaultError({ code: 'unavailable' });
}

// oxlint-disable-next-line no-control-regex -- the rule is exactly "no control characters"
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;

// The old namespace grammar excludes @ and :, so an existing entry cannot alias an override.
const SCOPED_NAMESPACE = /^@([A-Za-z0-9_-]{1,128}):([a-z][a-z0-9.-]{0,63})$/u;

export function vaultAddress(environmentId: string, namespace: string, key: string) {
  if (typeof environmentId !== 'string' || typeof namespace !== 'string' || !VAULT_NAMESPACE_PATTERN.test(namespace))
    throw new VaultError({ code: 'invalid' });
  const physical = environmentId === 'default' ? namespace : '@' + environmentId + ':' + namespace;
  assertEntryName(physical, key);
  return { namespace: physical, key };
}

export function vaultSource(namespace: string) {
  if (VAULT_NAMESPACE_PATTERN.test(namespace)) return { environmentId: 'default', namespace };
  const match = SCOPED_NAMESPACE.exec(namespace);
  if (!match || match[1] === 'default') throw new VaultError({ code: 'invalid' });
  return { environmentId: match[1]!, namespace: match[2]! };
}

export function assertEntryName(namespace: unknown, key: unknown): void {
  if (typeof namespace !== 'string') throw new VaultError({ code: 'invalid' });
  vaultSource(namespace);
  if (typeof key !== 'string' || key.length === 0 || key.length > VAULT_KEY_MAX_LENGTH || CONTROL_CHARACTERS.test(key))
    throw new VaultError({ code: 'invalid' });
}

export function assertRevision(revision: unknown): void {
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1)
    throw new VaultError({ code: 'invalid' });
}

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function assertJsonValue(value: unknown, seen: Set<object>): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new VaultError({ code: 'invalid' });
    return;
  }
  if (typeof value !== 'object' || seen.has(value)) throw new VaultError({ code: 'invalid' });
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertJsonValue(item, seen);
  } else {
    if (!isPlainObject(value)) throw new VaultError({ code: 'invalid' });
    for (const item of Object.values(value)) assertJsonValue(item, seen);
  }
  seen.delete(value);
}

/** The stored plaintext of a value: JSON, at most 64 KiB of UTF-8. */
export function serializeValue(value: VaultValue): string {
  assertJsonValue(value, new Set());
  const text = JSON.stringify(value);
  if (new TextEncoder().encode(text).length > VAULT_VALUE_MAX_BYTES) throw new VaultError({ code: 'invalid' });
  return text;
}
