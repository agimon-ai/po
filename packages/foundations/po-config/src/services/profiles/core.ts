import type { PoMeasurementMetricRef, PoMeasurementObjectiveRef } from '@agimon-ai/po-core/hubChannel';
import type { PoPeerCapabilityReference } from '@agimon-ai/po-core/hubChannel';
import { MODEL_CHOICE_THINKING_LEVELS, type ModelChoiceThinkingLevel } from '@agimon-ai/po-core/modelTiers';
import { isTimeZone } from '@agimon-ai/po-core/personTimeZone';
import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { PROFILE_ICON_MAX_DATA_URL_LENGTH, PROFILE_ICON_MIME_TYPES } from '@agimon-ai/po-core/profileIdentity';
import { YAMLMap, isMap, isSeq, parseDocument, parse as parseYaml, stringify as stringifyYaml } from 'yaml';

import type { ConfigPath } from '../../types/configPath';
import type {
  PersonaFrontMatter,
  PersonaIdentity,
  PersonaVoiceOverride,
  ProfileContent,
  ProfileExternalLink,
} from '../../types/profiles';
import { parsePersonaFrontMatter } from '../personaFrontMatter';
import { parseBrowserGrants, parseProfileBinding, parseProfileVaultSecrets } from '../profileBinding';
import type { ProfileIntegrationBinding, ProfileVaultSecretReference } from '../profileBinding/type';

/** Files that make up one repository persona, concatenated in this order. */
export const PERSONA_FILES = ['profile.md', 'SOUL.md', 'AGENTS.md'];

/** The persona file that may carry an identity block; the others are prose only. */
export const PERSONA_IDENTITY_FILE = 'profile.md';

/** The persona slot a profile's `instructions` file fills in place of the file of this name. */
export const PERSONA_INSTRUCTIONS_FILE = 'AGENTS.md';

export interface AgentProfile {
  /** Immutable ULID assigned once on first write. Absent on profiles that have never been written. */
  id?: string;
  name: string;
  /** Directory relative to personaRoot, which remains the persona source. */
  persona: string;
  /**
   * Root the persona path resolves against: the repository root for a
   * repository profile, the global `.po` directory for a global one.
   */
  personaRoot: string;
  /** Environment defaults. Values already exported by the caller win. */
  env: Record<string, string>;
  /** Nonsecret integration metadata. Resolved secrets never enter profile environment. */
  integration?: ProfileIntegrationBinding;
  /** Explicit, scoped vault aliases. No resolved values. */
  secrets?: Readonly<Record<string, ProfileVaultSecretReference>>;
  /** The person's IANA zone, such as `Australia/Sydney`. It wins over the zone of the device they write from. */
  timezone?: string;
  /** Display name, avatar, role and contact from the persona's own front-matter; a source's contact wins. */
  identity?: PersonaIdentity;
  /** Narrowly scoped TTS override declared alongside the identity. */
  voice?: PersonaVoiceOverride;
  /** Preset the profile starts a session with. Validated by shape only; the launch checks it against the catalog. */
  preset?: string;
  /** Domains the profile starts a session with. Validated by shape only. */
  domains?: string[];
  /** Markdown file inside the persona directory read instead of its `AGENTS.md`, `/` separated. */
  instructions?: string;
  /** Model a new session starts with, as `provider/id` or an id. The launch checks that it exists. */
  model?: string;
  /** Thinking level a new session starts with. */
  thinking?: ModelChoiceThinkingLevel;
  /** Canonical role list owned by Po. */
  roles?: string[];
  /** Content metadata surfaced on ProfileRuntimeSnapshot.settings. */
  content?: ProfileContent;
  /** Non-secret external provider links written only by Po core. */
  external?: Record<string, ProfileExternalLink>;
  /** Proactive wake settings. Nothing is injected when absent. */
  wake?: ProfileWake;
  /** Success criteria only. Never grants permission to execute work. */
  objectives?: readonly ProfileObjective[];
  routines?: readonly ProfileRoutine[];
  /** Capabilities this profile offers peers, by exact identity. Opt-in discovery metadata: installs and grants nothing. */
  peerCapabilities?: PoPeerCapabilityReference[];
  /** Persona prompt for a profile served from memory; directory profiles build theirs from disk. */
  personaPrompt?: string;
}

/** Canonical wake settings: periods are milliseconds, parsed from strings like `30m`, `6h` or `1d`. */
export interface ProfileWake {
  periodMs: number;
  minPeriodMs?: number;
  maxPeriodMs?: number;
  prompt?: string;
}

/** Calendar windows start at local midnight, with Monday the first day of a week. */
export type ProfileRoutine = {
  id: string;
  objective: string;
  checks: string[];
  kpis?: {
    id: string;
    action: string;
    target: number;
    window: 'daily';
    timezone: string;
    objectiveRef?: PoMeasurementObjectiveRef;
    metricRef?: PoMeasurementMetricRef;
  }[];
};

export type ProfileObjective = {
  readonly id: string;
  readonly measure: string;
  readonly unit: string;
  readonly target: number;
  readonly doneCondition: string;
  readonly requiredEvidence: string;
} & (
  | { readonly deadline: string; readonly window?: never }
  | {
      readonly deadline?: never;
      readonly window: { readonly period: 'daily' | 'weekly' | 'monthly'; readonly timeZone: string };
    }
);

/** The settings shared by explicit entries, sidecars and inline profiles. */
export type ProfileSettings = Pick<
  AgentProfile,
  | 'preset'
  | 'domains'
  | 'instructions'
  | 'model'
  | 'thinking'
  | 'roles'
  | 'content'
  | 'wake'
  | 'objectives'
  | 'routines'
  | 'peerCapabilities'
>;

/** A profile contributed from memory, validated with the directory profile rules. */
export interface InlineProfileInput {
  id?: unknown;
  name: string;
  /** Stable origin label, shown in place of a persona directory. */
  source: string;
  /** Persona file text keyed by file name; only PERSONA_FILES are read. */
  files: Readonly<Record<string, string>>;
  env?: unknown;
  integration?: unknown;
  secrets?: unknown;
  /** IANA zone name; checked like a directory profile's `timezone`. */
  timezone?: unknown;
  preset?: unknown;
  domains?: unknown;
  model?: unknown;
  thinking?: unknown;
  roles?: unknown;
  content?: unknown;
  external?: unknown;
  /** `{ period: '6h', prompt?: string }`; the period is bounded to 15m..7d. */
  wake?: unknown;
  objectives?: unknown;
  routines?: unknown;
  /** `[{ kind: 'skill' | 'tool', source, name }]`, checked like a directory profile's `peerCapabilities`. */
  peerCapabilities?: unknown;
  /** Display-only address shown under the profile's name, such as the mailbox it sends from. Never a secret. */
  contact?: string;
  /** The source's avatar as a `data:` URL of an allowed image type; anything else is dropped. */
  icon?: string;
}

