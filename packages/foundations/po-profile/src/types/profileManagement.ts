import type { ProfileObjective, ProfileRoutine } from '@agimon-ai/po-config/profiles';

import type {
  PERSONA_TEXT_LABELS,
  PROFILE_KIND_LABELS,
  PROFILE_ORIGIN_LABELS,
  PROFILE_READ_ONLY_REASONS,
  PROFILE_SECTIONS,
  PROFILE_TENANT_SCOPES,
} from '../constants/profileManagement';

export type ProfileSection = (typeof PROFILE_SECTIONS)[number];
export type ProfileReadOnlyReason = (typeof PROFILE_READ_ONLY_REASONS)[number];
export type ProfileOriginLabel = (typeof PROFILE_ORIGIN_LABELS)[number];
export type ProfileKindLabel = (typeof PROFILE_KIND_LABELS)[number];
export type PersonaTextLabel = (typeof PERSONA_TEXT_LABELS)[number];
export type ProfileTenantScope = (typeof PROFILE_TENANT_SCOPES)[number];

/** Display identity. The icon is an inline `data:` URL the loader already bounded. */
export interface ManagementIdentity {
  readonly name?: string;
  readonly icon?: string;
  readonly role?: string;
  readonly contact?: string;
}

/** One profile in the owner catalog. Never an environment, binding, secret, path or persona. */
export interface ManagementProfileSummary {
  readonly name: string;
  readonly identity?: ManagementIdentity;
  readonly origin: ProfileOriginLabel;
  /** `files`, or the id a plugin registered its source under. */
  readonly sourceId: string;
  readonly kind: ProfileKindLabel;
  readonly isDefault: boolean;
  /** Sections the owner may save. Empty with a reason when none. */
  readonly editableSections: readonly ProfileSection[];
  readonly readOnlyReason?: ProfileReadOnlyReason;
  /** Hosted only: the org's shared profile or the caller's private one. Names may repeat across scopes. */
  readonly scope?: ProfileTenantScope;
}

export interface ManagementDefault {
  readonly name: string;
  /** A repository declaration replaces a personal one; a plugin offers a default only for a workspace. */
  readonly from: ProfileOriginLabel;
  /** False if the target is unavailable. The choice is never replaced by another. */
  readonly available: boolean;
  /** Hosted only: the target's scope. A member's default can target an org profile. */
  readonly scope?: ProfileTenantScope;
}

export interface ManagementCatalog {
  /** Hosted catalogs advertise unsupported features before the client mounts feature hooks. */
  readonly capabilities?: { readonly memory: false; readonly scripts: false; readonly orgEditable: boolean };

  readonly profiles: readonly ManagementProfileSummary[];
  readonly default: ManagementDefault | null;
  /** Host catalog only: the revision of the personal profiles.yaml, for the default writer. */
  readonly defaultRevision?: string;
  /** `unavailable` means a source did not become ready in time or failed; `profiles` lists what exists already. */
  readonly readiness: 'ready' | 'unavailable';
}

export interface ManagementVoice {
  readonly voice?: string;
  readonly rate?: number;
}

/** The canonical wake the editor starts from: `period`, `minPeriod`, and `maxPeriod` are YAML forms (`6h`). */
export interface ManagementWake {
  readonly periodMs: number;
  readonly period: string;
  readonly minPeriodMs?: number;
  readonly minPeriod?: string;
  readonly maxPeriodMs?: number;
  readonly maxPeriod?: string;
  readonly prompt?: string;
}

export interface ManagementPersonaText {
  readonly file: PersonaTextLabel;
  readonly text: string;
  /** True when the text was cut at the size cap. */
  readonly truncated: boolean;
}

/** An opaque revision per editable section, of the one file that section writes. */
export type ManagementRevisions = Partial<Record<ProfileSection, string>>;

export interface ManagementProfileDetail extends Omit<ManagementProfileSummary, 'identity'> {
  /** The catalog carries the icon; the detail does not repeat it. */
  readonly identity?: Omit<ManagementIdentity, 'icon'>;
  readonly voice?: ManagementVoice;
  readonly timezone?: string;
  readonly preset?: string;
  readonly instructions?: string;
  readonly model?: string;
  readonly thinking?: string;
  readonly domains?: readonly string[];
  readonly wake?: ManagementWake;
  readonly routines?: readonly ProfileRoutine[];
  readonly objectives?: readonly ProfileObjective[];
  /** Names only, never values. */
  readonly envKeys: readonly string[];
  readonly persona: readonly ManagementPersonaText[];
  readonly revisions: ManagementRevisions;
}

/** A shared playbook file as stored, front matter included. */
export interface ManagementPlaybook {
  readonly reference: string;
  readonly text: string;
  readonly revision: string;
}

export type ManagementMemoryOrigin = 'manual' | 'extracted';

/** A memory in a list or search: the body is cut to an excerpt. */
export interface ManagementMemoryHit {
  readonly id: string;
  readonly title: string;
  readonly excerpt: string;
  readonly revision: number;
  readonly origin: ManagementMemoryOrigin;
  readonly updatedAt: number;
}

export interface ManagementMemoryEntry {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly revision: number;
  readonly origin: ManagementMemoryOrigin;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ManagementMemoryPage {
  readonly entries: readonly ManagementMemoryHit[];
  readonly nextCursor?: string;
}

/** A code-mode script of a profile. Pending ones were saved by one session and only it can import them. */
export interface ManagementScript {
  readonly name: string;
  readonly revision: string;
  /** Set for a pending script: the session that saved it. */
  readonly session?: string;
}

export interface ManagementScriptList {
  readonly permanent: readonly ManagementScript[];
  readonly pending: readonly ManagementScript[];
}

/** One script with its whole code, for review. Reading never runs it. */
export interface ManagementScriptSource extends ManagementScript {
  readonly code: string;
}

export interface ManagementScriptPromotion {
  readonly name: string;
  readonly revision: string;
  /** False when the permanent copy was published but the pending one could not be removed; discard it later. */
  readonly pendingRemoved: boolean;
}

/** One open session of a profile: an assistant is checked in on by Calendar, an ordinary chat answers when messaged. */
export interface ManagementProfileSession {
  readonly sessionId: string;
  readonly workspaceId?: string;
  readonly bot: boolean;
  /** Epoch ms of the session's next check-in run, which wakes the assistant only when nothing else is due first. */
  readonly nextCheckInAt?: number;
  /** Epoch ms of the session's next other Calendar event. */
  readonly nextEventAt?: number;
}

export interface ManagementProfileStatus {
  readonly sessions: readonly ManagementProfileSession[];
}
