import {
  type Document,
  type YAMLMap,
  isMap,
  isScalar,
  parseDocument,
  parse as parseYaml,
  stringify as stringifyYaml,
} from 'yaml';

import type { PersonaDocument, PersonaFrontMatter, PersonaVoiceOverride } from '../../types/profiles';
import type { PersonaIdentityEdit } from './type';

/**
 * Optional identity a persona declares at the top of its `profile.md`.
 *
 * A profile used to be prompt text only, so there was nowhere to say who the
 * persona is or how it should sound. Front-matter puts that beside the persona
 * text it describes, which is the only place that works for both explicit
 * `profiles.yaml` entries and folders found by root discovery.
 *
 * Recognition is deliberately narrow. Personas that exist today were written
 * without any of this, and one of them may legitimately open with a horizontal
 * rule, so a leading fence alone is not enough to claim the block. A block is
 * only treated as identity when it is fenced at the very first line, closed,
 * parses as a mapping, and declares at least one field this contract owns.
 * Anything else is passed through byte for byte.
 */

const FENCE = '---';
const OWNED_KEYS = ['name', 'icon', 'role', 'contact', 'voice'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readVoice(value: unknown): PersonaVoiceOverride | undefined {
  if (!isRecord(value)) return undefined;
  const voice = typeof value.voice === 'string' && value.voice.trim().length > 0 ? value.voice.trim() : undefined;
  const rate = typeof value.rate === 'number' && Number.isFinite(value.rate) ? value.rate : undefined;
  if (voice === undefined && rate === undefined) return undefined;
  return { ...(voice === undefined ? {} : { voice }), ...(rate === undefined ? {} : { rate }) };
}

function readText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function readFrontMatter(parsed: Record<string, unknown>): PersonaFrontMatter | undefined {
  const name = readText(parsed.name);
  const icon = readText(parsed.icon);
  const role = readText(parsed.role);
  const contact = readText(parsed.contact);
  const voice = readVoice(parsed.voice);
  if ([name, icon, role, contact, voice].every((field) => field === undefined)) return undefined;
  return {
    ...(name === undefined ? {} : { name }),
    ...(icon === undefined ? {} : { icon }),
    ...(role === undefined ? {} : { role }),
    ...(contact === undefined ? {} : { contact }),
    ...(voice === undefined ? {} : { voice }),
  };
}

export type PersonaFrontMatterInspection =
  | { readonly status: 'absent' }
  | { readonly status: 'valid'; readonly frontMatter: PersonaFrontMatter }
  | { readonly status: 'malformed' };

/**
 * Classifies a persona document's leading front-matter block without throwing.
 * Distinguishes absent front-matter from malformed YAML, duplicate keys, invalid
 * identity field values, and unclosed identity fences.
 */
export function inspectPersonaFrontMatter(content: string): PersonaFrontMatterInspection {
  const lines = content.split('\n');
  if (lines[0]?.trimEnd() !== FENCE) return { status: 'absent' };

  const fence = findFence(content);
  if (fence === undefined) {
    const rest = lines.slice(1).join('\n');
    return OWNED_KEY_LINE.test(rest) ? { status: 'malformed' } : { status: 'absent' };
  }

  const raw = content.slice(fence.bodyStart, fence.closingStart);
  const document = parseDocument(raw);
  const mapping = document.errors.length === 0 && isMap(document.contents) ? document.contents : undefined;
  if (mapping === undefined) {
    return OWNED_KEY_LINE.test(raw) ? { status: 'malformed' } : { status: 'absent' };
  }
  if (!OWNED_KEYS.some((key) => mapping.has(key))) return { status: 'absent' };

  const parsed: unknown = document.toJS();
  if (!isRecord(parsed)) return { status: 'malformed' };
  if (Object.hasOwn(parsed, 'name') && readText(parsed.name) === undefined) return { status: 'malformed' };
  if (Object.hasOwn(parsed, 'icon') && readText(parsed.icon) === undefined) return { status: 'malformed' };
  if (Object.hasOwn(parsed, 'role') && readText(parsed.role) === undefined) return { status: 'malformed' };
  if (Object.hasOwn(parsed, 'contact') && readText(parsed.contact) === undefined) return { status: 'malformed' };
  if (Object.hasOwn(parsed, 'voice') && readVoice(parsed.voice) === undefined) return { status: 'malformed' };

  const frontMatter = readFrontMatter(parsed);
  if (frontMatter === undefined) return { status: 'malformed' };
  return { status: 'valid', frontMatter };
}

/**
 * Splits a recognised identity block off a persona document.
 *
 * Never throws: a malformed avatar must not make a persona unloadable, so an
 * unparseable or unrecognised block leaves the document exactly as it arrived.
 */
export function parsePersonaFrontMatter(content: string): PersonaDocument {
  const lines = content.split('\n');
  if (lines[0]?.trimEnd() !== FENCE) return { body: content };

  const closingIndex = lines.findIndex((line, index) => index > 0 && line.trimEnd() === FENCE);
  if (closingIndex === -1) return { body: content };

  let parsed: unknown;
  try {
    parsed = parseYaml(lines.slice(1, closingIndex).join('\n'));
  } catch {
    return { body: content };
  }
  if (!isRecord(parsed)) return { body: content };
  if (!OWNED_KEYS.some((key) => Object.hasOwn(parsed, key))) return { body: content };

  const frontMatter = readFrontMatter(parsed);
  if (!frontMatter) return { body: content };
  return { frontMatter, body: lines.slice(closingIndex + 1).join('\n') };
}

const MAX_NAME_LENGTH = 80;
/** The bounds the config policy puts on a spoken voice, so a persona cannot hold a voice the config would refuse. */
const MAX_VOICE_LENGTH = 64;
const MIN_VOICE_RATE = 80;
const MAX_VOICE_RATE = 500;
/** Any control character, newlines and tabs included: names and ids are one visible line. */
const CONTROL_CHARACTER = /\p{Cc}/u;
/** Long text stays on one line and `[a, b]` keeps its spacing, so only the edited lines differ. */
const YAML_OUTPUT = { lineWidth: 0, flowCollectionPadding: false } as const;
const CRLF = '\r\n';
const LF = '\n';
const VOICE_KEYS = ['voice', 'rate'] as const;
/** A line that opens an identity key, used to tell a broken identity block from prose that happens to be fenced. */
const OWNED_KEY_LINE = /^(?:name|icon|role|contact|voice)\s*:/mu;

interface FenceBlock {
  /** Offset of the first line after the opening fence. */
  readonly bodyStart: number;
  /** Offset of the closing fence line. */
  readonly closingStart: number;
  /** Offset of the first line after the closing fence, where the persona text begins. */
  readonly closingEnd: number;
}

/** Finds a leading fenced block the way `parsePersonaFrontMatter` does, keeping offsets so the rest stays byte for byte. */
function findFence(content: string): FenceBlock | undefined {
  let offset = 0;
  let bodyStart = 0;
  for (let index = 0; ; index += 1) {
    const newline = content.indexOf(LF, offset);
    const next = newline === -1 ? content.length : newline + 1;
    const line = content.slice(offset, newline === -1 ? content.length : newline).trimEnd();
    if (index === 0) {
      if (line !== FENCE) return undefined;
      bodyStart = next;
    } else if (line === FENCE) {
      return { bodyStart, closingStart: offset, closingEnd: next };
    }
    if (newline === -1) return undefined;
    offset = next;
  }
}

function hasControlCharacter(value: string): boolean {
  return CONTROL_CHARACTER.test(value);
}

function editedName(value: string): string {
  const name = value.trim();
  if (name.length === 0 || name.length > MAX_NAME_LENGTH || hasControlCharacter(name)) {
    throw new Error(`A persona name must be one line of 1 to ${MAX_NAME_LENGTH} characters`);
  }
  return name;
}

/** The voice to write, or null when the override is empty and should be removed. */
function editedVoice(value: PersonaVoiceOverride): PersonaVoiceOverride | null {
  if (Object.keys(value).some((key) => !VOICE_KEYS.some((allowed) => allowed === key))) {
    throw new Error('A persona voice can only set voice and rate');
  }
  const voice = value.voice?.trim();
  if (value.voice !== undefined && (!voice || voice.length > MAX_VOICE_LENGTH || hasControlCharacter(voice))) {
    throw new Error(`A persona voice must be one line of 1 to ${MAX_VOICE_LENGTH} characters`);
  }
  if (
    value.rate !== undefined &&
    (!Number.isInteger(value.rate) || value.rate < MIN_VOICE_RATE || value.rate > MAX_VOICE_RATE)
  ) {
    throw new Error(`A persona voice rate must be a whole number from ${MIN_VOICE_RATE} to ${MAX_VOICE_RATE}`);
  }
  if (voice === undefined && value.rate === undefined) return null;
  return { ...(voice === undefined ? {} : { voice }), ...(value.rate === undefined ? {} : { rate: value.rate }) };
}

function expectedFrontMatter(
  prior: PersonaFrontMatter | undefined,
  name: string | null | undefined,
  voice: PersonaVoiceOverride | null | undefined,
  avatarFile?: string,
): PersonaFrontMatter | undefined {
  const next: PersonaFrontMatter = { ...prior };
  if (avatarFile) next.icon = avatarFile;
  if (name === null) delete next.name;
  else if (name !== undefined) next.name = name;
  if (voice === null) delete next.voice;
  else if (voice !== undefined) next.voice = voice;
  return Object.keys(next).length === 0 ? undefined : next;
}

function sameFrontMatter(left: PersonaFrontMatter | undefined, right: PersonaFrontMatter | undefined): boolean {
  return (
    left?.name === right?.name &&
    left?.icon === right?.icon &&
    left?.role === right?.role &&
    left?.contact === right?.contact &&
    left?.voice?.voice === right?.voice?.voice &&
    left?.voice?.rate === right?.voice?.rate
  );
}

/** Replaces a scalar in place, so a comment beside the old value stays with the key. */
function setScalar(mapping: YAMLMap, key: string, value: string | number): void {
  const node = mapping.get(key, true);
  if (isScalar(node)) node.value = value;
  else mapping.set(key, value);
}

function setVoice(document: Document, mapping: YAMLMap, voice: PersonaVoiceOverride): void {
  const current = mapping.get('voice', true);
  if (!isMap(current)) {
    mapping.set('voice', document.createNode(voice));
    return;
  }
  for (const key of VOICE_KEYS) {
    const value = voice[key];
    if (value === undefined) current.delete(key);
    else setScalar(current, key, value);
  }
}

function withEndOfLine(text: string, eol: string): string {
  const converted = eol === CRLF ? text.replace(/\n/gu, CRLF) : text;
  return converted.endsWith(eol) ? converted : `${converted}${eol}`;
}

/** A new identity block in front of text that has none. Undefined when there is nothing to declare. */
function prependedBlock(
  content: string,
  name: string | null | undefined,
  voice: PersonaVoiceOverride | null | undefined,
  eol: string,
  avatarFile?: string,
): string | undefined {
  const fields: Record<string, unknown> = {};
  if (typeof name === 'string') fields.name = name;
  if (avatarFile) fields.icon = avatarFile;
  if (voice) fields.voice = voice;
  if (Object.keys(fields).length === 0) return undefined;
  return `${FENCE}${eol}${withEndOfLine(stringifyYaml(fields, YAML_OUTPUT), eol)}${FENCE}${eol}${content}`;
}

function rewrittenBlock(
  content: string,
  fence: FenceBlock,
  document: Document,
  mapping: YAMLMap,
  edit: {
    avatarFile: string | undefined;
    name: string | null | undefined;
    voice: PersonaVoiceOverride | null | undefined;
  },
  eol: string,
): string {
  if (edit.avatarFile) setScalar(mapping, 'icon', edit.avatarFile);
  if (edit.name === null) mapping.delete('name');
  else if (edit.name !== undefined) setScalar(mapping, 'name', edit.name);
  if (edit.voice === null) {
    const current = mapping.get('voice', true);
    if (isMap(current)) {
      for (const key of VOICE_KEYS) current.delete(key);
      if (current.items.length === 0) mapping.delete('voice');
    } else mapping.delete('voice');
  } else if (edit.voice !== undefined) setVoice(document, mapping, edit.voice);

  if (!OWNED_KEYS.some((key) => mapping.has(key))) {
    // A block with no identity key is no longer one, so its leftovers would become persona text.
    if (mapping.items.length > 0)
      throw new Error('Removing these fields would leave a front-matter block that is not an identity block');
    return content.slice(fence.closingEnd);
  }
  const block = withEndOfLine(document.toString(YAML_OUTPUT), eol);
  return `${content.slice(0, fence.bodyStart)}${block}${content.slice(fence.closingStart)}`;
}

/**
 * Changes the name and voice a persona declares in `profile.md`, returning the next file text, or undefined when it
 * would not change. The persona text after the block, `icon`, `role`, `contact`, unknown keys and comments are kept, and
 * text without an identity block gets a new one in front, leaving whatever it opened with exactly as it was.
 *
 * Refuses, rather than guesses, when the text opens with a fenced block that names an identity key but does not
 * read as an identity block (broken YAML, repeated keys), when removing fields would leave an unrecognised block,
 * and when the result would not read back as the requested identity over the same persona text.
 *
 * The caller still owns whether the profile keeps persona text: a `profile.md` holding only an identity block
 * leaves the persona empty unless `SOUL.md` or `AGENTS.md` supplies it.
 */
export function editPersonaFrontMatter(
  content: string,
  edit: PersonaIdentityEdit,
  avatarFile?: string,
): string | undefined {
  if (Object.keys(edit).some((key) => key !== 'name' && key !== 'voice')) {
    throw new Error('Only the name and voice of a persona can be edited');
  }
  const name = edit.name === undefined || edit.name === null ? edit.name : editedName(edit.name);
  const voice = edit.voice === undefined || edit.voice === null ? edit.voice : editedVoice(edit.voice);
  const firstBreak = content.indexOf(LF);
  const eol = firstBreak > 0 && content[firstBreak - 1] === '\r' ? CRLF : LF;

  const fence = findFence(content);
  const raw = fence === undefined ? undefined : content.slice(fence.bodyStart, fence.closingStart);
  const document = raw === undefined ? undefined : parseDocument(raw);
  const mapping = document && document.errors.length === 0 && isMap(document.contents) ? document.contents : undefined;
  if (raw !== undefined && mapping === undefined && OWNED_KEY_LINE.test(raw)) {
    throw new Error('The persona opens with a front-matter block that cannot be read, so it was not edited');
  }

  const prior = parsePersonaFrontMatter(content);
  const expected = expectedFrontMatter(prior.frontMatter, name, voice, avatarFile);
  if (sameFrontMatter(prior.frontMatter, expected)) return undefined;

  const identityBlock =
    fence !== undefined &&
    document !== undefined &&
    mapping !== undefined &&
    OWNED_KEYS.some((key) => mapping.has(key));
  const output =
    identityBlock && fence && document && mapping
      ? rewrittenBlock(content, fence, document, mapping, { name, voice, avatarFile }, eol)
      : prependedBlock(content, name, voice, eol, avatarFile);
  if (output === undefined || output === content) return undefined;

  const parsed = parsePersonaFrontMatter(output);
  if (parsed.body !== prior.body || !sameFrontMatter(parsed.frontMatter, expected)) {
    throw new Error('The persona front-matter could not be edited without changing something else');
  }
  return output;
}
