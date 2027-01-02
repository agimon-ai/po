import { isTimeZone } from '@agimon-ai/po-core/personTimeZone';
import { type Document, YAMLMap, isMap, isScalar, isSeq, parseDocument, parse as parseYaml } from 'yaml';

import type { ConfigPath } from '../../types/configPath';
import {
  PROFILE_SIDECAR_FILE,
  SIDECAR_VERSION,
  generateProfileId,
  isProfileId,
  parseProfileExternal,
  parseProfileLayer,
  parseProfileSettings,
  parseProfileSidecar,
} from '../profiles/core';
import type {
  ProfileContentEdit,
  ProfileDefaultEditInput,
  ProfileEntryEditInput,
  ProfileExternalEditInput,
  ProfileSettingsEdit,
  ProfileSidecarEditInput,
  ProfileWakeEdit,
} from './type';

/**
 * One-file text edits for profile configuration. Each function takes the current file text and returns the
 * next text, or undefined when the edit changes nothing, so the caller writes only a real change. Nothing here reads
 * or writes a file: the caller owns confinement, the revision check and the atomic replace.
 *
 * Edits keep comments, key order and every key they were not asked to change. Values are validated by the same
 * parsers the loader uses, the result is parsed again, and anything the edit was not meant to touch must be equal
 * before and after, so a refused edit never produces text. Errors name the profile or file but never echo a value.
 */

const SETTING_KEYS = [
  'preset',
  'domains',
  'instructions',
  'model',
  'thinking',
  'roles',
  'content',
  'wake',
  'timezone',
  'objectives',
  'routines',
] as const;
type SettingKey = (typeof SETTING_KEYS)[number];
const CONTENT_EDIT_KEYS = new Set(['gender', 'channels', 'videoVoice']);
const MAX_DEFAULT_NAME_LENGTH = 128;
const CATALOG_KEYS = ['roots', 'entries'] as const;
/** Any control character, newlines and tabs included: names and ids are one visible line. */
const CONTROL_CHARACTER = /\p{Cc}/u;
/** Long text stays on one line and `[a, b]` keeps its spacing, so only the edited lines differ. */
const YAML_OUTPUT = { lineWidth: 0, flowCollectionPadding: false } as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left)) {
    return (
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((entry, index) => sameValue(entry, right[index]))
    );
  }
  if (!isRecord(left) || !isRecord(right)) return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && sameValue(left[key], right[key]))
  );
}

function hasControlCharacter(value: string): boolean {
  return CONTROL_CHARACTER.test(value);
}

function usesCatalogShape(profiles: Record<string, unknown>): boolean {
  return CATALOG_KEYS.some((key) => Object.hasOwn(profiles, key));
}

function renderedDocument(document: Document): string {
  return document.toString(YAML_OUTPUT);
}

/** Replaces a scalar in place, so a comment beside the old value stays with the key. */
function setScalar(mapping: YAMLMap, key: string, value: string): void {
  const node = mapping.get(key, true);
  if (isScalar(node)) node.value = value;
  else mapping.set(key, value);
}

function writeScalar(mapping: YAMLMap, key: string, value: string | undefined): void {
  if (value === undefined) mapping.delete(key);
  else setScalar(mapping, key, value);
}

function writeWake(document: Document, mapping: YAMLMap, wake: ProfileWakeEdit): void {
  const period = wake.period?.trim();
  const minPeriod = wake.minPeriod?.trim();
  const maxPeriod = wake.maxPeriod?.trim();
  const prompt = wake.prompt?.trim();
  const current = mapping.get('wake', true);
  if (!isMap(current)) {
    mapping.set(
      'wake',
      document.createNode({
        ...(period === undefined ? {} : { period }),
        ...(minPeriod === undefined ? {} : { minPeriod }),
        ...(maxPeriod === undefined ? {} : { maxPeriod }),
        ...(prompt === undefined ? {} : { prompt }),
      }),
    );
    return;
  }
  writeScalar(current, 'period', period);
  writeScalar(current, 'minPeriod', minPeriod);
  writeScalar(current, 'maxPeriod', maxPeriod);
  writeScalar(current, 'prompt', prompt);
  current.delete('fallbackModel');
}

