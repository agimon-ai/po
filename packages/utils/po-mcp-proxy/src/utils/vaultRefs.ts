/**
 * `${vault:NAME}` references in MCP server configuration.
 *
 * References are resolved at connect time only, on a copy of the configuration, so
 * configuration hashes, caches and anything written to disk only ever see the
 * reference. They are allowed in header values, env values and `bearerToken`, and
 * rejected everywhere a resolved value could leak into a URL, a process listing or a
 * path.
 */

import type { McpSecretTarget } from '../types';

/** Error message for every reference failure. Never carries a name or a value. */
export const VAULT_REF_ERROR_MESSAGE = 'MCP secret reference could not be resolved.';

const VAULT_REF_PATTERN = /\$\{vault:([A-Za-z0-9._-]{1,64})\}/g;
const VAULT_REF_MARKER = '${vault:';

export type VaultSecretResolver = (target: McpSecretTarget) => Promise<string | undefined>;

/** The target fields the resolver fills per reference. */
type VaultRefTarget = Omit<McpSecretTarget, 'name'>;

/** One generic error for every reference failure, so no name or value reaches a log. */
export function vaultRefError(): Error {
  return new Error(VAULT_REF_ERROR_MESSAGE);
}

/** True when the text mentions a vault reference, well formed or not. */
export function hasVaultRef(value: unknown): boolean {
  return typeof value === 'string' && value.includes(VAULT_REF_MARKER);
}

/** True when any value in a header or env record mentions a vault reference. */
export function recordHasVaultRef(record: Readonly<Record<string, string>> | undefined): boolean {
  return Object.values(record ?? {}).some(hasVaultRef);
}

/**
 * Reject references in fields that must never carry a secret (`url`, `command`, `args`, `cwd`).
 * @throws The generic reference error when any value mentions a reference
 */
export function assertNoVaultRefs(values: ReadonlyArray<unknown>): void {
  if (values.some(hasVaultRef)) throw vaultRefError();
}

/**
 * Replace every reference in one value.
 * @param value - A header value, env value or bearer token
 * @param target - Where the value sits; the reference name is added per match
 * @param resolveSecret - Host resolver; absent means every reference fails
 * @returns The value with references replaced, or the same value when it has none
 * @throws The generic reference error on a malformed reference, a missing resolver, or a miss
 */
export async function resolveVaultRefs(
  value: string,
  target: VaultRefTarget,
  resolveSecret: VaultSecretResolver | undefined,
): Promise<string> {
  if (!hasVaultRef(value)) return value;
  if (value.replace(VAULT_REF_PATTERN, '').includes(VAULT_REF_MARKER)) throw vaultRefError();
  if (!resolveSecret) throw vaultRefError();
  const names = Array.from(value.matchAll(VAULT_REF_PATTERN), (match) => match[1] as string);
  const resolved = new Map<string, string>();
  for (const name of names) {
    if (resolved.has(name)) continue;
    let secret: string | undefined;
    try {
      secret = await resolveSecret({ ...target, name });
    } catch {
      throw vaultRefError();
    }
    target.signal?.throwIfAborted();
    if (typeof secret !== 'string') throw vaultRefError();
    resolved.set(name, secret);
  }
  return value.replace(VAULT_REF_PATTERN, (_match, name: string) => resolved.get(name) as string);
}

/**
 * Resolve every reference in a header or env record.
 * @returns A new record, or the same record when nothing referenced the vault
 */
export async function resolveVaultRefRecord(
  record: Readonly<Record<string, string>> | undefined,
  target: Omit<VaultRefTarget, 'key'>,
  resolveSecret: VaultSecretResolver | undefined,
): Promise<Record<string, string> | undefined> {
  if (!record || !recordHasVaultRef(record)) return record ? { ...record } : undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    out[key] = await resolveVaultRefs(value, { ...target, key }, resolveSecret);
  }
  return out;
}
