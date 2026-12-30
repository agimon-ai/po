import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { McpSecretTarget } from '@agimon-ai/po-mcp-proxy';
import type { McpVault, VaultValue } from '@agimon-ai/po-vault';

import type { McpServerEntry } from '../../types/webMcp';
import type { McpServerAddition, McpServerConfigResult } from '../mcpServerConfig/type';
import type {
  McpSecretBinding,
  McpSecretMiss,
  McpSecretResolverOptions,
  McpSecretWrite,
  McpStoredSecret,
} from './type';

export type McpAdminVault = McpVault & { forTarget?(id: string): Promise<McpVault> };

/** Missing selection means Default. Never substitute Default for an unavailable explicit selection. */
export async function actionVault(
  admin: McpAdminVault | undefined,
  environmentId?: string,
): Promise<McpVault | undefined> {
  if (environmentId === undefined || environmentId === 'default') return admin;
  if (!admin?.forTarget) throw new Error('Environment unavailable.');
  return admin.forTarget(environmentId);
}

/**
 * `${vault:NAME}` secrets for MCP server headers and environment.
 *
 * Each secret is stored per credential scope (user, repository, plugin) and bound to where it may
 * go: a URL origin, or a command with its exact arguments. A secret read for any other destination
 * counts as missing, so editing a server's URL or command never sends an old secret somewhere new.
 */

const SECRET_NAME = /^[A-Za-z0-9._-]{1,64}$/u;
const SLUG_INVALID = /[^A-Za-z0-9._-]/gu;
const MAX_SECRET_VALUE = 4096;
const MAX_SECRET_FIELDS = 64;
const VAULT_REF_MARKER = '${vault:';

export type { McpSecretBinding, McpSecretMiss, McpSecretResolverOptions, McpSecretWrite, McpStoredSecret };

/** `${scope}/${name}`: one secret per name per scope. */
export function mcpSecretVaultKey(scope: string, name: string): string {
  return `${scope}/${name}`;
}

/** The reference written into configuration in place of a secret value. */
export function vaultReference(name: string): string {
  return `\${vault:${name}}`;
}

/** True for a name a `${vault:NAME}` reference accepts. */
export function isSecretName(value: unknown): value is string {
  return typeof value === 'string' && SECRET_NAME.test(value);
}

/** A secret value the vault keeps: one line, at most 4 KiB. */
export function isSecretValue(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_SECRET_VALUE &&
    !/[\r\n\0]/u.test(value) &&
    !value.includes(VAULT_REF_MARKER)
  );
}

/** The sha256 of `JSON.stringify([command, args])`, so a changed argument list reads as a new destination. */
export function argsDigest(command: string, args: readonly string[]): string {
  return sha256(JSON.stringify([command, args]));
}

/** Where a connection is about to send a secret, or undefined when the target names no destination. */
export function secretBindingOf(target: McpSecretMiss): McpSecretBinding | undefined {
  if (target.origin !== undefined) return { origin: target.origin };
  if (target.command !== undefined)
    return { command: target.command, argsDigest: argsDigest(target.command, target.args ?? []) };
  return undefined;
}

function sameBinding(left: McpSecretBinding, right: McpSecretBinding): boolean {
  if ('origin' in left || 'origin' in right)
    return 'origin' in left && 'origin' in right && left.origin === right.origin;
  return left.command === right.command && left.argsDigest === right.argsDigest;
}

function readStoredSecret(value: VaultValue | undefined): McpStoredSecret | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const { value: secret, boundTo } = value;
  if (typeof secret !== 'string' || typeof boundTo !== 'object' || boundTo === null || Array.isArray(boundTo))
    return undefined;
  if (typeof boundTo.origin === 'string') return { value: secret, boundTo: { origin: boundTo.origin } };
  if (typeof boundTo.command === 'string' && typeof boundTo.argsDigest === 'string')
    return { value: secret, boundTo: { command: boundTo.command, argsDigest: boundTo.argsDigest } };
  return undefined;
}

function toMiss(target: McpSecretTarget): McpSecretMiss {
  const { signal: _signal, ...miss } = target;
  return { ...miss, ...(miss.args ? { args: [...miss.args] } : {}) };
}

/**
 * The proxy's `resolveSecret` callback over the vault.
 *
 * A server with no scope (session-only servers) or a host with no vault resolves nothing and
 * records nothing, since there is nowhere to supply the secret. A vault failure propagates, which
 * the proxy turns into its one generic connection error.
 */