function writeFlowStringList(
  document: Document,
  mapping: YAMLMap,
  key: string,
  values: readonly string[] | undefined,
): void {
  if (values === undefined) {
    mapping.delete(key);
    return;
  }
  const previous = mapping.get(key, true);
  const seq = document.createNode([...values]);
  seq.flow = isSeq(previous) ? previous.flow : true;
  mapping.set(key, seq);
}

function mergeContentEdit(
  name: string,
  currentValue: unknown,
  editValue: ProfileContentEdit | null | undefined,
): Record<string, unknown> | undefined {
  if (editValue === undefined) return isRecord(currentValue) ? currentValue : undefined;
  if (editValue === null) return undefined;
  if (!isRecord(editValue) || Object.keys(editValue).some((key) => !CONTENT_EDIT_KEYS.has(key))) {
    throw new Error(`Profile "${name}" content can only change gender, channels and videoVoice`);
  }
  const merged: Record<string, unknown> = isRecord(currentValue) ? { ...currentValue } : {};
  for (const key of ['gender', 'channels', 'videoVoice'] as const) {
    const nextValue = editValue[key];
    if (nextValue === undefined) continue;
    if (nextValue === null) delete merged[key];
    else merged[key] = nextValue;
  }
  return Object.keys(merged).length === 0 ? undefined : merged;
}

function writeContent(
  document: Document,
  mapping: YAMLMap,
  content: { gender?: string; channels?: string[]; videoVoice?: string } | undefined,
): void {
  if (content === undefined || Object.keys(content).length === 0) {
    mapping.delete('content');
    return;
  }
  const current = mapping.get('content', true);
  if (!isMap(current)) {
    mapping.set('content', document.createNode(content));
    return;
  }
  writeScalar(current, 'gender', content.gender);
  writeFlowStringList(document, current, 'channels', content.channels);
  writeScalar(current, 'videoVoice', content.videoVoice);
}

/** Validates the settings that would result from `edit`, then writes only the keys it names. */
function applySettingsEdit(document: Document, mapping: YAMLMap, name: string, edit: ProfileSettingsEdit): void {
  if (Object.keys(edit).some((key) => !SETTING_KEYS.includes(key as SettingKey))) {
    throw new Error(
      `Profile "${name}" settings can only change preset, domains, instructions, model, thinking, roles, content, wake, timezone, objectives and routines`,
    );
  }
  const current = mapping.toJSON() as Record<string, unknown>;
  const next: Record<string, unknown> = {};
  for (const key of SETTING_KEYS) {
    if (key === 'content') {
      next.content = mergeContentEdit(name, current.content, edit.content);
      continue;
    }
    const value = edit[key];
    next[key] = value === undefined ? current[key] : (value ?? undefined);
  }
  const settings = parseProfileSettings(name, next);
  if (next.timezone !== undefined && !isTimeZone(next.timezone)) {
    throw new Error(`Profile "${name}" timezone must be an IANA zone such as Australia/Sydney`);
  }

  for (const key of ['preset', 'instructions', 'model', 'thinking'] as const) {
    if (edit[key] !== undefined) writeScalar(mapping, key, settings[key]);
  }
  if (edit.timezone !== undefined) writeScalar(mapping, 'timezone', edit.timezone ?? undefined);
  if (edit.routines !== undefined) {
    if (settings.routines === undefined) mapping.delete('routines');
    else mapping.set('routines', document.createNode(settings.routines));
  }
  if (edit.objectives !== undefined) {
    if (settings.objectives === undefined) mapping.delete('objectives');
    else mapping.set('objectives', document.createNode(settings.objectives));
  }
  if (edit.domains !== undefined) writeFlowStringList(document, mapping, 'domains', settings.domains);
  if (edit.roles !== undefined) writeFlowStringList(document, mapping, 'roles', settings.roles);
  if (edit.content !== undefined) writeContent(document, mapping, settings.content);
  if (edit.wake !== undefined) {
    if (edit.wake === null) mapping.delete('wake');
    else writeWake(document, mapping, edit.wake);
  }
}