/** Owner-written per-package rule in profiles.yaml launchGrants. */
export interface ProfileLaunchGrantRule {
  readonly profiles: readonly string[] | `roles:${string}`;
}

/** Parsed launchGrants mapping from one profiles.yaml layer. */
export type ProfileLaunchGrants = ReadonlyMap<string, ProfileLaunchGrantRule>;

/** Which provider owns PO_WORKFLOW_IDENTITY_CONTRACT. Defaults to 'plugin' during migration. */
export const PROFILE_IDENTITY_PROVIDERS = ['plugin', 'po'] as const;
export type ProfileIdentityProvider = (typeof PROFILE_IDENTITY_PROVIDERS)[number];
export const DEFAULT_PROFILE_IDENTITY_PROVIDER: ProfileIdentityProvider = 'plugin';

export interface ProfileConfigLayer {
  browserGrants?: ReadonlyMap<string, readonly string[]>;
  launchGrants?: ProfileLaunchGrants;
  identityProvider?: ProfileIdentityProvider;
  filePath: string;
  baseDirectory: string;
  roots: string[];
  entries: Record<string, unknown>;
  defaultProfile?: string;
}

/** An explicit entry that passed shape checks, before its persona is read from disk. */
export interface ProfileEntryDraft {
  name: string;
  persona: string;
  personaPath: string;
  /** Allowed roots that lexically contain the persona; the caller confirms one after resolving links. */
  lexicalRoots: string[];
  value: Record<string, unknown>;
}

export type PersonaPresentation = { identity?: PersonaIdentity; voice?: PersonaVoiceOverride };

/** A discovered profile that was skipped. Messages name keys and files, never values. */
export interface ProfileDiagnostic {
  filePath: string;
  profile: string;
  message: string;
}

/**
 * Where a winning profile was declared. Server-side only: `declaringFile` is a path and never leaves the host.
 * `layer` is `personal` for Po's home and `repository` for the repository's `.po`.
 */
export interface ProfileOrigin {
  layer: 'personal' | 'repository';
  /** `discovered` from a configured root, `explicit` from a `profiles.yaml` entry. */
  kind: 'discovered' | 'explicit';
  /** The profiles.yaml that lists the entry, or the discovery root. */
  declaringFile: string;
}

/** A catalog winner with the origin it came from. */
export interface ManagedProfile {
  /** Host-only grants for this personal winner, never copied onto AgentProfile. */
  browserGrants?: readonly string[];
  profile: AgentProfile;
  origin: ProfileOrigin;
}

/** The file catalog with provenance, the winning default and each layer's own declared default. */
export interface ProfileManagementCatalog {
  profiles: ManagedProfile[];
  /** The personal profiles.yaml, which may not exist yet. Server-side only: it is a path. */
  personalFile: string;
  /** The winning default, as `loadProfileCatalogAsync` reports it. Repository replaces personal. */
  defaultProfile?: string;
  layerDefaults: { personal?: string; repository?: string };
  /** Owner-written per-package launchGrants by layer. Personal grants apply to all layers; repository grants apply only to repository profiles. */
  launchGrants?: { readonly personal?: ProfileLaunchGrants; readonly repository?: ProfileLaunchGrants };
  /** Reversible switch choosing whether a plugin or Po binds PO_WORKFLOW_IDENTITY_CONTRACT. Defaults to 'plugin'. */
  identityProvider?: ProfileIdentityProvider;
  diagnostics?: ProfileDiagnostic[];
}

export type ProfileSidecar = Pick<
  AgentProfile,
  | 'id'
  | 'env'
  | 'integration'
  | 'secrets'
  | 'timezone'
  | 'preset'
  | 'domains'
  | 'instructions'
  | 'model'
  | 'thinking'
  | 'roles'
  | 'content'
  | 'external'
  | 'wake'
  | 'objectives'
  | 'routines'
  | 'peerCapabilities'
>;

const PROFILE_KEYS = new Set([
  'id',
  'persona',
  'env',
  'integration',
  'secrets',
  'timezone',
  'preset',
  'domains',
  'instructions',
  'model',
  'thinking',
  'roles',
  'content',
  'external',
  'wake',
  'objectives',
  'routines',
  'peerCapabilities',
]);
const PROFILE_CATALOG_KEYS = new Set([
  'roots',
  'entries',
  'defaultProfile',
  'browserResources',
  'launchGrants',
  'identityProvider',
]);
const SIDECAR_KEYS = new Set([
  'version',
  'id',
  'env',
  'integration',
  'secrets',
  'timezone',
  'preset',
  'domains',
  'instructions',
  'model',
  'thinking',
  'roles',
  'content',
  'external',
  'wake',
  'objectives',
  'routines',
  'peerCapabilities',
]);
export const SIDECAR_VERSION = 2;
const SUPPORTED_SIDECAR_VERSIONS = new Set([1, SIDECAR_VERSION]);
const SIDECAR_MAX_BYTES = 64 * 1024;
const PROFILE_SYNC_DIR = 'profile-sync';
const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const MAX_ROLES = 32;
const MAX_INSTRUCTIONS_LENGTH = 256;
/** One flag-safe token: a leading dash would read as another launch option. */
const MODEL_PATTERN = /^[A-Za-z0-9@~][^\s\p{Cc}]{0,255}$/u;
const MAX_CONTENT_CHANNELS = 32;
const MAX_CONTENT_TEXT_LENGTH = 128;
const CONTENT_KEYS = new Set(['gender', 'channels', 'videoVoice']);
const EXTERNAL_PROVIDER_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const EXTERNAL_LINK_KEYS = new Set(['externalId', 'organizationId', 'url', 'linkedAt']);
const PROTOTYPE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
export const PROFILES_FILE = 'profiles.yaml';
/** Optional nonsecret sidecar beside a discovered persona, validated like an explicit entry. */
export const PROFILE_SIDECAR_FILE = 'profile.yaml';
const PROFILES_ROOT_KEY = 'profiles';
export const AGENTS_DIRECTORY = 'agents';
export const PARENT_DIRECTORY = '..';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Returns true when value is a canonical uppercase Crockford Base32 ULID. */
export function isProfileId(value: unknown): value is string {
  return typeof value === 'string' && ULID_PATTERN.test(value);
}