export function createSecretResolver(
  options: McpSecretResolverOptions,
): (target: McpSecretTarget) => Promise<string | undefined> {
  return async (target) => {
    const scope = options.scopeOf(target.serverName);
    const vault = options.vault();
    const expected = secretBindingOf(target);
    if (scope === undefined || !vault || !expected || !isSecretName(target.name)) return undefined;
    const key = mcpSecretVaultKey(scope, target.name);
    const record = await vault.secrets.get(key);
    const stored = readStoredSecret(record?.value);
    if (!stored || !sameBinding(stored.boundTo, expected)) {
      options.onMissing?.(toMiss(target));
      return undefined;
    }
    if (record && options.onResolved) options.onResolved(target.serverName, key, secretFingerprint(record));
    return stored.value;
  };
}

/** A replacement record may have the same revision on another holder. */
export function secretFingerprint(record: { revision: number; value: VaultValue }): string {
  return sha256(JSON.stringify([record.revision, record.value]));
}

/** Writes one secret, last write wins. */
export async function storeSecret(vault: McpVault, scope: string, write: McpSecretWrite): Promise<void> {
  const value: McpStoredSecret = { value: write.value, boundTo: write.boundTo };
  await vault.secrets.put(mcpSecretVaultKey(scope, write.name), {
    ...value,
    boundTo: { ...value.boundTo },
  });
}

/**
 * Writes every secret of one add-server request and returns how to undo them.
 *
 * A name that already held a secret is restored on undo rather than deleted, so a failed add never
 * erases a secret another server still references. A failed write undoes the earlier ones before
 * rethrowing.
 */
export async function writeSecrets(
  vault: McpVault,
  scope: string,
  writes: readonly McpSecretWrite[],
): Promise<(cause?: unknown) => Promise<void>> {
  const undo: Array<() => Promise<void>> = [];
  const rollback = async (cause?: unknown) => {
    // Attempt every revision-fenced undo, even when another writer replaced one secret.
    let failed = 0;
    for (const step of undo.reverse()) {
      try {
        await step();
      } catch {
        failed += 1;
      }
    }
    if (failed) throw new Error(`MCP secret rollback incomplete (${failed} failed).`, { cause });
  };
  try {
    for (const write of writes) {
      const key = mcpSecretVaultKey(scope, write.name);
      const previous = await vault.secrets.getOwn(key);
      const stored = await vault.secrets.put(
        key,
        { value: write.value, boundTo: { ...write.boundTo } },
        { expectRevision: previous?.revision ?? null },
      );
      const options = { expectRevision: stored.revision };
      undo.push(() =>
        previous
          ? vault.secrets.put(key, previous.value, options).then(() => undefined)
          : vault.secrets.delete(key, options),
      );
    }
  } catch (error) {
    await rollback(error);
    throw error;
  }
  return rollback;
}

function refuse(error: string): McpServerConfigResult<never> {
  return { ok: false, status: 400, error };
}

function isCredentialOrigin(url: URL): boolean {
  return (
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  );
}

/**
 * Moves the named header or env values of an add-server request into vault writes, leaving
 * `${vault:<server>-<field>}` in the entry. Every field is untrusted input.
 */
export function prepareSecretAddition(
  addition: McpServerAddition,
  secretFields: unknown,
): McpServerConfigResult<{ addition: McpServerAddition; secrets: McpSecretWrite[] }> {
  if (secretFields === undefined) return { ok: true, value: { addition, secrets: [] } };
  if (
    !Array.isArray(secretFields) ||
    secretFields.length > MAX_SECRET_FIELDS ||
    !secretFields.every((field): field is string => typeof field === 'string') ||
    new Set(secretFields).size !== secretFields.length
  )
    return refuse('Name each secret field once.');
  if (secretFields.length === 0) return { ok: true, value: { addition, secrets: [] } };
  const { entry } = addition;
  let boundTo: McpSecretBinding;
  let values: Record<string, string>;
  if ('command' in entry) {
    boundTo = { command: entry.command, argsDigest: argsDigest(entry.command, entry.args) };
    values = { ...entry.env };
  } else {
    const url = new URL(entry.url);
    if (!isCredentialOrigin(url) || url.username || url.password)
      return refuse('A secret is only sent over https, or over plain http to this machine.');
    boundTo = { origin: url.origin };
    values = { ...entry.headers };
  }
  const secrets: McpSecretWrite[] = [];
  for (const field of secretFields) {
    const value = Object.hasOwn(values, field) ? values[field] : undefined;
    if (!isSecretValue(value)) return refuse('Each secret field needs a value you entered.');
    const name = `${addition.name}-${field.replace(SLUG_INVALID, '_')}`;
    if (!isSecretName(name))
      return refuse('Shorten the server or field name so the secret name fits in 64 characters.');
    if (secrets.some((secret) => secret.name === name)) return refuse('Two secret fields map to the same vault name.');
    secrets.push({ name, value, boundTo });
    values[field] = vaultReference(name);
  }
  const next: McpServerEntry =
    'command' in entry
      ? { command: entry.command, args: [...entry.args], env: values }
      : { type: 'http', url: entry.url, headers: values };
  return { ok: true, value: { addition: { name: addition.name, entry: next }, secrets } };
}

