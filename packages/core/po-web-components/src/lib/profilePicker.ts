import { t } from '@agimon-ai/po-core/web';

import type { PickerChoice } from './picker';

/**
 * The launch-time profile choice a person makes before a session exists.
 *
 * `undefined` is "not chosen": the workspace default may apply. `null` is an
 * explicit "No profile", which no default may override. A string names a profile.
 */
export type ProfileChoice = string | null | undefined;

/** What the picker may know about a profile. Never its environment, persona, bindings or secrets. */
export interface ProfilePickerProfile {
  readonly name: string;
  /** Presentation only: `role` is what the persona does, `contact` a display-only address its source supplies. */
  readonly identity?: {
    readonly name?: string;
    readonly icon?: string;
    readonly role?: string;
    readonly contact?: string;
  };
  /** `files` for a profile file, otherwise the id of the plugin that contributed it. */
  readonly sourceId: string;
  /** Only the person choosing it can see sessions started with it. */
  readonly private?: true;
}

export interface ProfilePickerCatalog {
  readonly profiles: readonly ProfilePickerProfile[];
  /** `unavailable`: a source did not become ready in time or failed. `profiles` lists what loaded. */
  readonly readiness: 'ready' | 'unavailable';
  /** The listed profile a launch with nothing chosen would use, when the host can say. */
  readonly defaultProfile?: string;
}

export type ProfilePickerStatus = 'loading' | ProfilePickerCatalog['readiness'];

export interface ProfilePickerState {
  readonly status: Exclude<ProfilePickerStatus, 'loading'>;
  readonly profiles: readonly ProfilePickerProfile[];
  readonly defaultProfile?: string;
}

/** Row values carry a prefix, so a profile named "none" or "default" cannot pass for a choice. */
export const DEFAULT_PROFILE_VALUE = 'default';
export const NO_PROFILE_VALUE = 'none';
const PROFILE_PREFIX = 'profile:';

export const DEFAULT_PROFILE_LABEL = 'Workspace default';
export const NO_PROFILE_LABEL = 'No profile';

export function profileValueOf(choice: ProfileChoice): string {
  if (choice === undefined) return DEFAULT_PROFILE_VALUE;
  if (choice === null) return NO_PROFILE_VALUE;
  return `${PROFILE_PREFIX}${choice}`;
}

export function profileChoiceOf(value: string): ProfileChoice {
  if (value === NO_PROFILE_VALUE) return null;
  if (value.startsWith(PROFILE_PREFIX)) return value.slice(PROFILE_PREFIX.length);
  return undefined;
}

function titleOf(profile: ProfilePickerProfile): string {
  return profile.identity?.name || profile.name;
}

/** Role and contact under the name, otherwise the profile name when the title hides it. */
function subtitleOf(profile: ProfilePickerProfile): string | undefined {
  const presented = [profile.identity?.role, profile.identity?.contact].filter(Boolean).join(' · ');
  if (presented) return presented;
  return titleOf(profile) === profile.name ? undefined : profile.name;
}

/**
 * The default and No profile first, then every profile in the order given. Nothing is preselected. When the host
 * names the profile the default resolves to, the default row says which one instead of pointing at the workspace.
 */
export function profilePickerItems(profiles: readonly ProfilePickerProfile[], defaultProfile?: string): PickerChoice[] {
  const resolved = profiles.find((profile) => profile.name === defaultProfile);
  return [
    resolved
      ? {
          value: DEFAULT_PROFILE_VALUE,
          title: t('webComponents.profilePicker.defaultNamed', 'Default'),
          subtitle: titleOf(resolved),
        }
      : {
          value: DEFAULT_PROFILE_VALUE,
          title: t('webComponents.profilePicker.default', 'Workspace default'),
          subtitle: t('webComponents.profilePicker.defaultSubtitle', 'Use what this workspace sets, if anything'),
        },
    {
      value: NO_PROFILE_VALUE,
      title: t('webComponents.profilePicker.none', 'No profile'),
      subtitle: t('webComponents.profilePicker.noneSubtitle', 'Start without a profile'),
    },
    ...profiles.map((profile) => {
      const subtitle = subtitleOf(profile);
      return {
        value: profileValueOf(profile.name),
        title: titleOf(profile),
        ...(subtitle === undefined ? {} : { subtitle }),
      };
    }),
  ];
}

/** The listed profile a choice starts with: the named one, or the default's when the host names it. */
export function effectiveProfile(
  choice: ProfileChoice,
  profiles: readonly ProfilePickerProfile[],
  defaultProfile?: string,
): ProfilePickerProfile | undefined {
  const name = choice === undefined ? defaultProfile : choice;
  return name === null || name === undefined ? undefined : profiles.find((profile) => profile.name === name);
}