function editedKeys(edit: ProfileSettingsEdit): SettingKey[] {
  return SETTING_KEYS.filter((key) => edit[key] !== undefined);
}

function withoutKeys(record: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const copy = { ...record };
  for (const key of keys) delete copy[key];
  return copy;
}

function entryRecord(value: unknown, name: string): Record<string, unknown> | undefined {
  if (!isRecord(value) || !isRecord(value.profiles)) return undefined;
  const container = usesCatalogShape(value.profiles) ? value.profiles.entries : value.profiles;
  if (!isRecord(container) || !Object.hasOwn(container, name)) return undefined;
  const entry = container[name];
  return isRecord(entry) ? entry : undefined;
}

/** A copy of the file with the edited keys removed from one entry, to compare what an edit must not change. */
function withoutEntryKeys(value: unknown, name: string, keys: readonly string[]): unknown {
  const copy = structuredClone(value);
  const entry = entryRecord(copy, name);
  if (entry) for (const key of keys) delete entry[key];
  return copy;
}

function entryMapping(document: Document, name: string): YAMLMap {
  const profiles = document.get('profiles', true);
  if (!isMap(profiles)) throw new Error(`Profile "${name}" is not declared in a profiles mapping`);
  const container = CATALOG_KEYS.some((key) => profiles.has(key)) ? profiles.get('entries', true) : profiles;
  const entry = isMap(container) ? container.get(name, true) : undefined;
  if (!isMap(entry)) throw new Error(`Profile "${name}" is not an explicit entry in this file`);
  return entry;
}

/**
 * Applies `edit` to the explicit entry `name` of a profiles.yaml. The entry must already exist: this edits a
 * profile's settings and never declares one. Returns undefined when the settings already hold the requested values.
 */
export function editProfileEntryText(input: ProfileEntryEditInput, path: ConfigPath): string | undefined {
  const { text, filePath, baseDirectory, name, edit } = input;
  const document = parseDocument(text);
  if (document.errors.length > 0) throw new Error(`${filePath} is not valid YAML`);
  parseProfileLayer(path, { filePath, baseDirectory, document: document.toJS() });
  applySettingsEdit(document, entryMapping(document, name), name, edit);

  const output = renderedDocument(document);
  const before: unknown = parseYaml(text);
  const after: unknown = parseYaml(output);
  if (sameValue(before, after)) return undefined;
  parseProfileLayer(path, { filePath, baseDirectory, document: after });

  const keys = editedKeys(edit);
  if (
    !entryRecord(after, name) ||
    !sameValue(withoutEntryKeys(before, name, keys), withoutEntryKeys(after, name, keys))
  ) {
    throw new Error(`Profile "${name}" could not be edited without changing something else`);
  }
  return output;
}

function ensureSidecarV2AndId(document: Document, mapping: YAMLMap, name: string, generateId?: () => string): void {
  const versionNode = mapping.get('version', true);
  if (isScalar(versionNode)) versionNode.value = SIDECAR_VERSION;
  else mapping.set('version', SIDECAR_VERSION);

  if (!mapping.has('id')) {
    const id = (generateId ?? generateProfileId)();
    if (!isProfileId(id)) throw new Error(`Profile "${name}" id must be a valid ULID`);
    const pair = document.createPair('id', id);
    const versionIndex = mapping.items.findIndex((item) => isScalar(item.key) && item.key.value === 'version');
    if (versionIndex >= 0) mapping.items.splice(versionIndex + 1, 0, pair);
    else mapping.items.unshift(pair);
  }
}