const ENV_PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu;
const VAULT_REF = /\$\{vault:([A-Za-z0-9._-]{1,64})\}/gu;
/** Header and env values: the only fields a `${vault:NAME}` reference may sit in. */
const SECRET_FIELDS = ['headers', 'env'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A plugin server's `${VAR}` in a header or env value that the session environment leaves unset
 * becomes `${vault:VAR}`, so Po reads it from Vault under the plugin's own credential scope.
 * Variables the environment sets, and every URL, command and argument, are left as they are.
 */
export function withVaultFallback(
  definition: unknown,
  environment: Readonly<Record<string, string | undefined>>,
): { definition: unknown; changed: boolean } {
  if (!isRecord(definition)) return { definition, changed: false };
  let changed = false;
  const next: Record<string, unknown> = { ...definition };
  for (const field of SECRET_FIELDS) {
    const values = definition[field];
    if (!isRecord(values)) continue;
    next[field] = Object.fromEntries(
      Object.entries(values).map(([key, value]) => {
        if (typeof value !== 'string') return [key, value];
        const rewritten = value.replace(ENV_PLACEHOLDER, (placeholder, name: string) =>
          environment[name] === undefined && isSecretName(name) ? vaultReference(name) : placeholder,
        );
        if (rewritten !== value) changed = true;
        return [key, rewritten];
      }),
    );
  }
  return changed ? { definition: next, changed } : { definition, changed };
}

/** The `${vault:NAME}` names one server definition sends in its header and env values. */
export function vaultRefNames(definition: unknown): string[] {
  if (!isRecord(definition)) return [];
  const names = new Set<string>();
  for (const field of SECRET_FIELDS) {
    const values = definition[field];
    if (!isRecord(values)) continue;
    for (const value of Object.values(values)) {
      if (typeof value === 'string') for (const match of value.matchAll(VAULT_REF)) names.add(match[1]!);
    }
  }
  return [...names];
}

/**
 * Where a definition sends its secrets, as the proxy will see it at connect time: the URL origin,
 * or the command with its arguments. Undefined when either still holds a placeholder, since the
 * destination is then not known before connecting.
 */
export function definitionBinding(definition: unknown): McpSecretBinding | undefined {
  if (!isRecord(definition)) return undefined;
  if (typeof definition.url === 'string') {
    if (definition.url.includes('${')) return undefined;
    try {
      const url = new URL(definition.url);
      return isCredentialOrigin(url) && !url.username && !url.password ? { origin: url.origin } : undefined;
    } catch {
      return undefined;
    }
  }
  if (typeof definition.command !== 'string' || definition.command.includes('${')) return undefined;
  const args = Array.isArray(definition.args) ? definition.args : [];
  if (!args.every((arg): arg is string => typeof arg === 'string' && !arg.includes('${'))) return undefined;
  return { command: definition.command, argsDigest: argsDigest(definition.command, args) };
}

/** The names a server references that Vault cannot answer for that server's destination. */
export async function missingSecretNames(vault: McpVault, scope: string, definition: unknown): Promise<string[]> {
  const names = vaultRefNames(definition);
  const binding = definitionBinding(definition);
  if (!binding) return names;
  const missing: string[] = [];
  for (const name of names) {
    const stored = readStoredSecret((await vault.secrets.get(mcpSecretVaultKey(scope, name)))?.value);
    if (!stored || !sameBinding(stored.boundTo, binding)) missing.push(name);
  }
  return missing;
}