/**
 * The choice to submit. A default the picker named is sent as that profile, so the session starts with what the
 * person saw, even if the saved default changes before they create it. An unnamed default stays omitted.
 */
export function launchProfileChoice(
  choice: ProfileChoice,
  profiles: readonly ProfilePickerProfile[],
  defaultProfile?: string,
): ProfileChoice {
  return choice === undefined ? effectiveProfile(choice, profiles, defaultProfile)?.name : choice;
}

export function profileChoiceLabel(
  choice: ProfileChoice,
  profiles: readonly ProfilePickerProfile[],
  defaultProfile?: string,
): string {
  if (choice === undefined) {
    const resolved = effectiveProfile(choice, profiles, defaultProfile);
    return resolved
      ? t('webComponents.profilePicker.defaultLabel', 'Default: {name}', { name: titleOf(resolved) })
      : t('webComponents.profilePicker.default', 'Workspace default');
  }
  if (choice === null) return t('webComponents.profilePicker.none', 'No profile');
  const profile = profiles.find((candidate) => candidate.name === choice);
  return profile === undefined ? choice : titleOf(profile);
}

const INLINE_ICON = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
/** po-core's `PROFILE_ICON_MAX_DATA_URL_LENGTH`. */
const MAX_INLINE_ICON_LENGTH = 262_144;

/**
 * A profile avatar the page may draw: an inline PNG, JPEG, GIF or WebP `data:` URL within po-core's
 * bound, so rendering never contacts a host and never runs an SVG. Anything else is undefined.
 */
export function inlineProfileIcon(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= MAX_INLINE_ICON_LENGTH && INLINE_ICON.test(value)
    ? value
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function profileOf(value: unknown): ProfilePickerProfile | undefined {
  if (!isRecord(value) || typeof value.name !== 'string' || value.name === '') return undefined;
  if (typeof value.sourceId !== 'string' || value.sourceId === '') return undefined;
  const identity = isRecord(value.identity) ? value.identity : undefined;
  const presented: Record<string, string> = {};
  for (const key of ['name', 'icon', 'role', 'contact'] as const) {
    const field = identity?.[key];
    if (key === 'icon') {
      const icon = inlineProfileIcon(field);
      if (icon) presented.icon = icon;
    } else if (typeof field === 'string' && field !== '') presented[key] = field;
  }
  return {
    name: value.name,
    sourceId: value.sourceId,
    ...(Object.keys(presented).length === 0 ? {} : { identity: presented }),
    ...(value.private === true ? { private: true as const } : {}),
  };
}

/**
 * A server answer reduced to the fields the picker may show, or undefined when it is not a catalog.
 * Any other field is dropped here, so nothing sensitive a server mistakenly adds can reach the page.
 */
export function parseProfileCatalog(value: unknown): ProfilePickerCatalog | undefined {
  if (!isRecord(value) || !Array.isArray(value.profiles)) return undefined;
  if (value.readiness !== 'ready' && value.readiness !== 'unavailable') return undefined;
  const seen = new Set<string>();
  const profiles: ProfilePickerProfile[] = [];
  for (const entry of value.profiles) {
    const profile = profileOf(entry);
    if (profile === undefined || seen.has(profile.name)) continue;
    seen.add(profile.name);
    profiles.push(profile);
  }
  const defaultProfile =
    typeof value.defaultProfile === 'string' && seen.has(value.defaultProfile) ? value.defaultProfile : undefined;
  return { profiles, readiness: value.readiness, ...(defaultProfile === undefined ? {} : { defaultProfile }) };
}

const UNAVAILABLE: ProfilePickerState = { status: 'unavailable', profiles: [] };

/**
 * Runs one catalog request. A failed or malformed answer is "unavailable" with nothing listed, so a
 * session can still start without a profile. Undefined means the caller gave up on this request.
 */
export async function loadProfileCatalog(
  load: (signal: AbortSignal) => Promise<unknown>,
  signal: AbortSignal,
): Promise<ProfilePickerState | undefined> {
  let answer: unknown;
  try {
    answer = await load(signal);
  } catch {
    answer = undefined;
  }
  if (signal.aborted) return undefined;
  const catalog = parseProfileCatalog(answer);
  if (catalog === undefined) return UNAVAILABLE;
  return {
    status: catalog.readiness,
    profiles: catalog.profiles,
    ...(catalog.defaultProfile === undefined ? {} : { defaultProfile: catalog.defaultProfile }),
  };
}