/** Generates a canonical 26-character Crockford Base32 ULID using Web Crypto randomness. */
export function generateProfileId(timestampMs: number = Date.now()): string {
  if (!Number.isSafeInteger(timestampMs) || timestampMs < 0 || timestampMs > 0xffff_ffff_ffff) {
    throw new Error('Profile id timestamp must be a valid 48-bit millisecond integer');
  }
  let time = timestampMs;
  const timeChars = Array.from<string>({ length: 10 });
  for (let index = 9; index >= 0; index -= 1) {
    timeChars[index] = ULID_ALPHABET[time % 32]!;
    time = Math.floor(time / 32);
  }
  const randomBytes = new Uint8Array(10);
  crypto.getRandomValues(randomBytes);
  const randomChars = Array.from<string>({ length: 16 });
  let bitBuffer = 0;
  let bits = 0;
  let outIndex = 0;
  for (const byte of randomBytes) {
    bitBuffer = (bitBuffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      randomChars[outIndex] = ULID_ALPHABET[(bitBuffer >> bits) & 31]!;
      outIndex += 1;
    }
  }
  return timeChars.join('') + randomChars.join('');
}

/**
 * Resolves `<po home>/profile-sync/<provider>.json` for volatile runtime sync state
 * (`remoteRevision`, `contentDigest`, `syncedAt`). Sync state must never live in `profile.yaml`.
 */
export function profileSyncStatePath(
  provider: string,
  homeDirectory: string | undefined,
  environment: Readonly<Record<string, string | undefined>> | undefined,
  path: ConfigPath,
): string {
  const normalized = provider.trim();
  if (!EXTERNAL_PROVIDER_PATTERN.test(normalized) || normalized.includes('..') || PROTOTYPE_KEYS.has(normalized)) {
    throw new Error('Profile sync provider must be a safe provider identifier');
  }
  return path.join(
    (() => {
      if (homeDirectory === undefined) {
        throw new Error('homeDirectory is required; inject HostRuntime.homeDirectory.');
      }
      return poHomeDirectory(homeDirectory, environment ?? {}, path);
    })(),
    PROFILE_SYNC_DIR,
    `${normalized}.json`,
  );
}

export function isPathInside(path: ConfigPath, root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!path.isAbsolute(relative) &&
      relative !== PARENT_DIRECTORY &&
      !relative.startsWith(`${PARENT_DIRECTORY}${path.sep}`))
  );
}

function parseEnvironment(name: string, value: unknown): Record<string, string> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error(`Profile "${name}" env must be a string mapping`);

  const environment: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') throw new Error(`Profile "${name}" env.${key} must be a string`);
    if (/\$\{\s*secrets?\b|\{\{\s*secrets?\b/.test(entry)) {
      throw new Error(`Profile "${name}" env cannot contain secret aliases`);
    }
    environment[key] = entry;
  }
  return environment;
}

/** The profile's own zone, spread into the profile only when declared. */
function parseTimezone(name: string, value: unknown): { timezone?: string } {
  if (value === undefined) return {};
  if (!isTimeZone(value)) throw new Error(`Profile "${name}" timezone must be an IANA zone such as Australia/Sydney`);
  return { timezone: value };
}
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const MAX_DOMAINS = 32;
// `fallbackModel` shipped once; old files still load and the key is ignored. The wake planner model is host-wide.
const WAKE_KEYS = new Set(['period', 'minPeriod', 'maxPeriod', 'prompt', 'fallbackModel']);
const WAKE_PERIOD_PATTERN = /^([1-9][0-9]{0,4})([mhd])$/u;
const WAKE_UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
export const WAKE_MIN_PERIOD_MS = 15 * WAKE_UNIT_MS.m;
export const WAKE_MAX_PERIOD_MS = 7 * WAKE_UNIT_MS.d;
const WAKE_PROMPT_MAX_LENGTH = 4000;
const MAX_PEER_CAPABILITIES = 16;
const PEER_CAPABILITY_KEYS = new Set(['kind', 'source', 'name']);
const MAX_PEER_CAPABILITY_ID_LENGTH = 128;
const PEER_CAPABILITY_SOURCE = /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._:-]*$/u;
const PEER_CAPABILITY_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u;

const OBJECTIVE_KEYS = new Set([
  'id',
  'measure',
  'unit',
  'target',
  'doneCondition',
  'requiredEvidence',
  'deadline',
  'window',
]);
const DEADLINE =
  /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u;

function validDeadline(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const day = DEADLINE.exec(value)?.[1];
  // Date.parse alone rolls 30 February into March.
  return day !== undefined && Number.isFinite(Date.parse(value)) && new Date(day).toISOString().startsWith(day);
}

function definitionText(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || /[\p{Cc}\p{Bidi_Control}]/u.test(value))
    throw new Error(field + ' must be one non-empty line without surrounding whitespace');
  return value;
}

export function parseProfileRoutines(name: string, input: unknown): ProfileRoutine[] {
  if (!Array.isArray(input) || !input.length)
    throw new Error('Profile "' + name + '" routines must be a non-empty array');
  const ids = new Set<string>();
  return input.map((entry: unknown, index): ProfileRoutine => {
    const prefix = 'Profile "' + name + '" routines[' + index + ']';
    if (!isRecord(entry) || Object.keys(entry).some((key) => !['id', 'objective', 'checks', 'kpis'].includes(key)))
      throw new Error(prefix + ' has unsupported fields');
    const { id, checks, kpis } = entry;
    if (typeof id !== 'string' || !NAME_PATTERN.test(id) || ids.has(id))
      throw new Error(prefix + ' requires a unique stable id');
    ids.add(id);
    if (!Array.isArray(checks) || !checks.length) throw new Error(prefix + ' requires evidence checks');
    const routine: ProfileRoutine = {
      id,
      objective: definitionText(entry.objective, prefix + '.objective'),
      checks: checks.map((check: unknown) => definitionText(check, prefix + '.checks')),
    };
    if (kpis === undefined) return routine;
    if (!Array.isArray(kpis) || !kpis.length) throw new Error(prefix + '.kpis must be a non-empty array');
    const kpiIds = new Set<string>();
    routine.kpis = kpis.map((kpi: unknown, i) => {
      const field = prefix + '.kpis[' + i + ']';
      if (
        !isRecord(kpi) ||
        Object.keys(kpi).some(
          (key) => !['id', 'action', 'target', 'window', 'timezone', 'metricRef', 'objectiveRef'].includes(key),
        )
      )
        throw new Error(field + ' has unsupported fields');
      const { id: key, target, timezone } = kpi;
      if (typeof key !== 'string' || !NAME_PATTERN.test(key) || kpiIds.has(key))
        throw new Error(field + ' requires a unique stable id');
      kpiIds.add(key);
      if (typeof target !== 'number' || !Number.isSafeInteger(target) || target <= 0 || target > 24)
        throw new Error(field + ' requires an integer target from 1 to 24');
      if (kpi.window !== 'daily' || !isTimeZone(timezone))
        throw new Error(field + ' requires a daily window and IANA timezone');
      const { objectiveRef, metricRef } = kpi;
      const links: { objectiveRef?: PoMeasurementObjectiveRef; metricRef?: PoMeasurementMetricRef } = {};
      if (objectiveRef !== undefined) {
        if (!isRecord(objectiveRef) || Object.keys(objectiveRef).length !== 3)
          throw new Error(field + '.objectiveRef requires an owner and objective');
        const { ownerType, ownerId, objectiveId } = objectiveRef;
        if (ownerType !== 'position' && ownerType !== 'organization' && ownerType !== 'workspace')
          throw new Error(field + '.objectiveRef requires an owner type');
        links.objectiveRef = {
          ownerType,
          ownerId: definitionText(ownerId, field + '.ownerId'),
          objectiveId: definitionText(objectiveId, field + '.objectiveId'),
        };
      }
      if (metricRef !== undefined) {
        if (!isRecord(metricRef) || Object.keys(metricRef).length !== 2)
          throw new Error(field + '.metricRef requires a source and metric');
        links.metricRef = {
          sourceId: definitionText(metricRef.sourceId, field + '.sourceId'),
          metricId: definitionText(metricRef.metricId, field + '.metricId'),
        };
      }
      return {
        ...links,
        id: key,
        action: definitionText(kpi.action, field + '.action'),
        target,
        window: 'daily',
        timezone,
      };
    });
    return routine;
  });
}

