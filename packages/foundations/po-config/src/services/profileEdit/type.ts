import type { ProfileExternalLink } from '../../types/profiles';
import type { ProfileObjective, ProfileRoutine } from '../profiles/core';

/** The proactive check-in as it is written in YAML, such as `{ period: '6h', minPeriod: '1h', maxPeriod: '6h', prompt: 'Check in on open work' }`. */
export interface ProfileWakeEdit {
  readonly period?: string;
  readonly minPeriod?: string;
  readonly maxPeriod?: string;
  readonly prompt?: string;
}

/** Replaces the profile's canonical role list, or null to remove it. */
export type ProfileRolesEdit = readonly string[] | null;

/** Content metadata as written in YAML. Absent leaves a field unchanged; null removes that field. */
export interface ProfileContentEdit {
  readonly gender?: string | null;
  readonly channels?: readonly string[] | null;
  readonly videoVoice?: string | null;
}

/**
 * The settings a profile may change. Absent leaves a key as it is and `null` removes it.
 * `wake` replaces the whole check-in, so a prompt left out of it is removed.
 */
export interface ProfileSettingsEdit {
  readonly preset?: string | null;
  readonly domains?: readonly string[] | null;
  readonly instructions?: string | null;
  readonly model?: string | null;
  readonly thinking?: string | null;
  readonly roles?: ProfileRolesEdit;
  readonly content?: ProfileContentEdit | null;
  readonly routines?: readonly ProfileRoutine[] | null;
  readonly objectives?: readonly ProfileObjective[] | null;
  readonly wake?: ProfileWakeEdit | null;
  readonly timezone?: string | null;
}

/** Edits one explicit entry of a personal `profiles.yaml`, in the catalog or the older flat form. */
export interface ProfileEntryEditInput {
  /** Current text of the profiles.yaml that declares the entry. */
  readonly text: string;
  readonly filePath: string;
  readonly baseDirectory: string;
  readonly name: string;
  readonly edit: ProfileSettingsEdit;
}

/** Edits the `profile.yaml` sidecar of a discovered profile. */
export interface ProfileSidecarEditInput {
  /** Current text of the sidecar, or undefined when the profile has none yet. */
  readonly text?: string;
  /** Optional revision token for optimistic concurrency checks by the caller. */
  readonly revision?: string;
  readonly name: string;
  readonly edit: ProfileSettingsEdit;
  /** Routine-only reviews of existing repository profiles must not migrate the profile identity. */
  readonly preserveIdentity?: boolean;
  /** Optional ULID generator override; ignored when the sidecar already has an id. */
  readonly generateId?: () => string;
}

/** Edits non-secret external link entries on a profile's `profile.yaml` sidecar (Po core writes only). */
export interface ProfileExternalEditInput {
  /** Current text of the sidecar, or undefined when the profile has none yet. */
  readonly text?: string;
  /** Optional revision token for optimistic concurrency checks by the caller. */
  readonly revision?: string;
  readonly name: string;
  /** Provider link updates: a link sets or replaces that provider entry; null removes it. */
  readonly external: Readonly<Record<string, ProfileExternalLink | null>>;
  /** Optional ULID generator override; ignored when the sidecar already has an id. */
  readonly generateId?: () => string;
}

/** Sets or clears `defaultProfile` in a personal `profiles.yaml`. */
export interface ProfileDefaultEditInput {
  /** Current text of the profiles.yaml, or undefined when the file does not exist. */
  readonly text?: string;
  readonly filePath: string;
  readonly baseDirectory: string;
  /** The profile a run starts on, or null to remove the declaration. */
  readonly profile: string | null;
}
