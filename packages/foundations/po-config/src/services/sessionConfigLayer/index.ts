import type { DeepReadonly, PoConfig } from '../../types/config';
import { isSessionConfigKey, parsePoConfig, valueAtKeyPath } from '../configPolicy';
import type { ConfigEdit } from '../configStore/type';
import type { SessionConfigJournal, SessionConfigOverride, SessionConfigOverrides } from './type';

/** The custom journal entry type holding a session's config overrides. */
export const PO_SESSION_CONFIG_ENTRY_TYPE = 'po-config:session-overrides';
/** Bump whenever `isSessionConfigOverrides` changes what it accepts. */
const SCHEMA_ID = `${PO_SESSION_CONFIG_ENTRY_TYPE}:valid:v1`;
const SOURCE = 'session config overrides';
const MAX_ENTRIES = 64;

export const EMPTY_SESSION_CONFIG_OVERRIDES: SessionConfigOverrides = { version: 1, entries: [] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOverrideValue(value: unknown): value is SessionConfigOverride['value'] {
  return (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    (Array.isArray(value) && value.every((entry) => typeof entry === 'string'))
  );
}

function sameKeyPath(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((segment, index) => segment === right[index]);
}

/** The overrides as a raw config document, ready for the strict parser. */
function overridesDocument(
  entries: readonly (SessionConfigOverride | DeepReadonly<SessionConfigOverride>)[],
): Record<string, unknown> {
  const document: Record<string, unknown> = {};
  for (const { keyPath, value } of entries) {
    let cursor = document;
    for (const segment of keyPath.slice(0, -1)) {
      const next = cursor[segment];
      cursor = isRecord(next) ? next : (cursor[segment] = {});
    }
    cursor[keyPath.at(-1)!] = Array.isArray(value) ? [...value] : value;
  }
  return document;
}

/** Parses the overrides strictly, so a journal entry can never carry a value the config schema rejects. */
function parseOverrides(entries: readonly (SessionConfigOverride | DeepReadonly<SessionConfigOverride>)[]): PoConfig {
  return parsePoConfig(JSON.stringify(overridesDocument(entries)), SOURCE);
}

/** Whether a journal payload is a well-formed, allowlisted, schema-valid overrides entry. */
export function isSessionConfigOverrides(value: unknown): value is SessionConfigOverrides {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.entries) || value.entries.length > MAX_ENTRIES)
    return false;
  const entries = value.entries as unknown[];
  const valid = entries.every(
    (entry) =>
      isRecord(entry) &&
      Array.isArray(entry.keyPath) &&
      entry.keyPath.every((segment) => typeof segment === 'string' && segment.length > 0) &&
      isSessionConfigKey(entry.keyPath as string[]) &&
      isOverrideValue(entry.value),
  );
  if (!valid) return false;
  try {
    parseOverrides(entries as SessionConfigOverride[]);
    return true;
  } catch {
    return false;
  }
}

/** The branch's latest valid overrides, or none when the journal has no entry or cannot answer. */
export async function readSessionConfigOverrides(journal: SessionConfigJournal): Promise<SessionConfigOverrides> {
  const snapshot = await journal.customSnapshot?.(PO_SESSION_CONFIG_ENTRY_TYPE, {
    schemaId: SCHEMA_ID,
    accepts: isSessionConfigOverrides,
  });
  const data = snapshot?.available ? snapshot.entry?.data : undefined;
  return isSessionConfigOverrides(data) ? data : EMPTY_SESSION_CONFIG_OVERRIDES;
}

/**
 * Applies edits to the current overrides: a value replaces that key's override, `undefined` removes it. Throws
 * before anything is journalled when a key is off the allowlist or a value fails the strict schema.
 */
export function editSessionConfigOverrides(
  current: SessionConfigOverrides,
  edits: readonly ConfigEdit[],
): SessionConfigOverrides {
  let entries = [...current.entries];
  for (const { keyPath, value } of edits) {
    if (!isSessionConfigKey(keyPath)) throw new Error(`${keyPath.join('.')} cannot be overridden for one session`);
    entries = entries.filter((entry) => !sameKeyPath(entry.keyPath, keyPath));
    if (value !== undefined) entries.push({ keyPath: [...keyPath], value: Array.isArray(value) ? [...value] : value });
  }
  if (entries.length > MAX_ENTRIES) throw new Error(`A session may override at most ${MAX_ENTRIES} config keys`);
  parseOverrides(entries);
  return { version: 1, entries };
}

/** Journals the overrides; resume and fork read them back through `readSessionConfigOverrides`. */
export async function writeSessionConfigOverrides(
  journal: SessionConfigJournal,
  overrides: SessionConfigOverrides,
): Promise<void> {
  await journal.appendCustomEntry(PO_SESSION_CONFIG_ENTRY_TYPE, overrides);
}

function withValueAt(
  config: Record<string, unknown>,
  keyPath: readonly string[],
  value: unknown,
): Record<string, unknown> {
  const [head, ...rest] = keyPath;
  if (head === undefined) return config;
  if (rest.length === 0) return { ...config, [head]: value };
  const child = config[head];
  return { ...config, [head]: withValueAt(isRecord(child) ? child : {}, rest, value) };
}

/** The effective config with the session's overrides on top, each value as the strict parser normalized it. */
export function applySessionConfigOverrides<T extends PoConfig | DeepReadonly<PoConfig>>(
  config: T,
  overrides: SessionConfigOverrides | DeepReadonly<SessionConfigOverrides>,
): T {
  if (overrides.entries.length === 0) return config;
  const parsed = parseOverrides(overrides.entries);
  let result = config as unknown as Record<string, unknown>;
  for (const { keyPath } of overrides.entries) {
    const value = valueAtKeyPath(parsed, keyPath);
    if (value !== undefined) result = withValueAt(result, keyPath, value);
  }
  return result as unknown as T;
}

/** The override a session holds for one key, if any. */
export function sessionConfigOverrideAt(overrides: SessionConfigOverrides, keyPath: readonly string[]): unknown {
  return overrides.entries.find((entry) => sameKeyPath(entry.keyPath, keyPath))?.value;
}

export type { SessionConfigJournal, SessionConfigOverride, SessionConfigOverrides } from './type';
