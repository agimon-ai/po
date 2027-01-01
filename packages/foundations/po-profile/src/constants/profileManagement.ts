/** The sections an owner may edit, one file each. Role is not here: the coordinator rewrite depends on it. */
export const PROFILE_SECTIONS = ['identity', 'persona', 'playbook', 'settings'] as const;

/** Why a profile has no editable section. Codes only: a client words them. `role`: an org profile for a member. */
export const PROFILE_READ_ONLY_REASONS = ['repository', 'plugin', 'unsupported', 'role'] as const;

/** Where a hosted profile lives: the org's shared folder or the caller's own private one. */
export const PROFILE_TENANT_SCOPES = ['org', 'member'] as const;

/** Who the profile belongs to, as the owner reads it. */
export const PROFILE_ORIGIN_LABELS = ['personal', 'repository', 'plugin'] as const;

/** How the profile is defined. `contributed` is a plugin source holding it in memory. */
export const PROFILE_KIND_LABELS = ['discovered', 'explicit', 'contributed'] as const;

/** The only labels a persona text can carry, never a path or a plugin-chosen string. */
export const PERSONA_TEXT_LABELS = ['profile.md', 'SOUL.md', 'AGENTS.md', 'Plugin persona'] as const;
export const PLUGIN_PERSONA_LABEL = 'Plugin persona';

/** The sidecar a discovered profile keeps its start settings in. */
export const PROFILE_SIDECAR_FILE_NAME = 'profile.yaml';
export const PERSONAL_PROFILES_FILE_NAME = 'profiles.yaml';

/** One persona file is shown up to this many characters; a longer SOUL.md is not offered for editing. */
export const PERSONA_TEXT_MAX_CHARS = 16 * 1024;
/** A profile's short bio: the body of its profile.md. */
export const PROFILE_BIO_MAX_CHARS = 400;
export const ENV_KEYS_MAX = 64;
export const ENV_KEY_MAX_CHARS = 128;
export const PROFILE_NAME_QUERY_MAX_CHARS = 200;

/** Largest unit first, so a wake of 360 minutes reads back as `6h`, the form the YAML takes. */
export const WAKE_PERIOD_UNITS = [
  ['d', 86_400_000],
  ['h', 3_600_000],
  ['m', 60_000],
] as const;

/** The revision of a file that does not exist yet, so a first write can still be checked. */
export const ABSENT_REVISION = 'absent';

export const MANAGEMENT_PATH = '/management';
export const MANAGEMENT_DEFAULT_PATH = '/management/default';
export const MANAGEMENT_PROFILE_PATH = '/management/profile';
export const MANAGEMENT_MEMORY_PATH = '/management/memory';
export const MANAGEMENT_STATUS_PATH = '/management/status';
export const MANAGEMENT_SCRIPTS_PATH = '/management/scripts';
/** Workspace only: a shared playbook a repository profile names with `@playbook:<reference>`. */
export const MANAGEMENT_PLAYBOOK_PATH = '/management/playbook';
export const PLAYBOOK_REFERENCE_PATTERN = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/u;
export const PLAYBOOK_REFERENCE_MAX_CHARS = 200;
export const SHARED_PLAYBOOK_MAX_CHARS = 128 * 1024;
export const MANAGEMENT_NAME_PARAMETER = 'name';
/** Hosted only: which tenant folder a management call reads or writes. */
export const MANAGEMENT_SCOPE_PARAMETER = 'scope';

/** The host's profile administration, for the Help agent and trusted plugins. */
export const PROFILE_ADMIN_SERVICE = 'po/profile-admin';

/** Bound by a hosted service so profiles belong to orgs and members; a computer binds nothing. */
export const PROFILE_TENANCY_SERVICE = 'po/profile-tenancy';