export function parseProfileObjectives(name: string, input: unknown): ProfileObjective[] {
  if (!Array.isArray(input) || !input.length)
    throw new Error('Profile "' + name + '" objectives must be a non-empty array');
  const ids = new Set<string>();
  return input.map((entry: unknown, index): ProfileObjective => {
    const prefix = 'Profile "' + name + '" objectives[' + index + ']';
    if (!isRecord(entry) || Object.keys(entry).some((key) => !OBJECTIVE_KEYS.has(key)))
      throw new Error(prefix + ' has unsupported fields');
    const { id, target, deadline, window } = entry;
    if (typeof id !== 'string' || !NAME_PATTERN.test(id) || ids.has(id))
      throw new Error(prefix + ' requires a unique stable id');
    ids.add(id);
    if (typeof target !== 'number' || !Number.isFinite(target) || target <= 0)
      throw new Error(prefix + ' requires a positive target');
    const criterion = (key: string) => definitionText(entry[key], prefix + '.' + key);
    const definition = {
      id,
      measure: criterion('measure'),
      unit: criterion('unit'),
      target,
      doneCondition: criterion('doneCondition'),
      requiredEvidence: criterion('requiredEvidence'),
    };
    if (window === undefined && validDeadline(deadline)) return { ...definition, deadline };
    if (
      deadline === undefined &&
      isRecord(window) &&
      Object.keys(window).length === 2 &&
      isTimeZone(window.timeZone) &&
      (window.period === 'daily' || window.period === 'weekly' || window.period === 'monthly')
    ) {
      return { ...definition, window: { period: window.period, timeZone: window.timeZone } };
    }
    throw new Error(
      prefix +
        ' requires either an ISO deadline with offset or a daily, weekly or monthly window with an IANA timeZone',
    );
  });
}

function parseProfileId(name: string, value: unknown): { id?: string } {
  if (value === undefined) return {};
  if (!isProfileId(value)) throw new Error(`Profile "${name}" id must be a valid ULID`);
  return { id: value };
}

export function parseProfileRoles(name: string, value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length > MAX_ROLES ||
    value.some((entry) => typeof entry !== 'string' || !NAME_PATTERN.test(entry.trim()))
  ) {
    throw new Error(`Profile "${name}" roles must be an array of up to ${MAX_ROLES} role names`);
  }
  return [...new Set((value as string[]).map((entry) => entry.trim()))];
}

function parseContentText(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new Error(`${field} must be a non-empty string`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_CONTENT_TEXT_LENGTH || /[\p{Cc}\p{Bidi_Control}]/u.test(trimmed)) {
    throw new Error(`${field} must be one non-empty line of at most ${MAX_CONTENT_TEXT_LENGTH} characters`);
  }
  return trimmed;
}

export function parseProfileContent(name: string, value: unknown): ProfileContent {
  if (!isRecord(value) || Object.keys(value).some((key) => !CONTENT_KEYS.has(key))) {
    throw new Error(`Profile "${name}" content may only set gender, channels and videoVoice`);
  }
  const content: ProfileContent = {};
  if (value.gender !== undefined) {
    content.gender = parseContentText(value.gender, `Profile "${name}" content.gender`);
  }
  if (value.channels !== undefined) {
    if (!Array.isArray(value.channels) || value.channels.length > MAX_CONTENT_CHANNELS) {
      throw new Error(
        `Profile "${name}" content.channels must be an array of up to ${MAX_CONTENT_CHANNELS} channel names`,
      );
    }
    content.channels = [
      ...new Set(
        value.channels.map((entry, index) => parseContentText(entry, `Profile "${name}" content.channels[${index}]`)),
      ),
    ];
  }
  if (value.videoVoice !== undefined) {
    content.videoVoice = parseContentText(value.videoVoice, `Profile "${name}" content.videoVoice`);
  }
  return content;
}

function parseExternalReference(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 256 ||
    /\s|[\p{Cc}\p{Bidi_Control}]/u.test(value)
  ) {
    throw new Error(`${field} must be a non-empty reference without whitespace`);
  }
  return value;
}

