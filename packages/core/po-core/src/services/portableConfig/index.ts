import { isMap, isScalar, parse as parseYaml, parseDocument, stringify } from 'yaml';

/**
 * Roots a member's global settings may carry: preferences that mean the same on every host. `person` is the
 * member's own profile; hosts read it for that person and never merge it into host config.
 */
const PORTABLE_ROOTS: readonly string[] = ['modes', 'subagents', 'web', 'native', 'person'];
/** A tier names no machine-local model, so `models.defaultTier` travels while the rest of `models` stays host-only. */
const PORTABLE_PATHS: readonly (readonly string[])[] = [
  ['voice', 'language'],
  ['models', 'defaultTier'],
];
const MODEL_TIER_NAMES: readonly string[] = ['fast', 'standard', 'strong'];
/** Machine-local values under a portable root. */
const NON_PORTABLE_PATHS: readonly (readonly string[])[] = [
  ['modes', 'planning', 'plansDirectory'],
  ['web', 'port'],
  ['web', 'headlessPort'],
];

function startsWith(keyPath: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length <= keyPath.length && prefix.every((segment, index) => keyPath[index] === segment);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function leafKeyPaths(value: unknown, prefix: readonly string[]): string[][] {
  if (!isPlainRecord(value) || Object.keys(value).length === 0) return prefix.length > 0 ? [[...prefix]] : [];
  return Object.entries(value).flatMap(([key, child]) => leafKeyPaths(child, [...prefix, key]));
}

/**
 * Whether a config key may live in the global (org member) tier. Host-only roots such as
 * `computerUse`, `editor`, `browse`, `ios` and `voice.adapters` never travel: their values name a machine.
 */
export function isPortableConfigKey(keyPath: readonly string[]): boolean {
  if (keyPath.length === 0 || NON_PORTABLE_PATHS.some((prefix) => startsWith(keyPath, prefix))) return false;
  return PORTABLE_ROOTS.includes(keyPath[0]!) || PORTABLE_PATHS.some((prefix) => startsWith(keyPath, prefix));
}

/** Dotted leaf keys of a raw config document that may not be global. A list is one leaf. */
export function nonPortableConfigKeys(document: unknown): string[] {
  return leafKeyPaths(document, [])
    .filter((keyPath) => !isPortableConfigKey(keyPath))
    .map((keyPath) => keyPath.join('.'));
}

/**
 * The non-portable keys of a global settings document given as YAML text. Throws when the text is not
 * YAML or not a mapping. Field values are validated by po-config when a host reads the layer.
 */
export function nonPortableConfigYaml(content: string): string[] {
  return nonPortableConfigKeys(globalSettingsDocument(content));
}

/** The `person` text fields a member may set, with the limits every host save enforces. */
export const PERSON_FIELD_LIMITS: Readonly<Record<string, number>> = {
  name: 80,
  role: 120,
  objective: 240,
  aboutMe: 400,
};

/**
 * Dotted keys of a global settings document whose values a host would drop or cut: `person` fields that are
 * unknown, not text, or too long, a `voice.language` that is not text, and a `models.defaultTier` that is not a tier. Throws like nonPortableConfigYaml.
 */
export function invalidPortableConfigValues(content: string): string[] {
  const document = globalSettingsDocument(content);
  const invalid: string[] = [];
  for (const root of ['modes', 'subagents', 'web', 'native', 'voice']) {
    if (document[root] !== undefined && !isPlainRecord(document[root])) invalid.push(root);
  }
  const person = document.person;
  if (person !== undefined && person !== null) {
    if (!isPlainRecord(person)) invalid.push('person');
    else
      for (const [field, value] of Object.entries(person)) {
        const limit = Object.hasOwn(PERSON_FIELD_LIMITS, field) ? PERSON_FIELD_LIMITS[field] : undefined;
        if (limit === undefined || typeof value !== 'string' || value.length > limit) invalid.push(`person.${field}`);
      }
  }
  const voice = document.voice;
  if (isPlainRecord(voice) && voice.language !== undefined && typeof voice.language !== 'string')
    invalid.push('voice.language');
  const models = document.models;
  if (
    isPlainRecord(models) &&
    models.defaultTier !== undefined &&
    (typeof models.defaultTier !== 'string' || !MODEL_TIER_NAMES.includes(models.defaultTier))
  )
    invalid.push('models.defaultTier');
  return invalid;
}

/**
 * The global settings text with only its top-level `person` block replaced, or removed when `person` is null.
 * Every other byte is kept, so a My profile save never reformats keys the member wrote by hand. Throws like
 * nonPortableConfigYaml.
 */
export function withPersonBlock(content: string, person: Readonly<Record<string, string>> | null): string {
  globalSettingsDocument(content);
  const block = person === null ? '' : stringify({ person });
  if (person !== null) readPersonBlock(block);
  const document = parseDocument(content);
  const root = document.contents;
  if (isMap(root) && root.flow) {
    // Refuse rather than reformat unrelated keys or comments in a flow mapping.
    throw new Error('Edit the person block in Global settings for flow-style documents');
  }
  const pair = isMap(root) ? root.items.find((item) => isScalar(item.key) && item.key.value === 'person') : undefined;
  if (!pair) {
    if (!block) return content;
    return content.length === 0 || content.endsWith('\n') ? content + block : `${content}\n${block}`;
  }
  const start = (pair.key as { range: [number, number, number] }).range[0];
  let end = (pair.value as { range?: [number, number, number] } | null)?.range?.[2] ?? start;
  if (content[end - 1] !== '\n') {
    const lineEnd = content.indexOf('\n', end);
    end = lineEnd === -1 ? content.length : lineEnd + 1;
  }
  return content.slice(0, start) + block + content.slice(end);
}

/** Reads a member profile without turning a missing block into an explicit empty profile. */
export function readPersonBlock(content: string): Record<string, string> | undefined {
  const person = globalSettingsDocument(content).person;
  if (person === undefined || person === null) return undefined;
  if (!isPlainRecord(person)) throw new Error('Invalid person block');
  const result: Record<string, string> = {};
  for (const [field, value] of Object.entries(person)) {
    if (!Object.hasOwn(PERSON_FIELD_LIMITS, field) || typeof value !== 'string')
      throw new Error('Invalid person field');
    result[field] = value;
  }
  return result;
}

function globalSettingsDocument(content: string): Record<string, unknown> {
  const document: unknown = parseYaml(content) ?? {};
  if (!isPlainRecord(document)) throw new Error('Global settings must be a YAML mapping');
  return document;
}
