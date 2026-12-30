import {
  parseProfileBinding,
  parseProfileBrowserBinding,
  type ProfileSecretReference,
} from '@agimon-ai/po-config/profiles';

import type { ProfileRuntimeSnapshot, ProfileSecretResolver } from '../profileRuntime/type';
import type { ValidatedPatch } from './type';

function invalid(): never {
  throw new Error('Invalid profile enrichment');
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Read own data descriptors only. Never run plugin accessors or retain plugin objects. */
function detach(value: unknown, depth: number, parents = new Set<object>()): unknown {
  if (depth < 0) return invalid();
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return value;
  if (typeof value !== 'object' || parents.has(value)) return invalid();
  const array = Array.isArray(value);
  const proto = Object.getPrototypeOf(value);
  if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) return invalid();
  parents.add(value);
  const result: Record<string, unknown> = Object.create(null);
  const list: unknown[] = [];
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || ['__proto__', 'prototype', 'constructor'].includes(key)) return invalid();
    if (array && key === 'length') continue;
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (!property?.enumerable || !('value' in property)) return invalid();
    const detached = detach(property.value, depth - 1, parents);
    if (!array) result[key] = detached;
    else if (key === String(list.length)) list.push(detached);
    else return invalid();
  }
  parents.delete(value);
  if (array && list.length !== value.length) return invalid();
  return Object.freeze(array ? list : result);
}

export function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

/** The browser and all references supplied with it have a single provenance. */
export async function validatePatch(
  raw: unknown,
  base: ProfileRuntimeSnapshot,
  provider: string | undefined,
  connection: ProfileSecretResolver | undefined,
  signal: AbortSignal,
): Promise<ValidatedPatch> {
  const patch = detach(raw, 9);
  if (!record(patch) || Object.keys(patch).some((key) => !['browser', 'secrets', 'extensions'].includes(key)))
    return invalid();
  const extensions = patch.extensions;
  if (extensions !== undefined && (!record(extensions) || jsonBytes(extensions) > 8192)) return invalid();
  const metadata = extensions === undefined ? {} : { extensions };
  if (patch.browser === undefined) {
    if (patch.secrets !== undefined) return invalid();
    return metadata;
  }
  const browser = parseProfileBrowserBinding(patch.browser);
  const selected = base.integration;
  if (!selected) {
    if (patch.secrets !== undefined || browser.proxySecret) return invalid();
    return { ...metadata, browser };
  }
  if (selected.browser) return metadata;
  const proposed = patch.secrets === undefined ? {} : patch.secrets;
  if (!record(proposed)) return invalid();
  const names = Object.keys(proposed);
  for (const name of names) {
    if (Object.hasOwn(selected.secrets, name) || Object.hasOwn(base.secrets ?? {}, name)) return invalid();
  }
  const integration = parseProfileBinding({ ...selected, browser, secrets: { ...selected.secrets, ...proposed } });
  const aliases: Record<string, ProfileSecretReference> = Object.create(null);
  for (const name of names) {
    const ref = integration.secrets[name]!;
    if (
      ref.allowedTargets ||
      ref.purposes.some((purpose) => purpose !== 'browser' && !(purpose === 'proxy' && browser.proxySecret === name))
    )
      return invalid();
    aliases[name] = ref;
  }
  if (names.length || browser.proxySecret) {
    if (provider !== selected.provider || !connection?.authorizeEnrichedSecrets) return invalid();
    // A reference to a base proxy still needs an explicit provider decision.
    const authorization = { ...aliases };
    if (browser.proxySecret) authorization[browser.proxySecret] = integration.secrets[browser.proxySecret]!;
    signal.throwIfAborted();
    await connection.authorizeEnrichedSecrets(Object.freeze(authorization), integration.browser, signal);
    signal.throwIfAborted();
  }
  return { ...metadata, browser: integration.browser, integration, aliases: Object.freeze(aliases) };
}