function parseExternalUrl(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048 || /[\p{Cc}]/u.test(value)) {
    throw new Error(`${field} must be a valid HTTP(S) URL without credentials`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${field} must be a valid HTTP(S) URL without credentials`);
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
    throw new Error(`${field} must be a valid HTTP(S) URL without credentials`);
  }
  return value;
}

export function parseProfileExternalLink(name: string, provider: string, value: unknown): ProfileExternalLink {
  const prefix = `Profile "${name}" external.${provider}`;
  if (!isRecord(value) || Object.keys(value).some((key) => !EXTERNAL_LINK_KEYS.has(key))) {
    throw new Error(`${prefix} may only set externalId, organizationId, url and linkedAt`);
  }
  const externalId = parseExternalReference(value.externalId, `${prefix}.externalId`);
  const organizationId =
    value.organizationId === undefined
      ? undefined
      : parseExternalReference(value.organizationId, `${prefix}.organizationId`);
  const url = value.url === undefined ? undefined : parseExternalUrl(value.url, `${prefix}.url`);
  if (!validDeadline(value.linkedAt)) {
    throw new Error(`${prefix}.linkedAt must be an ISO timestamp with offset`);
  }
  return {
    externalId,
    ...(organizationId === undefined ? {} : { organizationId }),
    ...(url === undefined ? {} : { url }),
    linkedAt: value.linkedAt,
  };
}

export function parseProfileExternal(name: string, value: unknown): Record<string, ProfileExternalLink> {
  if (!isRecord(value)) throw new Error(`Profile "${name}" external must be a mapping`);
  const external: Record<string, ProfileExternalLink> = {};
  for (const [provider, entry] of Object.entries(value)) {
    if (!EXTERNAL_PROVIDER_PATTERN.test(provider) || provider.includes('..') || PROTOTYPE_KEYS.has(provider)) {
      throw new Error(`Profile "${name}" external provider key must be a valid identifier`);
    }
    external[provider] = parseProfileExternalLink(name, provider, entry);
  }
  return external;
}

/** A `/` separated Markdown path that stays inside the persona directory. The reader also checks its real path. */
function parseProfileInstructions(name: string, value: unknown): string {
  const file = typeof value === 'string' ? value.trim().replace(/^\.\//u, '') : '';
  const segments = file.split('/');
  if (
    file.length > MAX_INSTRUCTIONS_LENGTH ||
    !/\.md$/iu.test(file) ||
    /[\\:\p{Cc}]/u.test(file) ||
    segments.some((segment) => segment === '' || segment === '.' || segment === PARENT_DIRECTORY)
  ) {
    throw new Error(`Profile "${name}" instructions must be a Markdown file inside the persona directory`);
  }
  return file;
}

/** Preset, domains, instructions, model, thinking, roles, content, wake, routines, objectives and peer capabilities, spread into the profile only when declared. */
export function parseProfileSettings(
  name: string,
  value: {
    preset?: unknown;
    domains?: unknown;
    instructions?: unknown;
    model?: unknown;
    thinking?: unknown;
    roles?: unknown;
    content?: unknown;
    wake?: unknown;
    objectives?: unknown;
    routines?: unknown;
    peerCapabilities?: unknown;
  },
): ProfileSettings {
  const settings: ProfileSettings = {};
  if (value.preset !== undefined) {
    if (typeof value.preset !== 'string' || !NAME_PATTERN.test(value.preset.trim())) {
      throw new Error(`Profile "${name}" preset must be a preset name`);
    }
    settings.preset = value.preset.trim();
  }
  if (value.domains !== undefined) {
    const domains = value.domains;
    if (
      !Array.isArray(domains) ||
      domains.length > MAX_DOMAINS ||
      domains.some((entry) => typeof entry !== 'string' || !NAME_PATTERN.test(entry.trim()))
    ) {
      throw new Error(`Profile "${name}" domains must be an array of up to ${MAX_DOMAINS} domain names`);
    }
    settings.domains = [...new Set((domains as string[]).map((entry) => entry.trim()))];
  }
  if (value.instructions !== undefined) settings.instructions = parseProfileInstructions(name, value.instructions);
  if (value.model !== undefined) {
    const model = typeof value.model === 'string' ? value.model.trim() : '';
    if (!MODEL_PATTERN.test(model)) {
      throw new Error(`Profile "${name}" model must be a model id such as provider/model`);
    }
    settings.model = model;
  }
  if (value.thinking !== undefined) {
    const thinking = MODEL_CHOICE_THINKING_LEVELS.find((level) => level === value.thinking);
    if (thinking === undefined) {
      throw new Error(`Profile "${name}" thinking must be one of ${MODEL_CHOICE_THINKING_LEVELS.join(', ')}`);
    }
    settings.thinking = thinking;
  }
  if (value.roles !== undefined) settings.roles = parseProfileRoles(name, value.roles);
  if (value.content !== undefined) settings.content = parseProfileContent(name, value.content);
  if (value.routines !== undefined) settings.routines = parseProfileRoutines(name, value.routines);
  if (value.objectives !== undefined) settings.objectives = parseProfileObjectives(name, value.objectives);
  if (value.wake !== undefined) settings.wake = parseWake(name, value.wake);
  if (value.peerCapabilities !== undefined)
    settings.peerCapabilities = parsePeerCapabilities(name, value.peerCapabilities);
  return settings;
}

function parseWakeDuration(name: string, field: string, value: unknown): number {
  const match = typeof value === 'string' ? WAKE_PERIOD_PATTERN.exec(value.trim()) : null;
  const durationMs = match ? Number(match[1]) * WAKE_UNIT_MS[match[2] as keyof typeof WAKE_UNIT_MS] : Number.NaN;
  if (!(durationMs >= WAKE_MIN_PERIOD_MS && durationMs <= WAKE_MAX_PERIOD_MS)) {
    throw new Error(`Profile "${name}" wake.${field} must be between 15m and 7d, such as 30m, 6h or 1d`);
  }
  return durationMs;
}

function parseWake(name: string, value: unknown): ProfileWake {
  if (!isRecord(value) || Object.keys(value).some((key) => !WAKE_KEYS.has(key))) {
    throw new Error(`Profile "${name}" wake may only set period, minPeriod, maxPeriod and prompt`);
  }
  const hasPeriod = value.period !== undefined;
  const hasMinPeriod = value.minPeriod !== undefined;
  const hasMaxPeriod = value.maxPeriod !== undefined;
  if (!hasPeriod && !hasMaxPeriod) {
    throw new Error(`Profile "${name}" wake requires period or maxPeriod`);
  }
  const rawPeriodMs = hasPeriod ? parseWakeDuration(name, 'period', value.period) : undefined;
  const minPeriodMs = hasMinPeriod ? parseWakeDuration(name, 'minPeriod', value.minPeriod) : undefined;
  const maxPeriodMs = hasMaxPeriod ? parseWakeDuration(name, 'maxPeriod', value.maxPeriod) : undefined;
  const effectiveMaxMs = maxPeriodMs ?? rawPeriodMs!;
  if (minPeriodMs !== undefined && minPeriodMs > effectiveMaxMs) {
    throw new Error(`Profile "${name}" wake.minPeriod must not exceed wake.${hasMaxPeriod ? 'maxPeriod' : 'period'}`);
  }
  const wake: ProfileWake = {
    periodMs: rawPeriodMs ?? effectiveMaxMs,
    ...(minPeriodMs !== undefined ? { minPeriodMs } : {}),
    ...(maxPeriodMs !== undefined ? { maxPeriodMs } : {}),
  };
  if (value.prompt !== undefined) {
    if (
      typeof value.prompt !== 'string' ||
      value.prompt.trim().length === 0 ||
      value.prompt.length > WAKE_PROMPT_MAX_LENGTH
    ) {
      throw new Error(
        `Profile "${name}" wake.prompt must be a non-empty string of at most ${WAKE_PROMPT_MAX_LENGTH} characters`,
      );
    }
    wake.prompt = value.prompt.trim();
  }
  return wake;
}

/** Exact capability identities only: no descriptions, commands or schemas, and a bounded list. */
function parsePeerCapabilities(name: string, value: unknown): PoPeerCapabilityReference[] {
  const invalid = new Error(
    `Profile "${name}" peerCapabilities must be up to ${MAX_PEER_CAPABILITIES} entries of { kind: skill | tool, source, name }`,
  );
  if (!Array.isArray(value) || value.length > MAX_PEER_CAPABILITIES) throw invalid;
  const seen = new Set<string>();
  return value.flatMap((entry) => {
    if (
      !isRecord(entry) ||
      Object.keys(entry).some((key) => !PEER_CAPABILITY_KEYS.has(key)) ||
      (entry.kind !== 'skill' && entry.kind !== 'tool') ||
      typeof entry.source !== 'string' ||
      typeof entry.name !== 'string' ||
      entry.source.length > MAX_PEER_CAPABILITY_ID_LENGTH ||
      entry.name.length > MAX_PEER_CAPABILITY_ID_LENGTH ||
      !PEER_CAPABILITY_SOURCE.test(entry.source) ||
      !PEER_CAPABILITY_NAME.test(entry.name)
    )
      throw invalid;
    const key = JSON.stringify([entry.kind, entry.source, entry.name]);
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ kind: entry.kind, source: entry.source, name: entry.name }];
  });
}

/** Strict v1/v2 sidecar parse. YAML errors are reported generically so source text never reaches a diagnostic. */
export function parseProfileSidecar(name: string, text: string): ProfileSidecar {
  if (new TextEncoder().encode(text).byteLength > SIDECAR_MAX_BYTES)
    throw new Error(`Profile "${name}" ${PROFILE_SIDECAR_FILE} is too large`);
  let document: unknown;
  try {
    document = parseYaml(text);
  } catch {
    throw new Error(`Profile "${name}" ${PROFILE_SIDECAR_FILE} is not valid YAML`);
  }
  if (!isRecord(document)) throw new Error(`Profile "${name}" ${PROFILE_SIDECAR_FILE} must be a mapping`);
  if (Object.keys(document).some((key) => !SIDECAR_KEYS.has(key))) {
    throw new Error(
      `Profile "${name}" ${PROFILE_SIDECAR_FILE} may only set version, id, env, integration, secrets, timezone, preset, domains, instructions, model, thinking, roles, content, external, wake, routines, objectives and peerCapabilities`,
    );
  }
  if (typeof document.version !== 'number' || !SUPPORTED_SIDECAR_VERSIONS.has(document.version)) {
    throw new Error(`Profile "${name}" ${PROFILE_SIDECAR_FILE} must declare version: 1 or ${SIDECAR_VERSION}`);
  }
  return {
    ...parseProfileId(name, document.id),
    env: parseEnvironment(name, document.env),
    ...(document.secrets === undefined ? {} : { secrets: parseProfileVaultSecrets(document.secrets) }),
    ...(document.integration === undefined
      ? {}
      : { integration: parseProfileBinding(document.integration, `Profile "${name}" integration`) }),
    ...(document.external === undefined ? {} : { external: parseProfileExternal(name, document.external) }),
    ...parseTimezone(name, document.timezone),
    ...parseProfileSettings(name, document),
  };
}

export function sidecarDiagnostic(filePath: string, profile: string, error: unknown): ProfileDiagnostic {
  return { filePath, profile, message: error instanceof Error ? error.message : `Profile "${profile}" is invalid` };
}
function parseProfileRoots(path: ConfigPath, value: unknown, filePath: string, baseDirectory: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`profiles.roots in ${filePath} must be an array`);
  return value.map((entry, index) => {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      throw new Error(`profiles.roots[${index}] in ${filePath} must be a non-empty string`);
    }
    return path.resolve(baseDirectory, entry.trim());
  });
}

const LAUNCH_GRANT_ROLE_PATTERN = /^roles:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const LAUNCH_GRANT_PACKAGE_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u;

export function parseLaunchGrants(value: unknown, filePath: string): ProfileLaunchGrants {
  if (!isRecord(value)) {
    throw new Error(`profiles.launchGrants in ${filePath} must be a mapping`);
  }
  const grants = new Map<string, ProfileLaunchGrantRule>();
  for (const [packageName, rawRule] of Object.entries(value)) {
    if (
      !LAUNCH_GRANT_PACKAGE_PATTERN.test(packageName) ||
      packageName === 'constructor' ||
      packageName === '__proto__'
    ) {
      throw new Error(`profiles.launchGrants.${packageName} in ${filePath} must use a valid package name`);
    }
    if (!isRecord(rawRule)) {
      throw new Error(`profiles.launchGrants.${packageName} in ${filePath} must be a mapping`);
    }
    const unsupportedKeys = Object.keys(rawRule).filter((key) => key !== 'profiles');
    if (unsupportedKeys.length > 0) {
      throw new Error(
        `profiles.launchGrants.${packageName} in ${filePath} may only set profiles; unsupported: ${unsupportedKeys.join(', ')}`,
      );
    }
    const rawProfiles = rawRule.profiles;
    if (typeof rawProfiles === 'string') {
      const trimmed = rawProfiles.trim();
      if (!LAUNCH_GRANT_ROLE_PATTERN.test(trimmed)) {
        throw new Error(
          `profiles.launchGrants.${packageName}.profiles in ${filePath} must be an array of profile names or "roles:<role>"`,
        );
      }
      grants.set(packageName, Object.freeze({ profiles: trimmed as `roles:${string}` }));
      continue;
    }
    if (!Array.isArray(rawProfiles)) {
      throw new Error(
        `profiles.launchGrants.${packageName}.profiles in ${filePath} must be an array of profile names or "roles:<role>"`,
      );
    }
    const seen = new Set<string>();
    const names: string[] = [];
    for (const item of rawProfiles) {
      if (typeof item !== 'string' || !NAME_PATTERN.test(item.trim())) {
        throw new Error(
          `profiles.launchGrants.${packageName}.profiles in ${filePath} must contain valid profile names`,
        );
      }
      const trimmed = item.trim();
      if (seen.has(trimmed)) {
        throw new Error(`profiles.launchGrants.${packageName}.profiles in ${filePath} contains duplicate "${trimmed}"`);
      }
      seen.add(trimmed);
      names.push(trimmed);
    }
    grants.set(packageName, Object.freeze({ profiles: Object.freeze(names) }));
  }
  return grants;
}

/** Parses profiles.identityProvider ('plugin' | 'po'). */
export function parseIdentityProvider(value: unknown, filePath: string): ProfileIdentityProvider {
  if (typeof value !== 'string') {
    throw new Error(`profiles.identityProvider in ${filePath} must be "plugin" or "po"`);
  }
  const trimmed = value.trim();
  if (trimmed !== 'plugin' && trimmed !== 'po') {
    throw new Error(`profiles.identityProvider in ${filePath} must be "plugin" or "po"`);
  }
  return trimmed;
}

export function parseProfileLayer(
  path: ConfigPath,
  source: {
    filePath: string;
    baseDirectory: string;
    document: unknown;
  },
): ProfileConfigLayer {
  if (!isRecord(source.document) || !isRecord(source.document[PROFILES_ROOT_KEY])) {
    throw new Error(`${source.filePath} must contain a profiles mapping`);
  }
  const unsupportedDocumentKeys = Object.keys(source.document).filter((key) => key !== PROFILES_ROOT_KEY);
  if (unsupportedDocumentKeys.length > 0) {
    throw new Error(`${source.filePath} may only contain profiles; unsupported: ${unsupportedDocumentKeys.join(', ')}`);
  }

  const profiles = source.document[PROFILES_ROOT_KEY];
  const usesCatalogShape =
    Object.hasOwn(profiles, 'roots') ||
    Object.hasOwn(profiles, 'entries') ||
    Object.hasOwn(profiles, 'launchGrants') ||
    Object.hasOwn(profiles, 'identityProvider');
  if (!usesCatalogShape) {
    return { filePath: source.filePath, baseDirectory: source.baseDirectory, roots: [], entries: profiles };
  }

  const unsupportedCatalogKeys = Object.keys(profiles).filter((key) => !PROFILE_CATALOG_KEYS.has(key));
  if (unsupportedCatalogKeys.length > 0) {
    throw new Error(
      `profiles in ${source.filePath} may only contain roots, entries, defaultProfile, browserResources, launchGrants and identityProvider; unsupported: ${unsupportedCatalogKeys.join(', ')}`,
    );
  }
  if (
    profiles.defaultProfile !== undefined &&
    (typeof profiles.defaultProfile !== 'string' || profiles.defaultProfile.trim().length === 0)
  ) {
    throw new Error(`profiles.defaultProfile in ${source.filePath} must be a non-empty string`);
  }
  if (profiles.entries !== undefined && !isRecord(profiles.entries)) {
    throw new Error(`profiles.entries in ${source.filePath} must be a mapping`);
  }
  return {
    filePath: source.filePath,
    baseDirectory: source.baseDirectory,
    ...(profiles.browserResources === undefined
      ? {}
      : { browserGrants: parseBrowserGrants(profiles.browserResources) }),
    ...(profiles.launchGrants === undefined
      ? {}
      : { launchGrants: parseLaunchGrants(profiles.launchGrants, source.filePath) }),
    ...(profiles.identityProvider === undefined
      ? {}
      : { identityProvider: parseIdentityProvider(profiles.identityProvider, source.filePath) }),
    roots: parseProfileRoots(path, profiles.roots, source.filePath, source.baseDirectory),
    entries: profiles.entries ?? {},
    ...(profiles.defaultProfile === undefined ? {} : { defaultProfile: String(profiles.defaultProfile).trim() }),
  };
}

/**
 * The profiles.yaml text that also lists `root` in `profiles.roots`, or undefined when it already does.
 * Comments and every other key are kept, a flat-form file moves under `entries`, and `defaultProfile` is never set.
 */
export function withProfileRoot(
  path: ConfigPath,
  text: string,
  filePath: string,
  baseDirectory: string,
  root: string,
): string | undefined {
  const document = parseDocument(text);
  if (document.errors.length > 0) throw new Error(`${filePath} is not valid YAML`);
  const current: unknown = document.toJS();
  if (current === null || current === undefined) return stringifyYaml({ [PROFILES_ROOT_KEY]: { roots: [root] } });
  const layer = parseProfileLayer(path, { filePath, baseDirectory, document: current });
  if (layer.roots.includes(path.resolve(baseDirectory, root))) return undefined;
  const profiles = document.get(PROFILES_ROOT_KEY, true);
  if (!isMap(profiles)) throw new Error(`${filePath} must contain a profiles mapping`);
  const roots = profiles.get('roots', true);
  if (isSeq(roots)) roots.add(document.createNode(root));
  else if (profiles.has('entries') || profiles.items.length === 0) profiles.set('roots', document.createNode([root]));
  else {
    const catalog = new YAMLMap<string, unknown>();
    catalog.set('roots', document.createNode([root]));
    catalog.set('entries', profiles);
    document.set(PROFILES_ROOT_KEY, catalog);
  }
  const output = document.toString();
  parseProfileLayer(path, { filePath, baseDirectory, document: parseYaml(output) });
  return output;
}

/**
 * Shape checks for one explicit entry. The caller checks the persona on disk,
 * then `profileFromDraft` parses env and integration, keeping the error order.
 */
export function draftProfileEntry(
  path: ConfigPath,
  personaRoot: string,
  configuredRoots: readonly string[],
  name: string,
  value: unknown,
): ProfileEntryDraft {
  if (!isRecord(value)) throw new Error(`Profile "${name}" must be a mapping`);

  const unsupported = Object.keys(value).filter((key) => !PROFILE_KEYS.has(key));
  if (unsupported.length > 0) {
    throw new Error(
      `Profile "${name}" may only set id, persona, env, integration, secrets, timezone, preset, domains, instructions, model, thinking, roles, content, external, wake, routines, objectives or peerCapabilities; unsupported metadata`,
    );
  }
  if (typeof value.persona !== 'string' || value.persona.trim().length === 0) {
    throw new Error(`Profile "${name}" must set a persona`);
  }
  if (path.isAbsolute(value.persona)) {
    throw new Error(`Profile "${name}" persona must be relative to the config that declares it`);
  }

  const persona = value.persona;
  const personaPath = path.resolve(personaRoot, persona);
  const lexicalRoots = [path.resolve(personaRoot, AGENTS_DIRECTORY), ...configuredRoots].filter((root) =>
    isPathInside(path, root, personaPath),
  );
  if (lexicalRoots.length === 0) throw outsideAllowedRoot(name);
  return {
    name,
    persona,
    personaPath,
    lexicalRoots,
    value,
  };
}

export function outsideAllowedRoot(name: string): Error {
  return new Error(`Profile "${name}" persona must stay inside agents/ or a configured profile root`);
}

export function missingPersona(name: string, persona: string): Error {
  return new Error(`Profile "${name}" references a missing persona: ${persona}`);
}

/**
 * An identity block is not persona text, so a profile.md holding nothing else
 * leaves the persona empty. Say that, rather than claiming the file is unreadable.
 */
export function emptyPersona(name: string, persona: string, declaresIdentity: boolean): Error {
  return new Error(
    declaresIdentity
      ? `Profile "${name}" persona declares identity front-matter but no persona text: ${persona}`
      : `Profile "${name}" persona has no readable persona files: ${persona}`,
  );
}

export function profileFromDraft(
  draft: ProfileEntryDraft,
  personaRoot: string,
  presentation: PersonaPresentation,
): AgentProfile {
  const { name, value } = draft;
  return {
    ...parseProfileId(name, value.id),
    name,
    persona: draft.persona,
    personaRoot,
    env: parseEnvironment(name, value.env),
    ...(value.secrets === undefined ? {} : { secrets: parseProfileVaultSecrets(value.secrets) }),
    ...(value.integration === undefined
      ? {}
      : { integration: parseProfileBinding(value.integration, `Profile "${name}" integration`) }),
    ...(value.external === undefined ? {} : { external: parseProfileExternal(name, value.external) }),
    ...parseTimezone(name, value.timezone),
    ...parseProfileSettings(name, value),
    ...presentation,
  };
}

export function presentationFrom(frontMatter: PersonaFrontMatter, icon: string | undefined): PersonaPresentation {
  const identity: PersonaIdentity = {
    ...(frontMatter.name === undefined ? {} : { name: frontMatter.name }),
    ...(icon === undefined ? {} : { icon }),
    ...(frontMatter.role === undefined ? {} : { role: frontMatter.role }),
    ...(frontMatter.contact === undefined ? {} : { contact: frontMatter.contact }),
  };
  return {
    ...(Object.keys(identity).length === 0 ? {} : { identity }),
    ...(frontMatter.voice === undefined ? {} : { voice: frontMatter.voice }),
  };
}

/** Rejects a persona file whose real path left the persona directory. */
export function assertPersonaFileInside(
  path: ConfigPath,
  personaPath: string,
  realFilePath: string,
  personaDirectory: string,
  file: string,
): void {
  const relativeFilePath = path.relative(personaPath, realFilePath);
  if (relativeFilePath === PARENT_DIRECTORY || relativeFilePath.startsWith(`${PARENT_DIRECTORY}${path.sep}`)) {
    throw new Error(`Persona file must stay inside ${personaDirectory}: ${file}`);
  }
}

/** The text one persona file contributes. Only profile.md may declare identity, so only profile.md is stripped. */
export function personaFileSection(file: string, raw: string): string {
  return (file === PERSONA_IDENTITY_FILE ? parsePersonaFrontMatter(raw).body : raw).trim();
}

/** The first line of every persona prompt. A reader that shows the persona text strips exactly this line. */
export function personaPromptHeader(personaDirectory: string): string {
  return `[PERSONA] You are operating as the person described below (source: ${personaDirectory}).`;
}

export function personaPromptFromSections(personaDirectory: string, sections: readonly string[]): string | undefined {
  if (sections.length === 0) return undefined;
  return [personaPromptHeader(personaDirectory), ...sections].join('\n\n');
}

/** A source's avatar, kept only as a bounded base64 `data:` URL of a persona icon type, so SVG never passes. */
function sourceIcon(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > PROFILE_ICON_MAX_DATA_URL_LENGTH) return undefined;
  const mime = /^data:([a-z]+\/[a-z]+);base64,[A-Za-z0-9+/]+={0,2}$/.exec(value)?.[1];
  return mime !== undefined && (PROFILE_ICON_MIME_TYPES as readonly string[]).includes(mime) ? value : undefined;
}

/** Builds a profile from in-memory persona text. Nothing is read from disk; only the source can supply an icon. */
export function inlineProfile(input: InlineProfileInput): AgentProfile {
  const { name, source, files } = input;
  const read = (file: string): string | undefined => (Object.hasOwn(files, file) ? files[file] : undefined);
  const sections = PERSONA_FILES.flatMap((file) => {
    const raw = read(file);
    const section = raw === undefined ? '' : personaFileSection(file, raw);
    return section ? [section] : [];
  });
  const identityText = read(PERSONA_IDENTITY_FILE);
  const frontMatter = identityText === undefined ? undefined : parsePersonaFrontMatter(identityText).frontMatter;
  const personaPrompt = personaPromptFromSections(source, sections);
  if (!personaPrompt) throw emptyPersona(name, source, frontMatter !== undefined);
  const presentation = frontMatter === undefined ? {} : presentationFrom(frontMatter, undefined);
  const contact = typeof input.contact === 'string' ? input.contact.trim() || undefined : undefined;
  const icon = sourceIcon(input.icon);
  const identity = {
    ...presentation.identity,
    ...(icon === undefined ? {} : { icon }),
    ...(contact === undefined ? {} : { contact }),
  };
  return {
    ...parseProfileId(name, input.id),
    name,
    persona: source,
    personaRoot: '',
    env: parseEnvironment(name, input.env),
    ...(input.secrets === undefined ? {} : { secrets: parseProfileVaultSecrets(input.secrets) }),
    ...(input.integration === undefined
      ? {}
      : { integration: parseProfileBinding(input.integration, `Profile "${name}" integration`) }),
    ...(input.external === undefined ? {} : { external: parseProfileExternal(name, input.external) }),
    ...parseTimezone(name, input.timezone),
    ...parseProfileSettings(name, input),
    ...presentation,
    ...(Object.keys(identity).length === 0 ? {} : { identity }),
    personaPrompt,
  };
}

export function sortProfiles(byName: Map<string, AgentProfile>): AgentProfile[] {
  return [...byName.values()].sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * A repository declaration replaces a personal one.
 *
 * The name is a request, not a file-catalog reference: a plugin may contribute the
 * profile after this loader runs, so membership is checked by the launch against the
 * merged catalog. Malformed declarations are already rejected by `parseProfileLayer`.
 */
export function catalogDefaultProfile(layers: readonly ProfileConfigLayer[]): string | undefined {
  let defaultProfile: string | undefined;
  for (const layer of layers) {
    if (layer.defaultProfile !== undefined) defaultProfile = layer.defaultProfile;
  }
  return defaultProfile;
}

/** Winning profiles.identityProvider across layers (repository replaces personal), or undefined when unset. */
export function catalogIdentityProvider(layers: readonly ProfileConfigLayer[]): ProfileIdentityProvider | undefined {
  let provider: ProfileIdentityProvider | undefined;
  for (const layer of layers) {
    if (layer.identityProvider !== undefined) provider = layer.identityProvider;
  }
  return provider;
}

/** Applies profile environment defaults and returns only the values it contributed. */
export function applyProfileEnvironment(
  environment: Record<string, string | undefined>,
  defaults: Record<string, string>,
): Record<string, string> {
  const applied: Record<string, string> = {};
  for (const [key, value] of Object.entries(defaults)) {
    if (environment[key] !== undefined) continue;
    environment[key] = value;
    applied[key] = value;
  }
  return applied;
}

/** Replaces environment defaults previously contributed by another profile. */
export function replaceProfileEnvironment(
  environment: Record<string, string | undefined>,
  previous: Record<string, string>,
  next: Record<string, string>,
): Record<string, string> {
  for (const [key, value] of Object.entries(previous)) {
    if (environment[key] === value) delete environment[key];
  }
  return applyProfileEnvironment(environment, next);
}