/**
 * Applies `edit` to the `profile.yaml` sidecar of a discovered profile, creating it as `version: 2` with an
 * immutable ULID `id` on first write. An existing sidecar that does not parse is never rewritten. Returns undefined
 * when nothing changes.
 */
export function editProfileSidecarText(input: ProfileSidecarEditInput): string | undefined {
  const { text, name, edit, generateId } = input;
  if (text !== undefined) parseProfileSidecar(name, text);
  const source = text ?? `version: ${SIDECAR_VERSION}\n`;
  const document = parseDocument(source);
  if (document.errors.length > 0 || !isMap(document.contents)) {
    throw new Error(`Profile "${name}" ${PROFILE_SIDECAR_FILE} is not valid YAML`);
  }
  applySettingsEdit(document, document.contents, name, edit);

  const before = parseYaml(source) as Record<string, unknown>;
  const afterEdit: unknown = parseYaml(renderedDocument(document));
  if (sameValue(before, afterEdit)) return undefined;

  if (input.preserveIdentity) {
    if (text === undefined || edit.routines === undefined || Object.keys(edit).length !== 1)
      throw new Error('Only existing profile routines can be edited without migrating identity');
  } else ensureSidecarV2AndId(document, document.contents, name, generateId);
  const output = renderedDocument(document);
  const after: unknown = parseYaml(output);
  parseProfileSidecar(name, output);

  const allowedKeys: string[] = [...editedKeys(edit)];
  if (!input.preserveIdentity) {
    if (before.version !== SIDECAR_VERSION) allowedKeys.push('version');
    if (before.id === undefined) allowedKeys.push('id');
  }
  if (!isRecord(after) || !sameValue(withoutKeys(before, allowedKeys), withoutKeys(after, allowedKeys))) {
    throw new Error(`Profile "${name}" ${PROFILE_SIDECAR_FILE} could not be edited without changing something else`);
  }
  return output;
}

/**
 * Applies non-secret `external` provider link updates to a profile's `profile.yaml` sidecar (Po core writes only).
 * Creates a `version: 2` sidecar with an immutable ULID `id` on first write, preserves existing `id`, and returns
 * undefined when nothing changes.
 */
export function editProfileExternalText(input: ProfileExternalEditInput): string | undefined {
  const { text, name, external, generateId } = input;
  if (text !== undefined) parseProfileSidecar(name, text);
  if (!isRecord(external)) throw new Error(`Profile "${name}" external must be a mapping`);

  const source = text ?? `version: ${SIDECAR_VERSION}\n`;
  const document = parseDocument(source);
  if (document.errors.length > 0 || !isMap(document.contents)) {
    throw new Error(`Profile "${name}" ${PROFILE_SIDECAR_FILE} is not valid YAML`);
  }

  const before = parseYaml(source) as Record<string, unknown>;
  const merged: Record<string, unknown> = isRecord(before.external) ? { ...before.external } : {};
  for (const [provider, link] of Object.entries(external)) {
    if (link === null) {
      parseProfileExternal(name, { [provider]: { externalId: 'check', linkedAt: '2026-01-01T00:00:00Z' } });
      delete merged[provider];
    } else {
      merged[provider] = link;
    }
  }
  const validated = Object.keys(merged).length === 0 ? undefined : parseProfileExternal(name, merged);

  if (validated === undefined) {
    document.contents.delete('external');
  } else {
    const existing = document.contents.get('external', true);
    if (isMap(existing)) {
      for (const [provider, link] of Object.entries(external)) {
        if (link === null) existing.delete(provider);
        else existing.set(provider, document.createNode(validated[provider]));
      }
    } else {
      (document.contents as YAMLMap).set('external', document.createNode(validated));
    }
  }

  const afterEdit: unknown = parseYaml(renderedDocument(document));
  if (sameValue(before, afterEdit)) return undefined;

  ensureSidecarV2AndId(document, document.contents, name, generateId);
  const output = renderedDocument(document);
  const after: unknown = parseYaml(output);
  parseProfileSidecar(name, output);

  const allowedKeys: string[] = ['external'];
  if (before.version !== SIDECAR_VERSION) allowedKeys.push('version');
  if (before.id === undefined) allowedKeys.push('id');
  if (!isRecord(after) || !sameValue(withoutKeys(before, allowedKeys), withoutKeys(after, allowedKeys))) {
    throw new Error(`Profile "${name}" ${PROFILE_SIDECAR_FILE} could not be edited without changing something else`);
  }
  return output;
}

function checkedDefaultName(value: string): string {
  const name = value.trim();
  if (name.length === 0 || name.length > MAX_DEFAULT_NAME_LENGTH || hasControlCharacter(name)) {
    throw new Error(`The default profile must be one line of 1 to ${MAX_DEFAULT_NAME_LENGTH} characters`);
  }
  return name;
}

/** The catalog form of a layer without its default, so the rest of a file can be compared across an edit. */
function withoutDefault(value: unknown): unknown {
  if (!isRecord(value) || !isRecord(value.profiles)) return value;
  const profiles = value.profiles;
  const catalog: Record<string, unknown> = usesCatalogShape(profiles) ? { ...profiles } : { entries: profiles };
  delete catalog.defaultProfile;
  return { ...value, profiles: catalog };
}

/**
 * Sets or clears `defaultProfile` in a personal profiles.yaml. A missing or empty file is created in the catalog
 * form, and a flat-form file moves under `entries` so the default can be declared. Whether the named profile exists
 * is the caller's concern: a name a plugin source may still deliver is a valid request. Returns undefined when the
 * file already declares what was asked.
 */
export function editDefaultProfileText(input: ProfileDefaultEditInput, path: ConfigPath): string | undefined {
  const { text, filePath, baseDirectory } = input;
  const profile = input.profile === null ? null : checkedDefaultName(input.profile);
  const document = parseDocument(text ?? '');
  if (document.errors.length > 0) throw new Error(`${filePath} is not valid YAML`);
  const current: unknown = document.toJS();
  const empty = current === null || current === undefined;
  if (!empty) parseProfileLayer(path, { filePath, baseDirectory, document: current });
  if (profile === null && empty) return undefined;

  if (empty) {
    document.set('profiles', document.createNode({ entries: {}, defaultProfile: profile }));
  } else {
    const profiles = document.get('profiles', true);
    if (!isMap(profiles)) throw new Error(`${filePath} must contain a profiles mapping`);
    const catalog = CATALOG_KEYS.some((key) => profiles.has(key));
    if (profile === null) {
      if (!catalog || !profiles.has('defaultProfile')) return undefined;
      profiles.delete('defaultProfile');
    } else if (catalog) {
      setScalar(profiles, 'defaultProfile', profile);
    } else if (profiles.items.length === 0) {
      profiles.set('entries', document.createNode({}));
      profiles.set('defaultProfile', profile);
    } else {
      const wrapped = new YAMLMap<string, unknown>();
      wrapped.set('entries', profiles);
      wrapped.set('defaultProfile', profile);
      document.set('profiles', wrapped);
    }
  }

  const output = renderedDocument(document);
  const after: unknown = parseYaml(output);
  if (sameValue(current, after)) return undefined;
  const layer = parseProfileLayer(path, { filePath, baseDirectory, document: after });
  if (layer.defaultProfile !== (profile ?? undefined)) {
    throw new Error(`${filePath} could not be edited to declare the requested default profile`);
  }
  if (!empty && !sameValue(withoutDefault(current), withoutDefault(after))) {
    throw new Error(`${filePath} could not be edited without changing something else`);
  }
  return output;
}
